// gh's own creation receipt in Antigravity command output. `gh pr create`
// running in a terminal (Antigravity's commands do) prints
//
//   Creating [draft ]pull request for <head> into <base> in <owner/repo>
//   Working...
//   https://github.com/<owner/repo>/pull/<n>
//
// gh prints no receipt without a terminal, so Claude and Codex logs never
// carry it. The receipt survives where the create command cannot be paired
// with the very next step: a create batched with other tool calls, a
// background task whose completion starts with a truncated-output preview,
// or output read back through `manage_task status`.
//
// A receipt counts only in output this session's own create produced:
// results of the planner step that ran `gh pr create`, and the output of
// background tasks that step started. A receipt that `cat`, `tmux
// capture-pane` or `gh pr view` prints from elsewhere does not count.

// Whole lines only: a `grep` hit (`file:12:Creating …`), a `view_file`
// listing (`12: Creating …`) or a JSON-escaped copy of another log does not
// start the line with `Creating`. The URL must name the same repository;
// `i` lets the owner/repo casing differ between gh's remote and the URL.
const RECEIPT_RE =
  /^Creating (?:draft )?pull request for \S+ into \S+ in ([\w.-]+\/[\w.-]+)[ \t]*\r?\n(?:[ \t]*(?:Working\.\.\.[ \t]*)?\r?\n)*(https:\/\/github\.com\/\1\/pull\/\d+)[ \t]*\r?$/gim

export function ghCreateReceiptUrls(text: string): string[] {
  return Array.from(text.matchAll(RECEIPT_RE), (match) => match[2])
}

const KICKOFF_RE = /^Created At: [^\n]+\nTool is running as a background task with task id: ([\w-]+\/task-\d+)\r?\nTask Description: ([\s\S]*?)\r?\nTask logs are available at: /
const COMPLETION_RE = /\[Message\] timestamp=\S+ sender=([\w-]+\/task-\d+) priority=\S+ content=Task id "\1" finished with result:\r?\n/
const STATUS_RE = /^Created At: [^\n]+\n(?:(?:Created|Completed) At: [^\n]+\n)*Task: ([\w-]+\/task-\d+)\r?\n/
// A task's output ends where Antigravity appends its log pointer or closes
// the system message; later text in the same step is not this task's.
const OUTPUT_END_RE = /\r?\n(?:Log: file:|<\/SYSTEM_MESSAGE>)/
const MAX_TASKS = 100

export interface ReceiptState {
  // Step indexes (inclusive) of the results of the last planner step that
  // ran `gh pr create`.
  results: { from: number; to: number } | null
  // Background tasks started by a create step or running `gh pr create`.
  tasks: Set<string>
}

export function newReceiptState(): ReceiptState {
  return { results: null, tasks: new Set() }
}

function addTask(state: ReceiptState, id: string): void {
  if (state.tasks.size >= MAX_TASKS) {
    const oldest = state.tasks.values().next().value
    if (oldest) state.tasks.delete(oldest)
  }
  // Copy: a regex capture would pin the whole decoded line in the cache.
  state.tasks.add(Buffer.from(id, 'utf8').toString('utf8'))
}

function taskOutput(text: string, start: number): string {
  return text.slice(start).split(OUTPUT_END_RE, 1)[0]
}

// Feeds one parsed Antigravity step and returns the PR URLs its receipts
// attribute to this session. `isCreateCall` decides whether a tool call
// runs `gh pr create`.
export function antigravityReceiptUrls(
  state: ReceiptState,
  step: Record<string, unknown>,
  isCreateCall: (call: unknown) => boolean,
  invokesCreate: (command: string) => boolean,
): string[] {
  const index = step.step_index
  const content = typeof step.content === 'string' ? step.content : ''
  if (typeof index !== 'number') return []

  if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : []
    state.results = calls.some(isCreateCall) ? { from: index + 1, to: index + calls.length } : null
    return []
  }

  if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE') {
    const done = COMPLETION_RE.exec(content)
    if (!done || !state.tasks.has(done[1])) return []
    return ghCreateReceiptUrls(taskOutput(content, done.index + done[0].length))
  }

  if (step.source !== 'MODEL') return []
  const inResults = state.results !== null && index >= state.results.from && index <= state.results.to
  const kickoff = KICKOFF_RE.exec(content)
  if (kickoff) {
    if (inResults || invokesCreate(kickoff[2])) addTask(state, kickoff[1])
    return []
  }
  const status = STATUS_RE.exec(content)
  if (status) return state.tasks.has(status[1]) ? ghCreateReceiptUrls(content) : []
  return inResults ? ghCreateReceiptUrls(content) : []
}
