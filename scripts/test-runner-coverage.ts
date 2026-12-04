// test-runner-coverage.ts - per-child coverage output and lcov merging.
//
// The test runner starts many `bun test` processes. Each one writes
// `<coverage-dir>/lcov.info`, so with a shared directory the last process
// overwrites the others. The runner gives every child its own directory
// (`withChildCoverageDir`) and merges the parts afterwards (`mergeLcov`).

import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_COVERAGE_DIR = 'coverage'

export function coverageEnabled(args: string[]): boolean {
  return args.some(
    (arg) => arg === '--coverage' || (arg.startsWith('--coverage=') && arg !== '--coverage=false')
  )
}

/** The coverage directory the caller asked for, `coverage` by default. */
export function coverageRoot(args: string[]): string {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg.startsWith('--coverage-dir=')) return arg.slice('--coverage-dir='.length)
    if (arg === '--coverage-dir' && args[index + 1]) return args[index + 1]
  }
  return DEFAULT_COVERAGE_DIR
}

function withoutCoverageDir(args: string[]): string[] {
  const out: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg.startsWith('--coverage-dir=')) continue
    if (arg === '--coverage-dir') {
      index += 1
      continue
    }
    out.push(arg)
  }
  return out
}

/** Child args that write coverage to `partDir` instead of the shared root. */
export function withChildCoverageDir(args: string[], partDir: string): string[] {
  if (!coverageEnabled(args)) return args
  return [...withoutCoverageDir(args), `--coverage-dir=${partDir}`]
}

interface FileRecord {
  lines: Map<number, number>
  functionsFound: number
  functionsHit: number
}

/**
 * Merges lcov reports: line hit counts are summed per source file. Bun emits
 * only function totals (FNF/FNH), not per-function hits, so the merged FNH is
 * the highest any part reported, a lower bound on the true value.
 */
export function mergeLcov(reports: string[]): string {
  const files = new Map<string, FileRecord>()
  for (const report of reports) {
    let current: FileRecord | null = null
    for (const rawLine of report.split('\n')) {
      const line = rawLine.trim()
      if (line.startsWith('SF:')) {
        const source = line.slice(3)
        current = files.get(source) ?? { lines: new Map(), functionsFound: 0, functionsHit: 0 }
        files.set(source, current)
      } else if (!current) {
        continue
      } else if (line.startsWith('DA:')) {
        const [lineNo, hits] = line.slice(3).split(',').map(Number)
        if (Number.isFinite(lineNo) && Number.isFinite(hits)) {
          current.lines.set(lineNo, (current.lines.get(lineNo) ?? 0) + hits)
        }
      } else if (line.startsWith('FNF:')) {
        current.functionsFound = Math.max(current.functionsFound, Number(line.slice(4)) || 0)
      } else if (line.startsWith('FNH:')) {
        current.functionsHit = Math.max(current.functionsHit, Number(line.slice(4)) || 0)
      } else if (line === 'end_of_record') {
        current = null
      }
    }
  }

  const records: string[] = []
  for (const source of [...files.keys()].sort()) {
    const record = files.get(source)!
    const lineNumbers = [...record.lines.keys()].sort((a, b) => a - b)
    const hitCount = lineNumbers.filter((lineNo) => record.lines.get(lineNo)! > 0).length
    records.push(
      [
        'TN:',
        `SF:${source}`,
        `FNF:${record.functionsFound}`,
        `FNH:${Math.min(record.functionsHit, record.functionsFound)}`,
        ...lineNumbers.map((lineNo) => `DA:${lineNo},${record.lines.get(lineNo)}`),
        `LF:${lineNumbers.length}`,
        `LH:${hitCount}`,
        'end_of_record',
      ].join('\n')
    )
  }
  return records.length > 0 ? `${records.join('\n')}\n` : ''
}

/** Merges every `<partsDir>/<n>/lcov.info` into `<root>/lcov.info`. */
export function writeMergedLcov(root: string, partsDir: string): number {
  const reports: string[] = []
  if (fs.existsSync(partsDir)) {
    for (const entry of fs.readdirSync(partsDir).sort()) {
      const file = path.join(partsDir, entry, 'lcov.info')
      if (fs.existsSync(file)) reports.push(fs.readFileSync(file, 'utf8'))
    }
  }
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'lcov.info'), mergeLcov(reports))
  return reports.length
}
