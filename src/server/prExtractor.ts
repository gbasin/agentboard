// Detects pull requests associated with a session by scanning its agent
// JSONL log. Signals: `gh pr create` inside actual tool-call entries,
// successful correlated GitHub connector creation results, and Claude Code's
// self-contained `{"type":"pr-link",...}` records, plus successful Codex REST
// command completions. CLI results supply PR URLs;
// connector results supply structured PR metadata. Prose is not a signal.
// Scans incrementally: results are cached per file offset so polling only
// reads bytes appended since the previous scan.

import fs from 'node:fs'
import { backgroundCreateTask, backgroundCreateUrls } from './antigravityBackgroundPr'
import { antigravityReceiptUrls, newReceiptState, type ReceiptState } from './ghCreateReceipt'
import { restPrCompletionUrls } from './restPrCompletion'
import type { SessionPullRequest } from '../shared/types'
import { logger } from './logger'
import { connectorCompletionUrls, connectorCreateIds, connectorResults } from './connectorPr'
import {
  CREATE_BYTES,
  PR_LINK_BYTES,
  hasCreateCandidate,
  hasAdditionalCandidate,
  hasPrLinkCandidate,
  seamHasCreate,
  seamHasPrLink,
} from './prCreatePrefilter'

export type { SessionPullRequest }

export interface TimedPullRequest {
  pr: SessionPullRequest
  timestampMs: number | null
}

// After an id-less `gh pr create`, PR URLs in the next N lines are
// attributed to that create. Id-based attribution (the common case for
// Claude and Codex) does not expire within this window.
const PR_URL_LOOKAHEAD_LINES = 10
// Pending tool-call ids expire after this many log lines to bound memory.
const PENDING_ID_TTL_LINES = 2000
const MAX_PENDING_IDS = 100
const READ_CHUNK_BYTES = 128 * 1024
// Must exceed the number of scanned log paths or FIFO eviction thrashes:
// the dormant-session sweep touches every path each cycle, so once paths >
// cap, evicted files get fully re-scanned every refresh.
const MAX_CACHE_ENTRIES = 5000

// Raw-line candidate gate: separators cover both `gh pr create` shell text
// and JSON-escaped argv arrays like ["gh","pr","create"] (which appear as
// gh\",\"pr\",\"create). Optional `-R owner/repo`/`--repo` may sit between
// gh and pr. No \b before gh: inside JSONL the command's newlines are
// escaped, so `...\ngh pr create` arrives as the literal characters "ngh"
// and \b fails between two word chars. This gate only widens which lines
// get parsed — the parsed-command check (invokesGhPrCreate) decides.
const GH_PR_CREATE_LINE_RE =
  /gh[\s"',\\]+(?:(?:-R|--repo)[\s"',\\]+\S+[\s"',\\]+)?pr[\s"',\\]+create\b/
// A `gh pr create` mention only counts when the line is a tool-call entry.
// Devin mirrors exec calls as message.toolCalls and results as role:'tool'
// lines carrying message.toolCallId, so it uses the same id-based path as
// the other agents — no blanket per-agent match (which would make every
// line in a mirrored devin log qualify, prose and tool output included).
const TOOL_CALL_LINE_RE =
  /"tool_use"|"function_call"|"custom_tool_call"|"toolCalls?"|"tool_calls"|"tool\.call"/
const PR_URL_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g
// Result markers only — "call_id" alone also appears on function_call lines.
const RESULT_LINE_RE =
  /"tool_result"|"function_call_output"|"custom_tool_call_output"|"tool_use_id"|"toolResult"|"tool\.result"|"toolCallId"/

interface PendingCreate {
  ids: Set<string>
  ttl: number
}

interface ScanState {
  logPath?: string
  // Byte offset consumed so far. Log files are append-mostly; a smaller file
  // size than offset, changed inode, or same size with a changed stat
  // revision means a rewrite and triggers a rescan.
  offset: number
  mtimeMs: number
  ctimeMs: number
  device: number
  inode: number
  // Trailing partial line carried between reads, as copied raw byte pieces.
  // It is decoded once, whole, when its newline arrives: decoding per chunk
  // breaks multi-byte characters at chunk edges, and re-joining a growing
  // string per chunk is quadratic in line length (image results run to MBs).
  partial: Buffer[]
  // True when the partial line contains `create` or `pr-link`, seams
  // between pieces included.
  partialHasCreate: boolean
  partialHasLink: boolean
  // Tool-call ids awaiting their result (id -> expiry in lines).
  pending: PendingCreate[]
  // Step indexes where the results of the last planner step's `gh pr create`
  // calls land. Antigravity results carry no call id, only their position.
  antigravityResultSteps: Set<number>
  receipts: ReceiptState
  backgroundCreates: Set<string>
  connectorPending: Map<string, number>
  // Fallback lookahead (lines) for create commands that had no ids.
  windowRemaining: number
  seenUrls: Set<string>
  prs: SessionPullRequest[]
  prTimestamps: (number | null)[]
}

// One read buffer shared by every scan. The scan is synchronous, so a single
// buffer is never used by two scans at once.
let readBuffer: Buffer | null = null

const scanCache = new Map<string, ScanState>()

const EMPTY_RESULT: SessionPullRequest[] = []

function newScanState(logPath?: string): ScanState {
  return {
    logPath,
    offset: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    device: 0,
    inode: 0,
    partial: [],
    partialHasCreate: false,
    partialHasLink: false,
    pending: [],
    backgroundCreates: new Set(),
    connectorPending: new Map(),
    antigravityResultSteps: new Set(),
    receipts: newReceiptState(),
    windowRemaining: 0,
    seenUrls: new Set(),
    prs: [],
    prTimestamps: [],
  }
}

// --- `gh pr create` invocation check -------------------------------------
//
// The phrase must sit in command position: `gh` leading a command segment
// (start of text or after an unquoted `;` `&` `|` `(` `)` `{` `}` `<` `>`
// newline), past shell keywords like `then`, env assignments, and prefixes
// like `sudo`. As another command's argument — quoted or not — the phrase
// is inert: echo labels, grep patterns, and prose pasted into a command
// produce a pending id that vacuums up whatever PR URLs the command's
// output happens to contain (e.g. grepping another session's log). Three
// wrappers run their argument as shell text and are scanned recursively:
// `-c` strings to known shells, `eval` arguments, and command substitutions
// (including inside double quotes).

// Prefixes that pass command position through to their own argument.
const COMMAND_PREFIXES = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'builtin',
  'exec',
  'nohup',
  'nice',
  'time',
  'setsid',
  'stdbuf',
])
// Shell keywords that a command can directly follow on the same line. The
// shell recognizes them only unquoted and at the start of a segment.
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'])
// Shells whose `-c` (or bundled `-lc`/`-ec`) argument is itself shell text.
const SHELL_COMMANDS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'fish',
  'pwsh',
])
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const DASH_C_FLAG_RE = /^-[A-Za-z]*c$/

// Comparison text for a word: escapes resolved and quote characters
// removed (`"pr"` compares as `pr`).
function unquoteShellWord(word: string): string {
  return word.replace(/\\(.)/g, '$1').replace(/["'`]/g, '')
}

// Inner text of a fully single/double-quoted word; unquoted words return
// as-is so joining an unquoted `-c` argument still scans.
function stripOuterQuotes(word: string): string {
  const q = word[0]
  return (q === "'" || q === '"') && word.length > 1 && word[word.length - 1] === q
    ? word.slice(1, -1)
    : word
}

// A `cmd:`/`"cmd":` string argument inside a unified-exec JS snippet —
// the form `{cmd:"gh pr create ..."}` (template literals are caught by
// the scanner's command-substitution path instead).
const JS_CMD_STRING_RE = /["']?\bcmd["']?\s*:\s*(["'])((?:\\.|[^\\])*?)\1/g

function jsSnippetInvokesGhPrCreate(input: unknown): boolean {
  if (typeof input !== 'string') return false
  JS_CMD_STRING_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = JS_CMD_STRING_RE.exec(input)) !== null) {
    if (invokesGhPrCreate(m[2].replace(/\\(.)/g, '$1'))) return true
  }
  return false
}

// Inner text and end index of the backtick command substitution starting
// at cmd[open]. An unterminated backtick yields the rest of the string.
function backtickInner(cmd: string, open: number): { text: string; end: number } {
  let i = open + 1
  while (i < cmd.length && cmd[i] !== '`') {
    if (cmd[i] === '\\') i++
    i++
  }
  return { text: cmd.slice(open + 1, i), end: Math.min(i + 1, cmd.length) }
}

interface HeredocDelim {
  delim: string
  stripTabs: boolean
  /** Index right after the delimiter word (back on the command line). */
  end: number
}

// Parses the `<<`/`<<-` operator whose first `<` sits at cmd[lt]. Returns
// null when it isn't a heredoc (`<<<`, or no delimiter word follows).
function parseHeredocOp(cmd: string, lt: number): HeredocDelim | null {
  let i = lt + 2
  let stripTabs = false
  if (cmd[i] === '-') {
    stripTabs = true
    i++
  }
  while (cmd[i] === ' ' || cmd[i] === '\t') i++
  const q = cmd[i]
  if (q === "'" || q === '"') {
    const close = cmd.indexOf(q, i + 1)
    if (close === -1) return null
    return { delim: cmd.slice(i + 1, close), stripTabs, end: close + 1 }
  }
  const m = /^[A-Za-z0-9_]+/.exec(cmd.slice(i, i + 64))
  if (!m) return null
  return { delim: m[0], stripTabs, end: i + m[0].length }
}

// From pos (just after the command line's newline), consume each queued
// heredoc body: lines are literal until one is exactly the delimiter
// (leading tabs stripped for `<<-`). Bodies aren't scanned — prose inside
// (commit-message heredocs are full of apostrophes and parens) would
// otherwise break quote tracking and hide or invent invocations.
function skipHeredocBodies(
  cmd: string,
  pos: number,
  queue: HeredocDelim[]
): number {
  for (const { delim, stripTabs } of queue) {
    while (pos < cmd.length) {
      let end = cmd.indexOf('\n', pos)
      if (end === -1) end = cmd.length
      let line = cmd.slice(pos, end)
      if (stripTabs) line = line.replace(/^\t+/, '')
      pos = end === cmd.length ? end : end + 1
      if (line === delim) break
    }
  }
  return pos
}

// Inner text and end index of the parenthesized group whose `(` sits at
// cmd[open] (used for `$(` substitutions). Quoted spans and heredoc bodies
// inside don't count toward the depth.
function parenInner(cmd: string, open: number): { text: string; end: number } {
  let depth = 0
  const heredocs: HeredocDelim[] = []
  for (let i = open; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === "'" || c === '"') {
      const q = c
      i++
      while (i < cmd.length && cmd[i] !== q) {
        if (q === '"' && cmd[i] === '\\') i++
        i++
      }
      continue
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      const op = parseHeredocOp(cmd, i)
      if (op) {
        heredocs.push(op)
        i = op.end - 1
        continue
      }
    }
    if (c === '\n' && heredocs.length > 0) {
      i = skipHeredocBodies(cmd, i + 1, heredocs) - 1
      heredocs.length = 0
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return { text: cmd.slice(open + 1, i), end: i + 1 }
    }
  }
  return { text: cmd.slice(open + 1), end: cmd.length }
}

// Match gh arguments while retaining the shell command-position rules.
type GhMatcher = (args: string[]) => boolean
const prCreateMatcher: GhMatcher = args => args[0] === 'pr' && args[1] === 'create'

function segmentInvokesGhPrCreate(words: string[], matcher: GhMatcher): boolean {
  let i = 0
  while (i < words.length && SHELL_KEYWORDS.has(words[i])) i++
  for (; i < words.length; i++) {
    const w = unquoteShellWord(words[i])
    if (!ASSIGNMENT_RE.test(w) && !COMMAND_PREFIXES.has(w)) break
  }
  if (i >= words.length) return false
  const cmd0 = unquoteShellWord(words[i])
  const name = cmd0.slice(cmd0.lastIndexOf('/') + 1)
  if (name === 'gh') {
    for (let j = i + 1; j < words.length; j++) {
      const w = unquoteShellWord(words[j])
      if (w === '-R' || w === '--repo') {
        j++
        continue
      }
      if (w.startsWith('--repo=')) continue
      return matcher(words.slice(j).map(unquoteShellWord))
    }
    return false
  }
  if (name === 'eval') {
    return invokesGhPrCreate(
      words.slice(i + 1).map(stripOuterQuotes).join(' '), matcher
    )
  }
  if (SHELL_COMMANDS.has(name)) {
    for (let j = i + 1; j < words.length - 1; j++) {
      if (DASH_C_FLAG_RE.test(unquoteShellWord(words[j]))) {
        // The -c string is the next word; joining the rest also covers
        // argv joined with spaces, where the command string arrives as
        // several words (["/bin/zsh","-lc","gh pr create ..."]).
        return invokesGhPrCreate(
          words.slice(j + 1).map(stripOuterQuotes).join(' '), matcher
        )
      }
    }
  }
  return false
}

// Scan executable gh invocations; the default matcher checks `pr create`.
// REST completions reuse this scanner with a repository-collecting matcher.
function invokesGhPrCreate(cmd: string, matcher: GhMatcher = prCreateMatcher): boolean {
  let i = 0
  const n = cmd.length
  let words: string[] = []
  let word = ''
  const heredocs: HeredocDelim[] = []
  const endWord = () => {
    if (word !== '') {
      words.push(word)
      word = ''
    }
  }
  const endSegment = (): boolean => {
    endWord()
    const hit = words.length > 0 && segmentInvokesGhPrCreate(words, matcher)
    words = []
    return hit
  }
  while (i < n) {
    const c = cmd[i]
    if (c === '\\') {
      if (cmd[i + 1] !== '\n') word += cmd.slice(i, i + 2)
      i += 2
      continue
    }
    if (c === "'" || c === '"') {
      // Keep the quoted span attached to its word. Double quotes still let
      // `$(...)` and backticks execute, so scan those recursively.
      const q = c
      const start = i++
      while (i < n && cmd[i] !== q) {
        if (q === '"' && cmd[i] === '\\') {
          i += 2
          continue
        }
        if (q === '"' && cmd[i] === '`') {
          const inner = backtickInner(cmd, i)
          if (invokesGhPrCreate(inner.text, matcher)) return true
          i = inner.end
          continue
        }
        if (q === '"' && cmd[i] === '$' && cmd[i + 1] === '(') {
          const inner = parenInner(cmd, i + 1)
          if (invokesGhPrCreate(inner.text, matcher)) return true
          i = inner.end
          continue
        }
        i++
      }
      word += cmd.slice(start, Math.min(i + 1, n))
      i++
      continue
    }
    if (c === '`') {
      const inner = backtickInner(cmd, i)
      if (invokesGhPrCreate(inner.text, matcher)) return true
      word += cmd.slice(i, inner.end)
      i = inner.end
      continue
    }
    if (c === '$' && cmd[i + 1] === '(') {
      const inner = parenInner(cmd, i + 1)
      if (invokesGhPrCreate(inner.text, matcher)) return true
      word += cmd.slice(i, inner.end)
      i = inner.end
      continue
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      const op = parseHeredocOp(cmd, i)
      if (op) {
        // The operator + delimiter word are redirect syntax, not argv;
        // the body is skipped when the command line's newline arrives.
        endWord()
        heredocs.push(op)
        i = op.end
        continue
      }
    }
    if (c === '\n') {
      if (endSegment()) return true
      i++
      if (heredocs.length > 0) {
        i = skipHeredocBodies(cmd, i, heredocs)
        heredocs.length = 0
      }
      continue
    }
    if (
      c === ';' ||
      c === '&' ||
      c === '|' ||
      c === '(' ||
      c === ')' ||
      c === '{' ||
      c === '}' ||
      c === '<' ||
      c === '>'
    ) {
      if (endSegment()) return true
      i++
      continue
    }
    if (/\s/.test(c)) {
      endWord()
      i++
      continue
    }
    word += c
    i++
  }
  return endSegment()
}

// Extract the shell-command text from a tool call's arguments. Only
// command-bearing calls (exec/bash/shell) can run `gh pr create` — calls
// like edit/write whose *content* mentions the command must not count.
// Returns null when the args carry no command field.
// Antigravity truncates long tool-call arguments (e.g. a `--body` heredoc)
// mid-value and appends this marker, leaving a JSON string literal without
// its closing quote.
const TRUNCATION_MARKER_RE = /\r?\n<truncated \d+ bytes>$/

// Decodes the surviving prefix of a truncated JSON string literal. The cut
// can land inside an escape (`\`, `\u00`), so up to 5 trailing characters
// are dropped until the prefix parses.
function decodeTruncatedJsonString(text: string): string | null {
  const marker = TRUNCATION_MARKER_RE.exec(text)
  if (!marker || text[0] !== '"') return null
  const body = text.slice(0, marker.index)
  for (let drop = 0; drop <= 5 && drop < body.length; drop++) {
    try {
      const decoded: unknown = JSON.parse(body.slice(0, body.length - drop) + '"')
      if (typeof decoded === 'string') return decoded
    } catch { /* cut inside an escape; drop one more character */ }
  }
  return null
}

function commandTextFromArgs(args: unknown): string | null {
  if (args == null) return null
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args)
      return commandTextFromArgs(parsed)
    } catch {
      return decodeTruncatedJsonString(args) ?? args // raw command string
    }
  }
  // argv arrays (or the string form '["gh","pr","create"]' after the
  // JSON.parse above) scan as space-joined words.
  if (Array.isArray(args)) return args.join(' ')
  if (typeof args === 'object') {
    const cmd = (args as Record<string, unknown>).command
    if (cmd == null) return null
    return commandTextFromArgs(cmd)
  }
  return String(args)
}

// Extract tool-call ids from a confirmed `gh pr create` tool-call line so the
// matching tool result can be attributed precisely. Returns [] when the line
// parses as a known tool-call format but contains no create call (proof it is
// NOT a create). Returns null for unparseable/unknown formats — the caller
// falls back to the lookahead window for those.
function extractToolCallIds(line: string): string[] | null {
  let entry: Record<string, unknown>
  try {
    entry = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const ids: string[] = []
  let recognized = false

  // Claude: message.content[] items of type tool_use with input.command
  // Pi: same array, items of type toolCall with arguments.command (the args
  // may also arrive as a partialJson string while streaming).
  const message = entry.message as Record<string, unknown> | undefined
  const content = message?.content
  if (Array.isArray(content)) {
    recognized = true
    for (const item of content) {
      if (!item || typeof item.id !== 'string') continue
      if (item.type === 'tool_use') {
        const cmd = commandTextFromArgs(item.input)
        if (cmd !== null && invokesGhPrCreate(cmd)) {
          ids.push(item.id)
          continue
        }
      }
      if (item.type === 'toolCall') {
        const cmd =
          commandTextFromArgs(item.arguments) ??
          commandTextFromArgs(item.partialJson)
        if (cmd !== null && invokesGhPrCreate(cmd)) {
          ids.push(item.id)
        }
      }
    }
  }

  // Devin: message.toolCalls[] entries of shape {id, name, arguments}
  // (mirrored from chat_message.tool_calls by devinSync; results arrive as
  // role 'tool' lines carrying message.toolCallId).
  const toolCalls = message?.toolCalls
  if (Array.isArray(toolCalls)) {
    recognized = true
    for (const call of toolCalls) {
      if (!call || typeof call.id !== 'string' || !call.id) continue
      const cmd = commandTextFromArgs(call.arguments)
      if (cmd !== null && invokesGhPrCreate(cmd)) {
        ids.push(call.id)
      }
    }
  }

  // Kimi Code CLI: context.append_loop_event with event.type === 'tool.call'
  if (entry.type === 'context.append_loop_event') {
    recognized = true
    const event = entry.event as Record<string, unknown> | undefined
    if (event?.type === 'tool.call' && typeof event.toolCallId === 'string' && event.toolCallId) {
      const cmd = commandTextFromArgs(event.args)
      if (cmd !== null && invokesGhPrCreate(cmd)) {
        ids.push(event.toolCallId)
      }
    }
  }

  // Grok: top-level tool_calls[] entries of shape {id, name, arguments}
  // (arguments is a JSON string; results arrive as type 'tool_result' lines
  // carrying tool_call_id).
  const grokToolCalls = entry.tool_calls
  if (Array.isArray(grokToolCalls)) {
    recognized = true
    for (const call of grokToolCalls) {
      if (!call || typeof call.id !== 'string' || !call.id) continue
      const cmd = commandTextFromArgs(
        (call as Record<string, unknown>).arguments
      )
      if (cmd !== null && invokesGhPrCreate(cmd)) {
        ids.push(call.id)
      }
    }
  }

  // Codex: payload.type === 'function_call' with command in arguments
  // (custom_tool_call carries the command in input instead — raw shell for
  // older cli, a JS snippet for unified exec).
  const payload = entry.payload as Record<string, unknown> | undefined
  if (
    payload &&
    (payload.type === 'function_call' || payload.type === 'custom_tool_call')
  ) {
    recognized = true
    const cmd = commandTextFromArgs(payload.arguments ?? payload.input)
    if (
      (cmd !== null && invokesGhPrCreate(cmd)) ||
      (payload.type === 'custom_tool_call' &&
        jsSnippetInvokesGhPrCreate(payload.input))
    ) {
      const id =
        typeof payload.call_id === 'string'
          ? payload.call_id
          : typeof payload.id === 'string'
            ? payload.id
            : null
      if (id) ids.push(id)
    }
  }

  return recognized ? ids : null
}

// Codex unified exec (cli ~0.150+): the agent runs commands through an
// `exec` custom_tool_call whose input is a JS snippet, and each finished
// command lands as an event_msg item_completed whose item is a
// CommandExecution carrying argv and captured output on the same entry.
// This is the reliable create signal for that format: the create's own
// tool result is a custom_tool_call_output whose call_id is often a later
// write_stdin poll, not the create call — so id attribution misses it.
function collectCommandExecutionUrls(state: ScanState, line: string): void {
  let entry: Record<string, unknown>
  try {
    entry = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  const payload = entry.payload as Record<string, unknown> | undefined
  if (payload?.type !== 'item_completed') return
  const item = payload.item as Record<string, unknown> | undefined
  if (item?.type !== 'CommandExecution') return
  const cmd = item.command
  const cmdText =
    typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? cmd.join(' ') : null
  if (cmdText === null || !invokesGhPrCreate(cmdText)) return
  const ts = entryTimestampMs(entry)
  for (const key of ['stdout', 'aggregated_output', 'formatted_output']) {
    const out = item[key]
    if (typeof out === 'string' && out) collectUrls(state, out, ts)
  }
}

// JSC substrings (regex captures, split() pieces) share their parent's
// buffer. Storing one in the scan cache pins the whole decoded text (a chunk
// plus any long line it completes) for as long as the entry lives — hundreds of MB across a
// few hundred sessions. Copy anything that outlives the scan.
function detach(text: string): string {
  return text.length === 0 ? '' : Buffer.from(text, 'utf8').toString('utf8')
}

function parseTimestampValue(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function entryTimestampMs(entry: Record<string, unknown> | null | undefined): number | null {
  if (!entry || typeof entry !== 'object') return null
  for (const key of ['timestamp', 'time', 'created_at', 'createdAt'] as const) {
    const ms = parseTimestampValue(entry[key])
    if (ms !== null) return ms
  }
  const msg = entry.message
  if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
    return parseTimestampValue((msg as Record<string, unknown>).timestamp)
  }
  return null
}

function lineTimestampMs(line: string): number | null {
  try {
    const entry = JSON.parse(line) as unknown
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    return entryTimestampMs(entry as Record<string, unknown>)
  } catch {
    return null
  }
}

// Claude Code writes self-contained `{"type":"pr-link",...}` entries when
// it associates the session with a PR (e.g. after pushing to a PR it did
// not create). They carry prUrl/prRepository/prNumber directly, so they
// bypass the create/id machinery entirely.
function collectPrLink(state: ScanState, line: string): void {
  let entry: Record<string, unknown>
  try {
    entry = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  if (entry.type !== 'pr-link') return
  const url = entry.prUrl
  if (typeof url !== 'string') return
  collectUrls(state, url, entryTimestampMs(entry))
}

function collectUrls(
  state: ScanState,
  line: string,
  timestampMs?: number | null
): void {
  let resolvedTs = timestampMs
  PR_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PR_URL_RE.exec(line)) !== null) {
    if (state.seenUrls.has(match[0])) continue
    if (resolvedTs === undefined) resolvedTs = lineTimestampMs(line)
    const url = detach(match[0])
    state.seenUrls.add(url)
    state.prs.push({
      url,
      repo: detach(match[1]),
      number: Number(match[2]),
    })
    state.prTimestamps.push(resolvedTs)
  }
}

// The results of a planner step follow it in call order: call k of step N
// produces step N + 1 + k, a RUN_COMMAND or GENERIC completion. Results stay
// expected until they arrive or the next planner step starts.
function processAntigravityCreate(state: ScanState, line: string): void {
  try {
    const step = JSON.parse(line)
    if (!step || typeof step !== 'object') return
    if (step.type === 'PLANNER_RESPONSE') state.antigravityResultSteps.clear()
    const isCreateResult = step.source === 'MODEL' && state.antigravityResultSteps.has(step.step_index)
    const ts = entryTimestampMs(step as Record<string, unknown>)
    const task = backgroundCreateTask(step, invokesGhPrCreate, isCreateResult)
    // A "Step is still running" placeholder can precede the kickoff or result
    // under the same index, so it does not end the wait.
    if (isCreateResult && (task || step.status !== 'RUNNING')) state.antigravityResultSteps.delete(step.step_index)
    if (task) {
      if (state.backgroundCreates.size >= MAX_PENDING_IDS) {
        const oldest = state.backgroundCreates.values().next().value
        if (oldest) state.backgroundCreates.delete(oldest)
      }
      state.backgroundCreates.add(detach(task))
    }
    for (const url of backgroundCreateUrls(step, state.backgroundCreates, state.logPath)) collectUrls(state, url, ts)
    if (step?.source !== 'MODEL' || !Number.isInteger(step.step_index) || step.status !== 'DONE') return
    if (isCreateResult && typeof step.content === 'string') {
      if (step.type === 'RUN_COMMAND' && !/(?:^|\n)Command exited with code (?!0\.)\d+\./.test(step.content)) {
        collectUrls(state, step.content, ts)
      }
      if (step.type === 'GENERIC') {
        const output = /(?:^|\n)Command exited with code 0\.\r?\n\s*Command output:\r?\n([\s\S]*)/.exec(step.content)
        if (output) collectUrls(state, output[1], ts)
      }
      return
    }
    if (!Array.isArray(step.tool_calls)) return
    if (step.type === 'PLANNER_RESPONSE') {
      step.tool_calls.forEach((call: unknown, position: number) => {
        if (isAntigravityCreateCall(call)) state.antigravityResultSteps.add(step.step_index + 1 + position)
      })
      return
    }
    if (step.type !== 'RUN_COMMAND' || step.tool_calls.length !== 1) return
    const call = step.tool_calls[0]
    if (isAntigravityCreateCall(call) && typeof step.content === 'string') collectUrls(state, step.content, ts)
  } catch { /* Ignore incomplete trajectory steps. */ }
}

function isAntigravityCreateCall(call: unknown): boolean {
  if (!call || typeof call !== 'object') return false
  const { name, args, arguments: rawArgs } = call as { name?: unknown; args?: { CommandLine?: unknown }; arguments?: unknown }
  if (name !== 'run_command') return false
  const command = commandTextFromArgs(args?.CommandLine ?? rawArgs)
  return command !== null && invokesGhPrCreate(command)
}

// gh's creation receipt in output of this session's own create
// (see ghCreateReceipt.ts).
function collectAntigravityReceipt(state: ScanState, line: string): void {
  try {
    const step = JSON.parse(line)
    if (!step || typeof step !== 'object') return
    const ts = entryTimestampMs(step as Record<string, unknown>)
    const urls = antigravityReceiptUrls(state.receipts, step, isAntigravityCreateCall, (command) => invokesGhPrCreate(command))
    for (const url of urls) collectUrls(state, url, ts)
  } catch { /* Ignore incomplete trajectory steps. */ }
}

function processLine(state: ScanState, line: string): void {
  if (
    line.includes('"step_index"') &&
    (line.includes('pull request for ') || line.includes('/task-') || GH_PR_CREATE_LINE_RE.test(line))
  ) {
    collectAntigravityReceipt(state, line)
  }
  if (
    state.antigravityResultSteps.size > 0 ||
    (state.backgroundCreates.size > 0 && line.includes('finished with result:')) ||
    (line.includes('"step_index"') && (line.includes('Tool is running as a background task') || GH_PR_CREATE_LINE_RE.test(line)))
  ) {
    processAntigravityCreate(state, line)
  }
  if (line.includes('"CommandExecution"') && line.includes('pulls')) {
    try {
      const entry = JSON.parse(line) as Record<string, unknown>
      const ts = entryTimestampMs(entry)
      for (const url of restPrCompletionUrls(entry, invokesGhPrCreate)) collectUrls(state, url, ts)
    } catch { /* Ignore malformed records. */ }
  }
  // Connector calls use exact parsed result IDs and structured MCP output;
  // they never enter the CLI's URL/prose fallback path.
  if (line.includes('github_create_pull_request') || line.includes('github.create_pull_request') || state.connectorPending.size > 0) {
    try {
      const entry = JSON.parse(line)
      if (entry && typeof entry === 'object') {
        const ts = entryTimestampMs(entry as Record<string, unknown>)
        for (const url of connectorCompletionUrls(entry)) collectUrls(state, url, ts)
        for (const id of connectorCreateIds(entry)) {
          if (state.connectorPending.size < MAX_PENDING_IDS) {
            state.connectorPending.set(id, PENDING_ID_TTL_LINES)
          }
        }
        for (const result of connectorResults(entry)) {
          if (!state.connectorPending.delete(result.id)) continue
          for (const url of result.urls) collectUrls(state, url, ts)
        }
      }
    } catch { /* Ignore incomplete or malformed records. */ }
  }
  for (const [id, ttl] of state.connectorPending) {
    if (ttl <= 1) state.connectorPending.delete(id)
    else state.connectorPending.set(id, ttl - 1)
  }

  // 0. Codex item_completed CommandExecution entries are self-contained
  //    (argv + stdout on one line); they bypass the id/window machinery.
  if (line.includes('"CommandExecution"') && GH_PR_CREATE_LINE_RE.test(line)) {
    collectCommandExecutionUrls(state, line)
  }

  // 0b. pr-link entries declare the session↔PR association outright.
  if (line.includes('"pr-link"')) {
    collectPrLink(state, line)
  }

  // 1. Tool-result lines referencing a pending call id close it and have
  //    their PR URLs attributed to the session. Run before call registration so
  //    call formats that also carry an id field (e.g. Kimi tool.call toolCallId)
  //    cannot immediately match and consume their own pending id on the call line.
  if (state.pending.length > 0 && RESULT_LINE_RE.test(line)) {
    for (let i = state.pending.length - 1; i >= 0; i--) {
      const pending = state.pending[i]
      for (const id of pending.ids) {
        if (id && line.includes(id)) {
          collectUrls(state, line)
          pending.ids.delete(id)
          break
        }
      }
      if (pending.ids.size === 0) {
        state.pending.splice(i, 1)
      }
    }
  }

  // 2. A `gh pr create` inside an actual tool call registers pending ids
  //    (or opens the fallback window when the entry has no ids).
  if (GH_PR_CREATE_LINE_RE.test(line) && TOOL_CALL_LINE_RE.test(line)) {
    const ids = extractToolCallIds(line)
    if (ids === null) {
      // Unparseable or unknown tool-call format — fall back to the window.
      state.windowRemaining = PR_URL_LOOKAHEAD_LINES
    } else if (ids.length > 0) {
      if (state.pending.length < MAX_PENDING_IDS) {
        state.pending.push({
          ids: new Set(ids),
          ttl: PENDING_ID_TTL_LINES,
        })
      }
    }
    // ids === [] means a parsed entry with no create call — not a create.
  }

  // 3. Fallback: id-less create — capture PR URLs within the window, but
  //    only on lines that look like tool results. Without this guard the
  //    window vacuums up PR URLs from prose, prompts, and command output
  //    that merely discusses PRs (e.g. grep results over another log).
  if (state.windowRemaining > 0) {
    if (RESULT_LINE_RE.test(line)) {
      collectUrls(state, line)
    }
    state.windowRemaining -= 1
  }

  // 4. Expire pending ids so a missing result doesn't leak forever.
  for (const pending of state.pending) {
    pending.ttl -= 1
  }
  state.pending = state.pending.filter((p) => p.ttl > 0 && p.ids.size > 0)
}

function processLines(state: ScanState, text: string): void {
  for (const line of text.split('\n')) {
    processLine(state, line)
  }
}

// Feeds one read chunk. Decoding dominates scan garbage and CPU, yet most
// lines hold no `gh pr create`, so the lines a chunk completes are decoded
// only when something in them can match: a create is waiting for its result,
// or the carried partial line, the seam, or the chunk holds a create
// candidate. A chunk without a newline completes no line; it is only added
// to the partial line. Lines are decoded whole, from line start to newline,
// so no multi-byte character is ever split.
function consumeChunk(state: ScanState, bytes: Buffer): void {
  const lastNewline = bytes.lastIndexOf(0x0a)
  const seamCreate = seamHasCreate(state.partial, bytes)
  const seamLink = seamHasPrLink(state.partial, bytes)
  if (lastNewline === -1) {
    state.partialHasCreate ||= seamCreate || bytes.includes(CREATE_BYTES) || hasAdditionalCandidate(bytes)
    state.partialHasLink ||= seamLink || bytes.includes(PR_LINK_BYTES)
    // Copy: `bytes` views the shared read buffer.
    state.partial.push(Buffer.from(bytes))
    return
  }
  if (
    state.antigravityResultSteps.size > 0 ||
    state.pending.length > 0 ||
    state.connectorPending.size > 0 ||
    state.windowRemaining > 0 ||
    state.partialHasCreate ||
    state.partialHasLink ||
    seamCreate ||
    seamLink ||
    hasCreateCandidate(bytes) ||
    hasPrLinkCandidate(bytes)
  ) {
    const head = bytes.subarray(0, lastNewline)
    const lines =
      state.partial.length > 0 ? Buffer.concat([...state.partial, head]) : head
    processLines(state, lines.toString('utf8'))
  }
  const tail = bytes.subarray(lastNewline + 1)
  state.partial = tail.length > 0 ? [Buffer.from(tail)] : []
  state.partialHasCreate = tail.includes(CREATE_BYTES) || hasAdditionalCandidate(tail)
  state.partialHasLink = tail.includes(PR_LINK_BYTES)
}

/** Parse a complete log file (used by tests and full rescans). */
export function extractPullRequests(content: string): SessionPullRequest[] {
  const state = newScanState()
  processLines(state, content)
  return state.prs
}

function scanLogState(logPath: string): ScanState | null {
  let state = scanCache.get(logPath)

  let stat: fs.Stats
  try {
    stat = fs.statSync(logPath)
  } catch {
    return null
  }

  if (state && (
    stat.dev !== state.device || stat.ino !== state.inode ||
    stat.size < state.offset ||
    (stat.size === state.offset && (stat.mtimeMs !== state.mtimeMs || stat.ctimeMs !== state.ctimeMs))
  )) {
    // Replacement invalidates even a larger file with a preserved mtime.
    // In-place growth remains incremental; ctime changes on every append.
    state = undefined
  }
  if (!state) {
    if (scanCache.size >= MAX_CACHE_ENTRIES) {
      // Evict the oldest entry (Map preserves insertion order).
      const oldest = scanCache.keys().next().value
      if (oldest) scanCache.delete(oldest)
    }
    state = newScanState(logPath)
    scanCache.set(logPath, state)
  }
  if (stat.size === state.offset && stat.mtimeMs === state.mtimeMs) {
    return state
  }

  let fd: number | null = null
  try {
    fd = fs.openSync(logPath, 'r')
    while (state.offset < stat.size) {
      const length = Math.min(READ_CHUNK_BYTES, stat.size - state.offset)
      readBuffer ??= Buffer.allocUnsafe(READ_CHUNK_BYTES)
      const read = fs.readSync(fd, readBuffer, 0, length, state.offset)
      if (read <= 0) break
      consumeChunk(state, readBuffer.subarray(0, read))
      state.offset += read
    }
    state.mtimeMs = stat.mtimeMs
    state.ctimeMs = stat.ctimeMs
    state.device = stat.dev
    state.inode = stat.ino
  } catch (error) {
    logger.warn('pr_extract_error', {
      logPath,
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }

  return state
}

/**
 * Return the PRs created in the given agent log file.
 * Incremental: re-reads only bytes appended since the last call. Always stat
 * the file: a caller-provided size cannot identify equal-size rewrites.
 */
export function getSessionPullRequests(
  logPath: string,
  _knownSize?: number | null
): SessionPullRequest[] {
  const state = scanLogState(logPath)
  return state && state.prs.length ? state.prs.slice() : EMPTY_RESULT
}

/** Return the PRs created in the given agent log file along with entry timestamps. */
export function getSessionPullRequestsTimed(
  logPath: string,
  _knownSize?: number | null
): TimedPullRequest[] {
  const state = scanLogState(logPath)
  return state && state.prs.length
    ? state.prs.map((pr, i) => ({ pr, timestampMs: state.prTimestamps[i] ?? null }))
    : []
}

/** Test helper: drop cached scan state. */
export function clearPrScanCache(): void {
  scanCache.clear()
}
