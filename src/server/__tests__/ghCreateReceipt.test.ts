import { afterEach, beforeEach, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ghCreateReceiptUrls } from '../ghCreateReceipt'
import { clearPrScanCache, extractPullRequests, getSessionPullRequests } from '../prExtractor'

const SESSION = '11111111-2222-3333-4444-555555555555'
const receipt = (repo = 'example/fixture', url = `https://github.com/${repo}/pull/7`) =>
  `Working...\r\n\r\nCreating draft pull request for feat/x into main in ${repo}\r\n\r\nWorking...\r\n${url}\r\n`
const output = (text: string) =>
  `Created At: now\nCompleted At: now\nCommand exited with code 0.\n\nCommand output:\n${text}`
const step = (index: number, fields: Record<string, unknown>) =>
  JSON.stringify({ step_index: index, source: 'MODEL', status: 'DONE', type: 'GENERIC', ...fields })
const taskMessage = (sender: string, text: string) =>
  `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T00:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=Task id "${sender}" finished with result:\nCommand exited with code 0.\n\nCommand output:\n${text}\nLog: file:///task.log\n</SYSTEM_MESSAGE>`
const numbers = (...lines: string[]) => extractPullRequests(lines.join('\n')).map((pr) => pr.number)

let tempRoot: string
beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentboard-receipt-'))
  clearPrScanCache()
})
afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true })
})

test('receipt needs whole lines and the same repo in the URL', () => {
  expect(ghCreateReceiptUrls(receipt())).toEqual(['https://github.com/example/fixture/pull/7'])
  expect(ghCreateReceiptUrls(receipt().replace('draft ', ''))).toHaveLength(1)
  expect(ghCreateReceiptUrls(receipt('example/fixture', 'https://github.com/other/repo/pull/7'))).toEqual([])
  expect(ghCreateReceiptUrls(receipt().replace('Creating', 'log.txt:3:Creating'))).toEqual([])
  expect(ghCreateReceiptUrls(receipt().replace('Creating', '12: Creating'))).toEqual([])
  expect(ghCreateReceiptUrls(receipt().replace('Working...\r\nhttps', 'Working...\r\nsee https'))).toEqual([])
})

test('a tool result carries the receipt when the create was batched with another call', () => {
  // Two tool calls in one step defeat the adjacent-result path.
  const planner = step(1, { type: 'PLANNER_RESPONSE', tool_calls: [
    { name: 'run_command', args: { CommandLine: JSON.stringify('gh pr create --fill') } },
    { name: 'update_steps', args: { steps: '[]' } },
  ] })
  expect(numbers(planner, step(2, { content: 'OK' }), step(3, { content: output(receipt()) }))).toEqual([7])
})

const run = (command: string) => ({ name: 'run_command', args: { CommandLine: JSON.stringify(command) } })
const planner = (index: number, ...calls: unknown[]) => step(index, { type: 'PLANNER_RESPONSE', tool_calls: calls })
const kickoff = (index: number, description: string) => step(index, { status: 'RUNNING',
  content: `Created At: now\nTool is running as a background task with task id: ${SESSION}/task-${index}\nTask Description: ${description}\nTask logs are available at: file:///task.log` })
const completion = (task: number, text: string) => JSON.stringify({ step_index: 50, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: taskMessage(`${SESSION}/task-${task}`, text) })

test('a background task started by the create step carries the receipt in its completion or status', () => {
  // The logged task description is cut before `gh pr create`, and the
  // completion starts with a truncated-output preview.
  const start = [planner(1, run('cd /wt && git push && gh pr create --fill')), kickoff(2, 'cd /wt && git push && HEAD=$(git')]
  const preview = `The tool's output was truncated due to being too long.\n\nHere is a preview:\n${receipt()}`
  expect(numbers(...start, completion(2, preview))).toEqual([7])
  const status = step(9, { content: `Created At: now\nCompleted At: now\nTask: ${SESSION}/task-2\nStatus: DONE\nLog output:\n${receipt()}` })
  expect(numbers(...start, status)).toEqual([7])
  // A task whose own description runs the create needs no create step.
  expect(numbers(kickoff(2, 'gh pr create --fill'), completion(2, receipt()))).toEqual([7])
})

test('receipts outside this session\'s own create output never count', () => {
  const prose = step(1, { type: 'PLANNER_RESPONSE', content: receipt() })
  const user = JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: receipt() })
  // A subagent reports as its conversation id, not as `<id>/task-N`.
  const subagent = JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=now sender=${SESSION} priority=MESSAGE_PRIORITY_HIGH content=Done:\n${receipt()}` })
  expect(numbers(prose, user, subagent)).toEqual([])
  // Another pane's or file's output, read without a create in the step.
  expect(numbers(planner(1, run('tmux capture-pane -p -t agentboard:3')), step(2, { content: output(receipt()) }))).toEqual([])
  expect(numbers(planner(1, run('cat notes.txt')), step(2, { content: output(receipt()) }))).toEqual([])
  // A result past the create step's tool calls.
  expect(numbers(planner(1, run('gh pr create --fill')), step(2, { content: 'x' }), step(3, { content: output(receipt()) }))).toEqual([])
  // A task this log never started, and text after the task's own output.
  expect(numbers(completion(4, receipt()))).toEqual([])
  const trailing = taskMessage(`${SESSION}/task-2`, 'done') + `\n${receipt()}`
  expect(numbers(kickoff(2, 'gh pr create --fill'), JSON.stringify({ step_index: 50, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: trailing }))).toEqual([])
  // `cat` of another session's JSONL leaves the receipt JSON-escaped on one line.
  expect(ghCreateReceiptUrls(output(JSON.stringify({ content: receipt() })))).toEqual([])
})

test('receipt matching tolerates repo casing and stays linear on long blank lines', () => {
  expect(ghCreateReceiptUrls(receipt().replace('in example/fixture', 'in Example/Fixture'))).toHaveLength(1)
  const started = performance.now()
  expect(ghCreateReceiptUrls(`Creating pull request for a into b in o/r\n${' '.repeat(200_000)}`)).toEqual([])
  expect(performance.now() - started).toBeLessThan(200)
})

test('a receipt appended in a later poll without the word create is scanned', async () => {
  const log = path.join(tempRoot, 'transcript.jsonl')
  await fs.writeFile(log, step(1, { content: 'OK' }) + '\n')
  expect(getSessionPullRequests(log)).toEqual([])
  await fs.appendFile(log, step(2, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"gh pr create --fill"' } }] }) + '\n')
  const line = step(3, { content: output(receipt()) }) + '\n'
  const cut = line.indexOf('pull request for') + 6
  await fs.appendFile(log, line.slice(0, cut))
  getSessionPullRequests(log)
  await fs.appendFile(log, line.slice(cut))
  expect(getSessionPullRequests(log).map((pr) => pr.number)).toEqual([7])
})
