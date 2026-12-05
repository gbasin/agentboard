// Enforces, with a plain source scan, that tests and scripts stop a private
// tmux server only through reapPrivateTmuxServer (tests/e2e/tmuxReap.ts).
//
// A bare `kill-server` orphans any login shell that missed its hangup (see
// tmuxGroupedSession.ts): the shell is adopted by PID 1 and holds a pty until
// reboot. After that nothing can prove Agentboard started it, so nothing may
// kill it. The helper records the server's children while the server is still
// their parent, which is the only point where ownership is certain.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '../../..')
const ALLOWED = new Set([
  // The helper itself.
  'tests/e2e/tmuxReap.ts',
  // Shows that a bare kill-server leaves a survivor, then reaps it.
  'src/server/__tests__/e2eTmuxReap.integration.test.ts',
  // This file names the command it forbids.
  'src/server/__tests__/tmuxTeardownConvention.test.ts',
])
// The command as an argv element or inside a tmux command string.
const BARE_KILL_SERVER = /['"`]kill-server['"`]|\btmux\b.*\skill-server\b/

function findBareKillServer(path: string, source: string): string[] {
  if (ALLOWED.has(path)) return []
  const problems: string[] = []
  source.split('\n').forEach((line, index) => {
    const code = line.replace(/^\s*(\/\/|\*|#).*$/, '')
    if (BARE_KILL_SERVER.test(code)) {
      problems.push(`${path}:${index + 1}: bare kill-server (use reapPrivateTmuxServer)`)
    }
  })
  return problems
}

describe('tmux teardown convention', () => {
  test('recognizes a bare kill-server and skips comments', () => {
    expect(findBareKillServer('a.ts', "spawnSync(['tmux', '-S', s, 'kill-server'])")).toHaveLength(1)
    expect(findBareKillServer('a.sh', 'tmux -S "$sock" kill-server')).toHaveLength(1)
    expect(findBareKillServer('a.ts', '// kill-server alone is not enough')).toEqual([])
    expect(findBareKillServer('a.ts', 'reapPrivateTmuxServer(socket)')).toEqual([])
    expect(findBareKillServer('tests/e2e/tmuxReap.ts', "tmux(socket, ['kill-server'])")).toEqual([])
  })

  test('no test or script stops a tmux server without reaping its children', () => {
    const problems: string[] = []
    const glob = new Bun.Glob('{src,tests,scripts}/**/*.{ts,tsx,mjs,sh}')
    for (const path of glob.scanSync({ cwd: REPO_ROOT, onlyFiles: true })) {
      problems.push(...findBareKillServer(path, readFileSync(join(REPO_ROOT, path), 'utf-8')))
    }
    expect(problems).toEqual([])
  })
})
