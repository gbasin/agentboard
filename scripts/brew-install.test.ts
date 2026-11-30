// scripts/brew-install.sh retries transient Homebrew failures with auto-update off.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function run(failures: number) {
  const root = mkdtempSync(join(tmpdir(), 'brew-install-'))
  try {
    const bin = join(root, 'bin'), log = join(root, 'calls')
    mkdirSync(bin)
    writeFileSync(join(bin, 'brew'), `#!/bin/bash
echo "$* auto_update=$HOMEBREW_NO_AUTO_UPDATE" >> "$CALL_LOG"
[ "$(wc -l < "$CALL_LOG")" -gt "$FAILURES" ]
`, { mode: 0o755 })
    const proc = Bun.spawn([new URL('./brew-install.sh', import.meta.url).pathname, 'tmux'], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALL_LOG: log, FAILURES: String(failures), BREW_INSTALL_DELAY_SECONDS: '0' },
      stdout: 'pipe', stderr: 'pipe',
    })
    const status = await proc.exited
    return { status, calls: readFileSync(log, 'utf8').trim().split('\n') }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('installs once with Homebrew auto-update off', async () => {
  const { status, calls } = await run(0)
  expect(status).toBe(0)
  expect(calls).toEqual(['install tmux auto_update=1'])
})

test('retries a transient failure', async () => {
  const { status, calls } = await run(2)
  expect(status).toBe(0)
  expect(calls).toHaveLength(3)
})

test('fails after three attempts', async () => {
  const { status, calls } = await run(3)
  expect(status).toBe(1)
  expect(calls).toHaveLength(3)
})
