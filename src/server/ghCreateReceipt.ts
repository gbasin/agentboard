// gh's own creation receipt in Antigravity command output. `gh pr create`
// running in a terminal (Antigravity's commands do) prints
//
//   Creating [draft ]pull request for <head> into <base> in <owner/repo>
//   Working...
//   https://github.com/<owner/repo>/pull/<n>
//
// The receipt is printed only by a successful create, so it attributes the
// PR however the command was logged: truncated, run as a background task,
// or batched with other tool calls in one step. gh prints no receipt
// without a terminal, so Claude and Codex logs never carry it.

// Whole lines only: a `grep` hit (`file:12:Creating …`), a `view_file`
// listing (`12: Creating …`) or a JSON-escaped copy of another log does not
// start the line with `Creating`, and the URL must name the same repo.
const RECEIPT_RE =
  /^Creating (?:draft )?pull request for \S+ into \S+ in ([\w.-]+\/[\w.-]+)[ \t]*\r?\n(?:[ \t]*(?:Working\.\.\.)?[ \t]*\r?\n)*(https:\/\/github\.com\/\1\/pull\/\d+)[ \t]*\r?$/gm

export function ghCreateReceiptUrls(text: string): string[] {
  return Array.from(text.matchAll(RECEIPT_RE), (match) => match[2])
}

// Text in an Antigravity step that is command output this session produced:
// a tool result (MODEL step other than the planner's own response), or the
// completion of one of its background tasks. User input, the model's prose,
// and messages from other conversations (subagents report as `sender=<id>`
// without `/task-N`) never count.
const TASK_COMPLETION_RE =
  /\[Message\] timestamp=\S+ sender=([\w-]+\/task-\d+) priority=\S+ content=Task id "\1" finished with result:/

export function antigravityReceiptText(step: Record<string, unknown>): string | null {
  if (typeof step.content !== 'string') return null
  if (step.source === 'MODEL' && step.type !== 'PLANNER_RESPONSE') return step.content
  if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE' && TASK_COMPLETION_RE.test(step.content)) {
    return step.content
  }
  return null
}
