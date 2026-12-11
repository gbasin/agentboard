import { afterEach, beforeEach, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { clearPrScanCache, extractPullRequests, getSessionPullRequests } from '../prExtractor'

const conversation = '11111111-2222-3333-4444-555555555555'
const otherConversation = '22222222-3333-4444-5555-666666666666'
const task = `${conversation}/task-7`
const firstUrl = 'https://github.com/example/first/pull/10'
const secondUrl = 'https://github.com/example/second/pull/20'
const command = "git push -u origin topic && cat <<'BODY' | gh pr create --repo example/first --body-file -\nSummary\nBODY"

function start(taskId = task, description = command, advertisedLog = 'file:///tmp/task-7.log') {
  return JSON.stringify({
    step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
    content: [
      'Created At: now',
      `Tool is running as a background task with task id: ${taskId}`,
      `Task Description: ${description}`,
      `Task logs are available at: ${advertisedLog}`,
    ].join('\n'),
  })
}

function finish(output: string, {
  sender = task, taskId = sender, exitCode = 0, truncated = false, advertisedLog = 'file:///tmp/task-7.log',
}: { sender?: string; taskId?: string; exitCode?: number; truncated?: boolean; advertisedLog?: string } = {}) {
  return JSON.stringify({
    step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
    ...(truncated ? { truncated_fields: ['content'] } : {}),
    content: [
      'Notification',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=now sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:`,
      'Duration: 24s',
      `Command exited with code ${exitCode}.`,
      '',
      'Command output:',
      output,
      `Log: ${advertisedLog}`,
      '</SYSTEM_MESSAGE>',
    ].join('\n'),
  })
}

function pushedPr(repo: string, prUrl: string) {
  return [
    "remote: Create a pull request for 'topic' on GitHub by visiting:",
    `remote:      https://github.com/${repo}/pull/new/topic`,
    `To https://github.com/${repo}.git`,
    ' * [new branch]      topic -> topic',
    "branch 'topic' set up to track 'origin/topic'.",
    'Working...',
    'Working...',
    prUrl,
    '',
  ].join('\r\n')
}

let systemDir: string
let transcript: string
let taskLog: string
let tempRoot: string

beforeEach(async () => {
  clearPrScanCache()
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentboard-task-receipt-'))
  systemDir = path.join(tempRoot, 'brain', conversation, '.system_generated')
  transcript = path.join(systemDir, 'logs', 'transcript.jsonl')
  taskLog = path.join(systemDir, 'tasks', 'task-7.log')
  await fs.mkdir(path.dirname(transcript), { recursive: true })
  await fs.mkdir(path.dirname(taskLog), { recursive: true })
})

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true })
})

test('attributes a background create mixed with git push and ignores unrelated URLs', () => {
  const output = pushedPr('example/first', firstUrl)
    + pushedPr('example/first', secondUrl)
    + pushedPr('example/first', 'https://github.com/example/first/pull/98#issuecomment-1')
    + '\r\nhttps://github.com/example/first/pull/99\r\n'
  expect(extractPullRequests([start(), finish(output)].join('\n')).map(pr => pr.url)).toEqual([firstUrl])
})

test('requires a successful, matching create task for a push and progress receipt', () => {
  const output = pushedPr('example/first', firstUrl)
  const mismatchedSender = finish(output, { sender: `${conversation}/task-9`, taskId: task })
  const untrackedTask = finish(output, { sender: `${otherConversation}/task-7` })
  const failedTask = finish(output, { exitCode: 1 })
  expect(extractPullRequests([start(), mismatchedSender, untrackedTask, failedTask].join('\n'))).toEqual([])
  expect(extractPullRequests([start(task, 'gh pr view 10'), finish(output)].join('\n'))).toEqual([])
})

test('recovers all PRs from the task sidecar when the completion output is truncated', async () => {
  const preview = `check: ok\r\n<truncated 2000 bytes>\r\n${pushedPr('example/second', secondUrl)}`
  const decoyLog = path.join(tempRoot, 'advertised.log')
  const advertisedLog = pathToFileURL(decoyLog).href
  await fs.writeFile(decoyLog, pushedPr('example/other', 'https://github.com/example/other/pull/99'))
  await fs.writeFile(taskLog, pushedPr('example/first', firstUrl) + pushedPr('example/second', secondUrl))
  await fs.writeFile(transcript, start(task, `${command}\n<truncated 1000 bytes>`, advertisedLog) + '\n')
  expect(getSessionPullRequests(transcript)).toEqual([])
  await fs.appendFile(transcript, finish(preview, { truncated: true, advertisedLog }) + '\n')
  expect(getSessionPullRequests(transcript).map(pr => pr.url)).toEqual([firstUrl, secondUrl])
})

test('does not recover from a truncation marker without the transcript truncation flag', async () => {
  const preview = 'check: ok\r\n<truncated 2000 bytes>\r\n'
  await fs.writeFile(taskLog, pushedPr('example/first', firstUrl))
  await fs.writeFile(transcript, [start(), finish(preview), ''].join('\n'))
  expect(getSessionPullRequests(transcript)).toEqual([])
})

test('rejects task sidecar recovery for a different conversation or symlink', async () => {
  const preview = 'check: ok\r\n<truncated 2000 bytes>\r\n'
  const otherTask = `${otherConversation}/task-7`
  await fs.writeFile(taskLog, pushedPr('example/first', firstUrl))
  const differentConversation = [start(otherTask), finish(preview, { sender: otherTask, truncated: true })]
  await fs.writeFile(transcript, [...differentConversation, ''].join('\n'))
  expect(getSessionPullRequests(transcript)).toEqual([])

  const externalLog = path.join(tempRoot, 'external.log')
  await fs.rename(taskLog, externalLog)
  await fs.symlink(externalLog, taskLog)
  clearPrScanCache()
  await fs.writeFile(transcript, [start(), finish(preview, { truncated: true }), ''].join('\n'))
  expect(getSessionPullRequests(transcript)).toEqual([])
})
