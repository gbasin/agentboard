import { describe, expect, test } from 'bun:test'
import {
  normalizeAgentLogEntry,
  parseAndNormalizeAgentLogLine,
} from '../eventTaxonomy'

describe('eventTaxonomy', () => {
  test('normalizes Codex response_item message content', () => {
    const events = normalizeAgentLogEntry({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'help me debug this' },
          { type: 'tool_result', content: 'ignored tool output' },
        ],
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({
      kind: 'message',
      role: 'user',
      text: 'help me debug this',
      source: {
        family: 'codex',
        rawType: 'response_item',
        payloadType: 'message',
      },
    })
  })

  test('normalizes Codex event_msg user_message events', () => {
    const parsed = parseAndNormalizeAgentLogLine(
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'can you fix the bug' },
      })
    )

    expect(parsed?.parsed).toBe(true)
    expect(parsed?.events).toEqual([
      {
        kind: 'message',
        role: 'user',
        text: 'can you fix the bug',
        source: {
          family: 'codex',
          rawType: 'event_msg',
          payloadType: 'user_message',
        },
      },
    ])
  })

  test('normalizes mixed event_msg message payload variants', () => {
    const userObjectMessage = normalizeAgentLogEntry({
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: {
          role: 'user',
          content: [{ type: 'input_text', text: 'from structured user message' }],
        },
      },
    })
    const assistantMessage = normalizeAgentLogEntry({
      type: 'event_msg',
      payload: {
        type: 'assistant_message',
        message: 'assistant payload message',
      },
    })

    expect(userObjectMessage).toHaveLength(1)
    expect(userObjectMessage[0]?.role).toBe('user')
    expect(userObjectMessage[0]?.text).toBe('from structured user message')
    expect(userObjectMessage[0]?.source.family).toBe('codex')

    expect(assistantMessage).toHaveLength(1)
    expect(assistantMessage[0]?.role).toBe('assistant')
    expect(assistantMessage[0]?.text).toBe('assistant payload message')
    expect(assistantMessage[0]?.source.payloadType).toBe('assistant_message')
  })

  test('normalizes Codex event_msg agent_message as an assistant turn', () => {
    // Real Codex emits the assistant turn as `agent_message`, not
    // `assistant_message`. It must resolve to role 'assistant' rather than
    // falling through to the role:'other' fallback (which rendered as "Log" and
    // duplicated the paired response_item message).
    const events = normalizeAgentLogEntry({
      type: 'event_msg',
      payload: { type: 'agent_message', message: 'here is what I found' },
    })

    expect(events).toEqual([
      {
        kind: 'message',
        role: 'assistant',
        text: 'here is what I found',
        source: {
          family: 'codex',
          rawType: 'event_msg',
          payloadType: 'agent_message',
        },
      },
    ])
  })

  test('normalizes user and assistant message variants', () => {
    const userEvents = normalizeAgentLogEntry({
      type: 'user',
      content: [{ type: 'text', text: 'hello world' }],
    })
    const assistantEvents = normalizeAgentLogEntry({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello back' }],
      },
    })

    expect(userEvents[0]?.role).toBe('user')
    expect(userEvents[0]?.text).toBe('hello world')
    expect(assistantEvents[0]?.role).toBe('assistant')
    expect(assistantEvents[0]?.text).toBe('hello back')
  })

  test('keeps payload message/content fallback coverage for unknown event payload types', () => {
    const events = normalizeAgentLogEntry({
      type: 'event_msg',
      payload: {
        type: 'custom_preview_payload',
        message: 'payload fallback message',
      },
    })
    expect(events).toEqual([
      {
        kind: 'unknown',
        role: 'other',
        text: 'payload fallback message',
        source: {
          family: 'codex',
          rawType: 'event_msg',
          payloadType: 'custom_preview_payload',
        },
      },
    ])
  })

  test('prefers explicit pi metadata when type overlaps with other schemas', () => {
    const events = normalizeAgentLogEntry({
      type: 'user',
      source: 'pi',
      message: { role: 'user', content: 'hello from pi' },
    })

    expect(events[0]?.source.family).toBe('pi')
  })

  test('normalizes tool events and tool-result markers', () => {
    const toolCall = normalizeAgentLogEntry({
      type: 'tool_use',
      name: 'search',
    })
    const toolResult = normalizeAgentLogEntry({
      type: 'event',
      payload: { type: 'custom_tool_call_output', output: 'done' },
    })

    expect(toolCall).toEqual([
      {
        kind: 'tool_call',
        role: 'assistant',
        text: '[Tool: search]',
        source: {
          family: 'claude',
          rawType: 'tool_use',
        },
      },
    ])
    expect(toolResult).toEqual([
      {
        kind: 'tool_result',
        role: 'tool',
        text: '',
        source: {
          family: 'unknown',
          rawType: 'event',
          payloadType: 'custom_tool_call_output',
        },
      },
    ])
  })

  test('returns malformed JSON fallback without throwing', () => {
    const parsed = parseAndNormalizeAgentLogLine('this is not valid json')
    expect(parsed?.parsed).toBe(false)
    expect(parsed?.events[0]?.kind).toBe('unknown')
    expect(parsed?.events[0]?.text).toBe('this is not valid json')
  })

  test('skips Claude isMeta entries (system-reminders, recap notices)', () => {
    const reminder = normalizeAgentLogEntry({
      type: 'user',
      message: {
        role: 'user',
        content: '<system-reminder>Respond with just the action…</system-reminder>',
      },
      isMeta: true,
    })
    expect(reminder).toEqual([])
  })

  test('falls back to unknown event content for unmapped JSON entries', () => {
    const events = normalizeAgentLogEntry({
      type: 'something_new',
      message: 'forward-compatible payload',
    })
    expect(events).toEqual([
      {
        kind: 'unknown',
        role: 'other',
        text: 'forward-compatible payload',
        source: {
          family: 'unknown',
          rawType: 'something_new',
        },
      },
    ])
  })
  test('normalizes Grok user/assistant entries and tags family as grok', () => {
    const userEvents = normalizeAgentLogEntry({
      type: 'user',
      prompt_index: 0,
      content: [{ type: 'text', text: '<user_query>list the files</user_query>' }],
    })
    expect(userEvents).toEqual([
      {
        kind: 'message',
        role: 'user',
        text: '<user_query>list the files</user_query>',
        source: { family: 'grok', rawType: 'user' },
      },
    ])

    const assistantEvents = normalizeAgentLogEntry({
      type: 'assistant',
      model_id: 'grok-4.7',
      model_fingerprint: 'fp',
      content: 'Here are the files.',
    })
    expect(assistantEvents).toEqual([
      {
        kind: 'message',
        role: 'assistant',
        text: 'Here are the files.',
        source: { family: 'grok', rawType: 'assistant' },
      },
    ])
  })

  test('normalizes Grok tool_calls arrays as tool_call events', () => {
    const events = normalizeAgentLogEntry({
      type: 'assistant',
      model_fingerprint: 'fp',
      tool_calls: [
        { id: 'call-1', name: 'list_dir', arguments: '{"target_directory":"/tmp"}' },
      ],
    })
    expect(events).toContainEqual({
      kind: 'tool_call',
      role: 'assistant',
      text: '[Tool: list_dir]',
      source: { family: 'grok', rawType: 'assistant' },
    })
  })

  test('skips Grok synthetic system-reminder entries', () => {
    expect(
      normalizeAgentLogEntry({
        type: 'user',
        synthetic_reason: 'skills',
        content: [{ type: 'text', text: '<system-reminder>skills...</system-reminder>' }],
      })
    ).toEqual([])
  })
})

test('Antigravity transcript tools stay distinct from assistant prose', () => {
  const step = { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
    content: 'Opening the attachment.', thinking: 'internal', tool_calls: [{ name: 'read_file', args: { Path: 'internal' } }] }
  expect(normalizeAgentLogEntry(step).map(e => [e.kind, e.text])).toEqual([
    ['message', 'Opening the attachment.'], ['tool_call', '[Tool: read_file]'],
  ])
  expect(normalizeAgentLogEntry({ ...step, type: 'GENERIC', content: 'Image opened' })[0])
    .toMatchObject({ kind: 'tool_result', role: 'tool', text: 'Image opened' })
})

test('Kimi modern and legacy transcripts normalize prompts, prose, tools, and skip thinking', () => {
  expect(normalizeAgentLogEntry({
    type: 'turn.prompt',
    time: '2026-09-23T10:00:01Z',
    input: [{ type: 'text', text: 'Fix login' }],
  })).toMatchObject([{ kind: 'message', role: 'user', text: 'Fix login', source: { family: 'kimi' } }])

  expect(normalizeAgentLogEntry({
    type: 'context.append_message',
    message: { role: 'human', content: [{ type: 'text', text: 'Fix login' }] },
  })).toMatchObject([{ kind: 'message', role: 'user', text: 'Fix login', source: { family: 'kimi' } }])

  expect(normalizeAgentLogEntry({
    type: 'context.append_loop_event',
    event: { type: 'content.part', part: { type: 'think', text: 'internal reasoning' } },
  })).toEqual([])

  expect(normalizeAgentLogEntry({
    type: 'context.append_loop_event',
    event: { type: 'content.part', part: { type: 'text', text: 'Done.' } },
  })).toMatchObject([{ kind: 'message', role: 'assistant', text: 'Done.' }])

  expect(normalizeAgentLogEntry({
    type: 'context.append_loop_event',
    event: { type: 'tool.call', toolCallId: 'c1', name: 'Bash', args: { command: 'ls' } },
  })).toMatchObject([{ kind: 'tool_call', role: 'assistant', text: '[Tool: Bash]' }])

  expect(normalizeAgentLogEntry({
    type: 'context.append_loop_event',
    event: { type: 'tool.result', toolCallId: 'c1', result: { output: 'ok' } },
  })).toMatchObject([{ kind: 'tool_result', role: 'tool', text: 'ok' }])

  expect(normalizeAgentLogEntry({
    timestamp: 1772857971.158,
    message: { type: 'TurnBegin', payload: { user_input: 'Legacy prompt' } },
  })).toMatchObject([{ kind: 'message', role: 'user', text: 'Legacy prompt', source: { family: 'kimi' } }])

  expect(normalizeAgentLogEntry({
    timestamp: 1772857972.0,
    message: { type: 'ToolCall', payload: { name: 'Read' } },
  })).toMatchObject([{ kind: 'tool_call', role: 'assistant', text: '[Tool: Read]', source: { family: 'kimi' } }])
})
