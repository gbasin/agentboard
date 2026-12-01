// CI only. List the tests in Native iOS result bundles that failed a run
// and were retried, so tests that pass only on retry stay visible on green
// runs. Prints a Markdown table for $GITHUB_STEP_SUMMARY and a warning
// annotation per test, which the checks API keeps for later comparison.
// Usage: bun ios/scripts/ci-retry-summary.ts ios/evidence/*.xcresult
// With GITHUB_STEP_SUMMARY set, the table is appended there; otherwise it is
// printed after the annotations.
import { appendFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'

type Node = {
  name?: string
  nodeType?: string
  nodeIdentifier?: string
  result?: string
  sourceLocation?: { filePath?: string; lineNumber?: number }
  children?: Node[]
}

export type Retry = { batch: string; test: string; outcome: 'passed on retry' | 'failed'; firstFailure: string }

/** Batch label from a bundle named e2e-<run>-<mode>-<shard>.xcresult. */
export function batchLabel(path: string): string {
  const match = basename(path).match(/-(light|dark)-([^.]+)\.xcresult$/)
  return match ? `${match[1]} ${match[2]}` : basename(path)
}

/** Test cases that ran more than once, from `xcresulttool get test-results tests`. */
export function retriedTests(batch: string, results: { testNodes?: Node[] }): Retry[] {
  const found: Retry[] = []
  const walk = (node: Node) => {
    const runs = (node.children ?? []).filter(child => child.nodeType === 'Repetition')
    if (node.nodeType === 'Test Case' && runs.length > 1) {
      const message = runs.find(run => run.result === 'Failed')?.children?.find(child => child.nodeType === 'Failure Message')
      const where = message?.sourceLocation?.filePath
        ? ` (${basename(message.sourceLocation.filePath)}:${message.sourceLocation.lineNumber ?? '?'})` : ''
      found.push({
        batch,
        test: node.nodeIdentifier ?? node.name ?? 'unknown test',
        outcome: node.result === 'Passed' ? 'passed on retry' : 'failed',
        firstFailure: (message?.name ?? 'no failure message') + where,
      })
    }
    for (const child of node.children ?? []) walk(child)
  }
  for (const node of results.testNodes ?? []) walk(node)
  return found
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()

export function markdown(retries: Retry[], bundles: number): string {
  if (bundles === 0) return '### Retried tests\n\nNo result bundles found.\n'
  if (retries.length === 0) return `### Retried tests\n\nNone in ${bundles} batch${bundles === 1 ? '' : 'es'}.\n`
  const rows = retries.map(r => `| ${cell(r.batch)} | \`${cell(r.test)}\` | ${r.outcome} | ${cell(r.firstFailure)} |`)
  return ['### Retried tests', '', '| Batch | Test | Outcome | First failure |', '| --- | --- | --- | --- |', ...rows, ''].join('\n')
}

/** GitHub annotation; properties and message use the workflow-command escapes. */
export function annotation(retry: Retry): string {
  const escape = (text: string) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  const title = escape(`Retried iOS test (${retry.outcome})`).replace(/:/g, '%3A').replace(/,/g, '%2C')
  return `::warning title=${title}::${escape(`${retry.test} [${retry.batch}]: ${retry.firstFailure}`)}`
}

if (import.meta.main) {
  const bundles = process.argv.slice(2).filter(path => existsSync(path))
  const retries: Retry[] = []
  for (const path of bundles) {
    const proc = Bun.spawnSync(['xcrun', 'xcresulttool', 'get', 'test-results', 'tests', '--path', path], { env: process.env })
    if (proc.exitCode !== 0) {
      console.error(`xcresulttool failed for ${path}: ${proc.stderr.toString().trim()}`)
      continue
    }
    retries.push(...retriedTests(batchLabel(path), JSON.parse(proc.stdout.toString())))
  }
  // The runner reads workflow commands from stdout; the table goes to the
  // job summary when the runner provides one.
  for (const retry of retries) console.log(annotation(retry))
  const summary = markdown(retries, bundles.length)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  else process.stdout.write(summary)
}
