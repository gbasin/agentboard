// ci-retry-summary.ts: find retried tests in xcresulttool output.
import { expect, test } from 'bun:test'
import { annotation, batchLabel, markdown, retriedTests } from './ci-retry-summary'

const failure = (name: string) => ({
  nodeType: 'Repetition', name: 'First Run', result: 'Failed',
  children: [{ nodeType: 'Failure Message', name, sourceLocation: { filePath: '/w/ios/UITests/LiveUITests.swift', lineNumber: 32 } }],
})
const results = {
  testNodes: [{
    nodeType: 'Test Plan', name: 'AgentboardSpike', children: [{
      nodeType: 'UI test bundle', name: 'AgentboardSpikeUITests', children: [{
        nodeType: 'Test Suite', name: 'LiveUITests', children: [
          { nodeType: 'Test Case', name: 'testSteady()', nodeIdentifier: 'LiveUITests/testSteady()', result: 'Passed' },
          {
            nodeType: 'Test Case', name: 'testFlaky()', nodeIdentifier: 'LiveUITests/testFlaky()', result: 'Passed',
            children: [failure('XCTAssertTrue failed'), { nodeType: 'Repetition', name: 'Retry 1', result: 'Passed' }],
          },
          {
            nodeType: 'Test Case', name: 'testBroken()', nodeIdentifier: 'LiveUITests/testBroken()', result: 'Failed',
            children: [failure('Menu | missing'), { nodeType: 'Repetition', name: 'Retry 1', result: 'Failed' }],
          },
        ],
      }],
    }],
  }],
}

test('labels a batch from its bundle name', () => {
  expect(batchLabel('ios/evidence/e2e-123-dark-catalog.xcresult')).toBe('dark catalog')
  expect(batchLabel('other.xcresult')).toBe('other.xcresult')
})

test('reports only tests that ran more than once', () => {
  expect(retriedTests('light live', results)).toEqual([
    { batch: 'light live', test: 'LiveUITests/testFlaky()', outcome: 'passed on retry', firstFailure: 'XCTAssertTrue failed (LiveUITests.swift:32)' },
    { batch: 'light live', test: 'LiveUITests/testBroken()', outcome: 'failed', firstFailure: 'Menu | missing (LiveUITests.swift:32)' },
  ])
})

test('renders a table with escaped cells, or a none line', () => {
  const table = markdown(retriedTests('light live', results), 2)
  expect(table).toContain('| light live | `LiveUITests/testFlaky()` | passed on retry | XCTAssertTrue failed (LiveUITests.swift:32) |')
  expect(table).toContain('Menu \\| missing')
  expect(markdown([], 3)).toBe('### Retried tests\n\nNone in 3 batches.\n')
  expect(markdown([], 0)).toContain('No result bundles found.')
})

test('escapes annotation properties and message', () => {
  const [retry] = retriedTests('light live', results)
  expect(annotation({ ...retry, firstFailure: 'a\nb 100%' })).toBe(
    '::warning title=Retried iOS test (passed on retry)::LiveUITests/testFlaky() [light live]: a%0Ab 100%25')
})
