import { asRecord, asString } from './json'

export type NormalizedEventKind =
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'result'
  | 'unknown'

export type NormalizedEventRole =
  | 'user'
  | 'assistant'
  | 'system'
  | 'tool'
  | 'other'

export type NormalizedSourceFamily = 'claude' | 'codex' | 'pi' | 'devin' | 'grok' | 'antigravity' | 'kimi' | 'unknown'

export interface NormalizedEventSource {
  family: NormalizedSourceFamily
  rawType: string
  payloadType?: string
}

export interface NormalizedEvent {
  kind: NormalizedEventKind
  role: NormalizedEventRole
  text: string
  source: NormalizedEventSource
}

export interface NormalizedLineParseResult {
  parsed: boolean
  events: NormalizedEvent[]
  raw: unknown
}

const TOOL_RESULT_TYPES = new Set(['tool_result', 'custom_tool_call_output'])
const TEXT_CONTENT_TYPES = new Set(['text', 'input_text', 'output_text'])

const KIMI_MODERN_TYPES = new Set([
  'turn.prompt',
  'context.append_message',
  'context.append_loop_event',
  'turn.ended',
  'turn.cancel',
  'prompt.completed',
  'prompt.aborted',
  'interaction.request',
  'interaction.resolved',
  'subagent.spawned',
  'subagent.started',
  'subagent.completed',
  'subagent.failed',
  'subagent.cancelled',
  'llm.request',
  'usage.record',
])

const KIMI_LEGACY_MESSAGE_TYPES = new Set([
  'TurnBegin',
  'StepBegin',
  'ContentPart',
  'ToolCall',
  'ToolResult',
  'StatusUpdate',
])

function normalizeRole(value: unknown): NormalizedEventRole {
  if (value === 'user' || value === 'human') return 'user'
  if (value === 'assistant') return 'assistant'
  if (value === 'system' || value === 'developer') return 'system'
  if (value === 'tool') return 'tool'
  return 'other'
}

export function inferSourceFamily(record: Record<string, unknown>): NormalizedSourceFamily {
  const typeValue = asString(record.type) ?? ''
  const payload = asRecord(record.payload)
  const payloadType = asString(payload?.type) ?? ''
  const messageRecord = asRecord(record.message)
  const legacyMessageType = asString(messageRecord?.type) ?? ''
  const source = asString(record.source) ?? asString(payload?.source) ?? ''
  const agent = asString(record.agent) ?? ''

  if (typeof record.step_index === 'number' && ['USER_EXPLICIT', 'MODEL', 'SYSTEM'].includes(source)) {
    return 'antigravity'
  }
  if (
    KIMI_MODERN_TYPES.has(typeValue) ||
    (typeValue === 'metadata' && record.protocol_version !== undefined) ||
    KIMI_LEGACY_MESSAGE_TYPES.has(legacyMessageType)
  ) {
    return 'kimi'
  }
  if (source.toLowerCase() === 'pi' || agent.toLowerCase() === 'pi') {
    return 'pi'
  }
  if (source.toLowerCase() === 'devin' || agent.toLowerCase() === 'devin') {
    return 'devin'
  }
  if (source.toLowerCase() === 'grok' || agent.toLowerCase() === 'grok') {
    return 'grok'
  }
  // Grok Build transcripts carry fields no other agent emits.
  if (
    record.synthetic_reason !== undefined ||
    record.prompt_index !== undefined ||
    record.model_fingerprint !== undefined ||
    record.encrypted_content !== undefined
  ) {
    return 'grok'
  }
  if (typeValue === 'response_item' || typeValue === 'event_msg') {
    return 'codex'
  }
  if (typeValue === 'tool_use' || typeValue === 'result') {
    return 'claude'
  }
  if (
    typeValue === 'user' ||
    typeValue === 'assistant' ||
    typeValue === 'system'
  ) {
    return 'claude'
  }
  if (payloadType === 'user_message' || payloadType === 'assistant_message') {
    return 'codex'
  }
  return 'unknown'
}

function createSource(record: Record<string, unknown>): NormalizedEventSource {
  const payload = asRecord(record.payload)
  const payloadType = asString(payload?.type)
  return {
    family: inferSourceFamily(record),
    rawType: asString(record.type) ?? 'unknown',
    ...(payloadType ? { payloadType } : {}),
  }
}

function extractTextFromContent(content: unknown): string[] {
  if (!content) return []

  if (typeof content === 'string') {
    return content.trim() ? [content] : []
  }

  if (Array.isArray(content)) {
    const chunks: string[] = []
    for (const item of content) {
      if (typeof item === 'string') {
        if (item.trim()) chunks.push(item)
        continue
      }
      const itemRecord = asRecord(item)
      if (!itemRecord) continue
      const type = asString(itemRecord.type)
      if (type && TOOL_RESULT_TYPES.has(type)) {
        continue
      }
      if (type && !TEXT_CONTENT_TYPES.has(type)) {
        continue
      }
      const text = asString(itemRecord.text)
      if (text && text.trim()) {
        chunks.push(text)
      }
    }
    return chunks
  }

  const contentRecord = asRecord(content)
  if (contentRecord) {
    const type = asString(contentRecord.type)
    if (type && TOOL_RESULT_TYPES.has(type)) {
      return []
    }
    const text = asString(contentRecord.text)
    if (text && text.trim()) {
      return [text]
    }
    return [
      ...extractTextFromContent(contentRecord.content),
      ...extractTextFromContent(contentRecord.message),
    ]
  }
  return []
}

function normalizeResponseItemMessage(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  if (record.type !== 'response_item') return []
  const payload = asRecord(record.payload)
  if (!payload || payload.type !== 'message') return []

  const role = normalizeRole(payload.role)
  return extractTextFromContent(payload.content).map((text) => ({
    kind: 'message' as const,
    role,
    text,
    source,
  }))
}

function normalizeEventMsgMessage(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  if (record.type !== 'event_msg') return []
  const payload = asRecord(record.payload)
  if (!payload) return []

  const payloadType = asString(payload.type)
  let role: NormalizedEventRole | null = null

  if (payloadType === 'user_message') {
    role = 'user'
  } else if (payloadType === 'assistant_message' || payloadType === 'agent_message') {
    // Codex emits the assistant turn as `agent_message` (not `assistant_message`).
    // Without this it falls through to the generic fallback and renders as a
    // role:'other' "Log" entry, duplicating the paired response_item message.
    role = 'assistant'
  } else if (payloadType === 'system_message') {
    role = 'system'
  } else if (payloadType === 'message') {
    role = normalizeRole(payload.role)
  }

  if (!role || !['user', 'assistant', 'system'].includes(role)) {
    return []
  }

  const chunks = Array.from(
    new Set([
      ...extractTextFromContent(payload.message),
      ...extractTextFromContent(payload.content),
      ...extractTextFromContent(payload.text),
    ])
  )
  if (chunks.length === 0) return []

  return chunks.map((text) => ({
    kind: 'message' as const,
    role,
    text,
    source,
  }))
}

function normalizeTopLevelMessage(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const typeRole = normalizeRole(record.type)
  const message = asRecord(record.message)

  if (message) {
    const role = normalizeRole(message.role ?? record.type)
    const chunks = [
      ...extractTextFromContent(message.content),
      ...extractTextFromContent(message.text),
      ...extractTextFromContent(message.message),
    ]
    return chunks.map((text) => ({
      kind: 'message' as const,
      role,
      text,
      source,
    }))
  }

  if (!['user', 'assistant', 'system'].includes(typeRole)) {
    return []
  }

  const chunks = [
    ...extractTextFromContent(record.content),
    ...extractTextFromContent(record.text),
  ]
  return chunks.map((text) => ({
    kind: 'message' as const,
    role: typeRole,
    text,
    source,
  }))
}

function normalizeGenericRoleMessage(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const role = normalizeRole(record.role)
  if (!['user', 'assistant', 'system'].includes(role)) {
    return []
  }

  const chunks = [
    ...extractTextFromContent(record.content),
    ...extractTextFromContent(record.message),
    ...extractTextFromContent(record.text),
  ]
  return chunks.map((text) => ({
    kind: 'message' as const,
    role,
    text,
    source,
  }))
}

function normalizeToolEvent(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const type = asString(record.type)
  const event = asString(record.event)
  if (type !== 'tool_use' && event !== 'tool_use') {
    return []
  }

  const name = asString(record.name) ?? 'tool'
  return [
    {
      kind: 'tool_call',
      role: 'assistant',
      text: `[Tool: ${name}]`,
      source,
    },
  ]
}

function normalizeResultEvent(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  if (record.type !== 'result') return []
  const result = asString(record.result)
  if (!result || !result.trim()) return []
  return [
    {
      kind: 'result',
      role: 'system',
      text: result,
      source,
    },
  ]
}

function normalizeFallbackMessage(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const payload = asRecord(record.payload)
  const chunks = [
    ...extractTextFromContent(record.message),
    ...extractTextFromContent(record.content),
    ...extractTextFromContent(record.text),
    ...extractTextFromContent(payload?.message),
    ...extractTextFromContent(payload?.content),
  ]
  if (chunks.length === 0) return []
  return chunks.map((text) => ({
    kind: 'unknown' as const,
    role: 'other',
    text,
    source,
  }))
}

function normalizeToolResultEvent(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const type = asString(record.type)
  const payload = asRecord(record.payload)
  const payloadType = asString(payload?.type)
  if (
    (type && TOOL_RESULT_TYPES.has(type)) ||
    (payloadType && TOOL_RESULT_TYPES.has(payloadType))
  ) {
    return [
      {
        kind: 'tool_result',
        role: 'tool',
        text: '',
        source,
      },
    ]
  }
  return []
}

// Grok emits OpenAI-style tool_calls arrays on assistant entries:
// {type:'assistant', tool_calls:[{id, name, arguments}]}.
function normalizeGrokToolCalls(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const toolCalls = record.tool_calls
  if (source.family !== 'grok' || !Array.isArray(toolCalls)) return []
  return toolCalls
    .map((call) => asRecord(call))
    .filter((call): call is Record<string, unknown> => call !== null)
    .map((call) => ({
      kind: 'tool_call' as const,
      role: 'assistant' as const,
      text: `[Tool: ${asString(call.name) ?? 'tool'}]`,
      source,
    }))
}

function normalizeKimiLogEntry(
  record: Record<string, unknown>,
  source: NormalizedEventSource
): NormalizedEvent[] {
  const typeValue = asString(record.type)
  if (typeValue === 'turn.prompt') {
    const text = extractTextFromContent(record.input).join('\n').trim()
    return text ? [{ kind: 'message', role: 'user', text, source }] : []
  }
  if (typeValue === 'context.append_message') {
    const message = asRecord(record.message)
    if (!message) return []
    const role = normalizeRole(message.role)
    const text = extractTextFromContent(message.content).join('\n').trim()
    return text ? [{ kind: 'message', role, text, source }] : []
  }
  if (typeValue === 'context.append_loop_event') {
    const event = asRecord(record.event)
    if (!event) return []
    const eventType = asString(event.type)
    if (eventType === 'content.part') {
      const part = asRecord(event.part)
      if (!part) return []
      const partType = asString(part.type)
      if (partType && partType !== 'text') return []
      const text = asString(part.text)?.trim()
      return text ? [{ kind: 'message', role: 'assistant', text, source }] : []
    }
    if (eventType === 'tool.call') {
      const name = asString(event.name) ?? 'unknown'
      return [{ kind: 'tool_call', role: 'assistant', text: `[Tool: ${name}]`, source }]
    }
    if (eventType === 'tool.result') {
      const result = event.result
      const text =
        typeof result === 'string'
          ? result.trim()
          : extractTextFromContent(asRecord(result)?.output ?? result).join('\n').trim()
      return text ? [{ kind: 'tool_result', role: 'tool', text, source }] : []
    }
    return []
  }

  const legacyMessage = asRecord(record.message)
  const legacyType = asString(legacyMessage?.type)
  const payload = asRecord(legacyMessage?.payload)
  if (!legacyType || !payload) return []

  if (legacyType === 'TurnBegin') {
    const role = payload.role !== undefined ? normalizeRole(payload.role) : 'user'
    const text =
      extractTextFromContent(payload.user_input).join('\n').trim() ||
      extractTextFromContent(payload).join('\n').trim()
    return text ? [{ kind: 'message', role, text, source }] : []
  }
  if (legacyType === 'ContentPart') {
    const partType = asString(payload.type)
    if (partType && partType !== 'text') return []
    const text = extractTextFromContent(payload).join('\n').trim()
    return text ? [{ kind: 'message', role: 'assistant', text, source }] : []
  }
  if (legacyType === 'ToolCall') {
    const name = asString(payload.name) ?? asString(payload.toolName) ?? 'unknown'
    return [{ kind: 'tool_call', role: 'assistant', text: `[Tool: ${name}]`, source }]
  }
  return []
}

export function normalizeAgentLogEntry(entry: unknown): NormalizedEvent[] {
  const record = asRecord(entry)
  if (!record) return []

  // Claude's API request snapshots duplicate assembled messages, including
  // tool output and metadata whose original isMeta flags are no longer present.
  if (record.type === 'api-request-blob') return []

  // Claude Code marks harness-injected entries (system-reminders, recap notices,
  // compaction summaries) with isMeta or isCompactSummary. They aren't user-authored, so they
  // shouldn't surface as the last user message or count as conversation turns.
  if (record.isMeta === true || record.isCompactSummary === true) return []

  // Grok injects <system-reminder> user entries marked with synthetic_reason.
  // They aren't user-authored, so they shouldn't surface as the last user
  // message or count as conversation turns.
  if (record.synthetic_reason !== undefined) return []

  const source = createSource(record)
  if (source.family === 'antigravity') {
    const content = asString(record.content) ?? ''
    if (record.type === 'USER_INPUT' && record.source === 'USER_EXPLICIT') {
      const requests = Array.from(content.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g),
        match => match[1]!.trim())
      const text = requests.length ? requests.join('\n\n') : content.trim()
      return text ? [{ kind: 'message', role: 'user', text, source }] : []
    }
    if (record.source !== 'MODEL') return []
    if (record.type === 'PLANNER_RESPONSE') {
      const events: NormalizedEvent[] = []
      if (content.trim()) events.push({ kind: 'message', role: 'assistant', text: content.trim(), source })
      for (const call of Array.isArray(record.tool_calls) ? record.tool_calls : []) {
        const name = asString(asRecord(call)?.name)
        if (name) events.push({ kind: 'tool_call', role: 'assistant', text: `[Tool: ${name}]`, source })
      }
      return events
    }
    return (record.type === 'GENERIC' || record.type === 'RUN_COMMAND') && content.trim()
      ? [{ kind: 'tool_result', role: 'tool', text: content.trim(), source }] : []
  }
  if (source.family === 'kimi') {
    return normalizeKimiLogEntry(record, source)
  }
  const primary = [
    ...normalizeResponseItemMessage(record, source),
    ...normalizeEventMsgMessage(record, source),
    ...normalizeTopLevelMessage(record, source),
    ...normalizeToolEvent(record, source),
    ...normalizeResultEvent(record, source),
    ...normalizeToolResultEvent(record, source),
    ...normalizeGrokToolCalls(record, source),
  ]

  if (primary.length > 0) return primary
  const generic = normalizeGenericRoleMessage(record, source)
  if (generic.length > 0) return generic
  return normalizeFallbackMessage(record, source)
}

export function parseAndNormalizeAgentLogLine(
  line: string
): NormalizedLineParseResult | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  try {
    const entry = JSON.parse(trimmed)
    return {
      parsed: true,
      events: normalizeAgentLogEntry(entry),
      raw: entry,
    }
  } catch {
    return {
      parsed: false,
      events: [
        {
          kind: 'unknown',
          role: 'other',
          text: trimmed,
          source: {
            family: 'unknown',
            rawType: 'raw_text',
          },
        },
      ],
      raw: line,
    }
  }
}
