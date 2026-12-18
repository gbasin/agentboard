// Background run_command records separate the executed command from its output.
// The completion identifies the originating task in both its sender and message.
import fs from 'node:fs'
import path from 'node:path'
import { ghCreateReceiptUrls } from './ghCreateReceipt'

const kickoff = /^Created At: [^\n]+\nTool is running as a background task with task id: ([\w-]+\/task-(\d+))\r?\nTask Description: ([\s\S]*?)\r?\nTask logs are available at: /
const completion = /\n<SYSTEM_MESSAGE>\r?\n\[Message\] timestamp=\S+ sender=([\w-]+\/task-\d+) priority=\S+ content=Task id "\1" finished with result:\r?\n(The tool's output was truncated due to being too long\.[^\r\n]*\r?\n\r?\nHere is a preview[^\r\n]*:\r?\n)?(?:Duration: [^\r\n]+\r?\n)?Command exited with code (\d+)\.\r?\n\s*Command output:\r?\n/
const barePrUrl = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?![/\w#?-])/g
const truncated = /^<truncated \d+ bytes>\r?$/m
const maxTaskLogBytes = 1024 * 1024

// With stdin piped to `gh pr create`, Antigravity can capture the URL and
// progress lines without the "Creating pull request" heading. Require the
// preceding push to the same GitHub repository to distinguish that output
// from later commands that print a PR URL.
const compactReceipt = /^To (?:https:\/\/github\.com\/|(?:git@)?github\.com:)([\w.-]+\/[\w.-]+)\.git\r?\n[ \t]+[^\r\n]+ -> [^\r\n]+\r?\nbranch '[^\r\n]+' set up to track '[^\r\n]+'\.\r?\nWorking\.\.\.\r?\nWorking\.\.\.\r?\n(https:\/\/github\.com\/\1\/pull\/\d+)\r?$/gim

function taskLogOutput(logPath: string | undefined, taskId: string): string {
  if (!logPath) return ''
  const [conversation, task] = taskId.split('/')
  try {
    // Derive the sibling path from the transcript and matched task ID.
    // The textual Log pointer may name any path and is never opened.
    const transcript = fs.realpathSync(logPath)
    const logDir = path.dirname(transcript)
    const generated = path.dirname(logDir)
    if (path.basename(transcript) !== 'transcript.jsonl' || path.basename(logDir) !== 'logs'
      || path.basename(generated) !== '.system_generated' || path.basename(path.dirname(generated)) !== conversation) return ''
    const tasks = path.join(generated, 'tasks')
    if (fs.realpathSync(tasks) !== tasks) return ''
    const fd = fs.openSync(path.join(tasks, `${task}.log`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > maxTaskLogBytes) return ''
      const buffer = Buffer.allocUnsafe(stat.size)
      return fs.readSync(fd, buffer) === stat.size ? buffer.toString('utf8') : ''
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function receiptUrls(output: string, succeeded: boolean): string[] {
  const urls = ghCreateReceiptUrls(output)
  if (succeeded) {
    for (const match of output.matchAll(compactReceipt)) urls.push(match[2])
  }
  return urls
}

export function backgroundCreateTask(
  step: Record<string, unknown>,
  invokesCreate: (command: string) => boolean,
  fromCreateStep = false,
): string | undefined {
  if (step.type !== 'GENERIC' || step.source !== 'MODEL' || step.status !== 'RUNNING' || typeof step.content !== 'string') return
  const match = kickoff.exec(step.content)
  if (match && Number(match[2]) === step.step_index && (fromCreateStep || invokesCreate(match[3]))) return match[1]
}

export function backgroundCreateUrls(step: Record<string, unknown>, pending: Set<string>, logPath?: string): string[] {
  if (step.type !== 'SYSTEM_MESSAGE' || step.source !== 'SYSTEM' || step.status !== 'DONE' || typeof step.content !== 'string') return []
  const match = completion.exec(step.content)
  if (!match || !pending.delete(match[1])) return []
  const output = step.content.slice(match.index + match[0].length).split(/\r?\n(?:Log: file:|<\/SYSTEM_MESSAGE>)/, 1)[0]
  const isTruncated = Array.isArray(step.truncated_fields)
    && step.truncated_fields.includes('content')
    && (Boolean(match[2]) || truncated.test(output))
  const fullOutput = isTruncated ? taskLogOutput(logPath, match[1]) : ''
  const succeeded = match[3] === '0'
  const urls = [...receiptUrls(fullOutput, succeeded), ...receiptUrls(output, succeeded)]
  // A later command can fail after gh has printed its creation receipt.
  if (urls.length || !succeeded) return urls
  return Array.from((fullOutput || output).matchAll(barePrUrl), m => m[0])
}
