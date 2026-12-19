import { describe, expect, test } from 'bun:test'
import { detectsPermissionPrompt } from '../SessionManager'

describe('detectsPermissionPrompt', () => {
  test('matches prompts even with ansi escapes', () => {
    const content = [
      'some output',
      '\u001b[31m❯ 1. Yes\u001b[0m',
      '2. No',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('ignores prompts outside the recent window', () => {
    const lines = Array.from({ length: 11 }, (_, index) =>
      index === 0 ? 'Do you want to proceed?' : `line-${index}`
    )

    expect(detectsPermissionPrompt(lines.join('\n'))).toBe(false)
  })

  test('returns false when no prompts are present', () => {
    const content = ['hello', 'world', 'done'].join('\n')
    expect(detectsPermissionPrompt(content)).toBe(false)
  })

  test('does not match "1. Allow" appearing mid-sentence', () => {
    const content = [
      '3. **fix: prevent false positive permission detection**',
      '   - Regex was matching "1. Allow" in regular numbered lists',
      '   - Added fix to require start of line',
    ].join('\n')
    expect(detectsPermissionPrompt(content)).toBe(false)
  })

  test('matches Devin CLI approval menu', () => {
    const content = [
      'Devin wants to run: rm -rf build/',
      '',
      '  Approve once',
      '  This session',
      '  Auto-approve edits in workspace dirs',
      '  Deny',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('matches Devin network permission prompt', () => {
    const content = ['Allow api.example.com?', '  Yes, allow once', '  No, deny'].join(
      '\n'
    )

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('matches AskUserQuestion selection menu', () => {
    const content = [
      'Which issue would you like me to investigate?',
      '',
      '❯ 1. Fix orphaned sessions',
      '     Update logPoller.ts to backfill lastUserMessage',
      '  2. Fix stale data check',
      '     Modify logMatchWorker.ts to re-extract when stored value might be wrong',
      '  3. Debug specific sessions',
      '  4. Add logging/diagnostics',
      '  5. Type something.',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('matches tall AskUserQuestion card via footer when ❯ scrolls out', () => {
    const content = [
      'Which hosted substrate should run the iOS simulator lane?',
      '',
      '❯ 1. EAS Workflows maestro job (Recommended)',
      '     Expo builds the simulator app and runs Maestro flows with shards',
      '     + retries, $0.075/min + $0.05/job, YAML-driven. No runner upkeep.',
      '  2. Expand GitHub Actions macOS',
      '     Grow ios-smoke from nightly evidence into a PR or merge-queue',
      '     lane. $0.062/min, full shell control (notifyutil, simctl push).',
      '  3. Appetize.io streamed simulators',
      '     $59/mo, Playwright SDK, biometry() built in.',
      '  4. Maestro Cloud hosted devices',
      '     $250/device/mo, unlimited runs, AI assertions included.',
      '  5. Type something.',
      '  6. Chat about this',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  // Captured from Antigravity CLI 1.5.24 panes.
  test('matches Antigravity ask_question card', () => {
    const content = [
      '? Q3: what sequence should the checklist follow?',
      '',
      'Question',
      '─'.repeat(60),
      '',
      'Question 1/1: Q3: what sequence should the checklist follow?',
      '',
      '> 1. (Recommended) Momentum first, soft check last (P3)',
      '  2. Soft check first (P2)',
      '  3. Any order inside Get pre-approved',
      '  4. Write-in...',
      '',
      '  ↑/↓ Navigate · enter Select · esc Skip',
      'esc to cancel                                        auto',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('matches Kimi Code CLI approval, trust, and question cards', () => {
    expect(detectsPermissionPrompt([
      'Run this command?',
      'rm -rf dist/',
      '1. Approve once',
      '↑/↓ select · 1–3 choose · ↵ confirm',
    ].join('\n'))).toBe(true)

    expect(detectsPermissionPrompt([
      'Do you trust this workspace?',
      'Trust and continue',
      'Exit',
    ].join('\n'))).toBe(true)

    expect(detectsPermissionPrompt([
      'Review your answer before submit',
      '1. Option A',
    ].join('\n'))).toBe(true)
  })

  test('matches Antigravity multi-select question card', () => {
    const content = [
      'Question 2/2: Pick fruits:',
      '',
      '> 1. [ ] apple',
      '  2. [ ] pear',
      '  3. Write-in...',
      '',
      '  ↑/↓ Navigate · ← Back · space Toggle · enter Submit All · esc Skip',
      'esc to cancel                        accept-edits · Orchestrator',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('matches Antigravity command approval card', () => {
    const content = [
      'Requesting permission for:',
      '   curl -sS https://example.com',
      '',
      'Run this command?',
      '> 1. Yes, run command',
      "  2. Yes, and always allow in this conversation for commands that start with 'curl'",
      '  3. No, cancel',
      '',
      '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
      'esc to cancel                        accept-edits · Orchestrator',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('ignores an answered Antigravity question', () => {
    const content = [
      '? Pick a color:',
      '> red',
      '? Pick fruits:',
      '> apple',
      '',
      '  Your answers:',
      '  • Color: red',
      '─'.repeat(60),
      '>',
      '─'.repeat(60),
      '? for shortcuts                      accept-edits · Orchestrator',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(false)
  })

  test('matches a tall Antigravity card when only the footer is in view', () => {
    const content = [
      ...Array.from({ length: 9 }, (_, index) => `  option detail line ${index}`),
      '  ↑/↓ Navigate · enter Confirm',
    ].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(true)
  })

  test('does not treat a Claude Code footer alone as an Antigravity card', () => {
    const content = ['some output', '↑/↓ to navigate'].join('\n')

    expect(detectsPermissionPrompt(content)).toBe(false)
  })
})
