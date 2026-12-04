import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  coverageEnabled,
  coverageRoot,
  mergeLcov,
  withChildCoverageDir,
  writeMergedLcov,
} from './test-runner-coverage'

describe('coverage args', () => {
  test('detects --coverage', () => {
    expect(coverageEnabled(['--coverage', '--coverage-reporter=lcov'])).toBe(true)
    expect(coverageEnabled(['--coverage=true'])).toBe(true)
    expect(coverageEnabled(['--coverage=false'])).toBe(false)
    expect(coverageEnabled(['--bail'])).toBe(false)
  })

  test('reads the coverage root in both forms, defaulting to coverage', () => {
    expect(coverageRoot(['--coverage'])).toBe('coverage')
    expect(coverageRoot(['--coverage-dir=out/cov'])).toBe('out/cov')
    expect(coverageRoot(['--coverage-dir', 'out/cov'])).toBe('out/cov')
  })

  test('replaces the coverage dir for a child', () => {
    expect(
      withChildCoverageDir(['--coverage', '--coverage-dir', 'x', 'a.test.ts'], 'coverage/parts/001')
    ).toEqual(['--coverage', 'a.test.ts', '--coverage-dir=coverage/parts/001'])
  })

  test('leaves args alone without --coverage', () => {
    expect(withChildCoverageDir(['a.test.ts'], 'p')).toEqual(['a.test.ts'])
  })
})

describe('mergeLcov', () => {
  const partA = ['TN:', 'SF:src/a.ts', 'FNF:2', 'FNH:1', 'DA:1,1', 'DA:2,0', 'LF:2', 'LH:1', 'end_of_record'].join('\n')
  const partB = [
    'TN:', 'SF:src/a.ts', 'FNF:2', 'FNH:2', 'DA:1,0', 'DA:2,3', 'LF:2', 'LH:1', 'end_of_record',
    'TN:', 'SF:src/b.ts', 'FNF:0', 'FNH:0', 'DA:4,0', 'LF:1', 'LH:0', 'end_of_record',
  ].join('\n')

  test('sums line hits per file and recomputes totals', () => {
    expect(mergeLcov([partA, partB])).toBe(
      [
        'TN:', 'SF:src/a.ts', 'FNF:2', 'FNH:2', 'DA:1,1', 'DA:2,3', 'LF:2', 'LH:2', 'end_of_record',
        'TN:', 'SF:src/b.ts', 'FNF:0', 'FNH:0', 'DA:4,0', 'LF:1', 'LH:0', 'end_of_record',
      ].join('\n') + '\n'
    )
  })

  test('takes the union of lines when parts report different line sets', () => {
    // Bun reports only the lines a process saw, so parts disagree on a file's lines.
    const first = ['SF:src/c.ts', 'FNF:1', 'FNH:0', 'DA:1,0', 'end_of_record'].join('\n')
    const second = ['SF:src/c.ts', 'FNF:3', 'FNH:2', 'DA:5,2', 'end_of_record'].join('\n')
    expect(mergeLcov([first, second])).toBe(
      ['TN:', 'SF:src/c.ts', 'FNF:3', 'FNH:2', 'DA:1,0', 'DA:5,2', 'LF:2', 'LH:1', 'end_of_record'].join('\n') + '\n'
    )
  })

  test('never reports more functions hit than found', () => {
    const first = ['SF:src/d.ts', 'FNF:1', 'FNH:1', 'end_of_record'].join('\n')
    const second = ['SF:src/d.ts', 'FNF:0', 'FNH:0', 'end_of_record'].join('\n')
    expect(mergeLcov([first, second])).toContain('FNF:1\nFNH:1\n')
  })

  test('returns an empty report for no input', () => {
    expect(mergeLcov([])).toBe('')
  })

  test('writes the merge of every part directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-merge-'))
    try {
      const parts = path.join(root, 'parts')
      fs.mkdirSync(path.join(parts, '000'), { recursive: true })
      fs.mkdirSync(path.join(parts, '001'), { recursive: true })
      fs.mkdirSync(path.join(parts, '002'), { recursive: true })
      fs.writeFileSync(path.join(parts, '000', 'lcov.info'), partA)
      fs.writeFileSync(path.join(parts, '001', 'lcov.info'), partB)

      expect(writeMergedLcov(root, parts)).toBe(2)
      expect(fs.readFileSync(path.join(root, 'lcov.info'), 'utf8')).toBe(mergeLcov([partA, partB]))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
