// wait_load_settled in ci-readiness.sh: start tests once the 1-minute load
// average drops below the threshold, or after the timeout regardless.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function run(loads: number[], threshold: number, timeout: number) {
  const root = mkdtempSync(join(tmpdir(), 'ios-ci-load-'))
  try {
    const bin = join(root, 'bin'), samples = join(root, 'samples'), count = join(root, 'count')
    mkdirSync(bin)
    writeFileSync(samples, loads.join('\n') + '\n')
    // Each call returns the next sample, repeating the last one.
    writeFileSync(join(bin, 'sysctl'), `#!/bin/bash
n=$(( $(cat "$COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$COUNT"
total=$(wc -l < "$SAMPLES"); [ "$n" -gt "$total" ] && n=$total
echo "{ $(sed -n "\${n}p" "$SAMPLES") 1.00 1.00 }"
`, { mode: 0o755 })
    const proc = Bun.spawn(['/bin/bash', '-c', 'set -euo pipefail; source "$HELPER"; wait_load_settled "$THRESHOLD" "$TIMEOUT"'], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HELPER: new URL('./ci-readiness.sh', import.meta.url).pathname,
        SAMPLES: samples, COUNT: count, THRESHOLD: String(threshold), TIMEOUT: String(timeout), IOS_E2E_LOAD_POLL_SECONDS: '0' },
      stdout: 'pipe', stderr: 'pipe',
    })
    const status = await proc.exited
    const out = await new Response(proc.stdout).text()
    return { status, out, calls: Number(readFileSync(count, 'utf8')) }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('returns at once when the load is already below the threshold', async () => {
  const { status, out, calls } = await run([12.5], 25, 60)
  expect(status).toBe(0)
  expect(calls).toBe(1)
  expect(out).toContain('load 12.5 below 25')
})

test('waits until the load drops below the threshold', async () => {
  const { status, out, calls } = await run([480.2, 120, 25, 24.9], 25, 60)
  expect(status).toBe(0)
  expect(calls).toBe(4)
  expect(out).toContain('load 24.9 below 25')
})

test('starts tests after the timeout when the load never settles', async () => {
  const { status, out } = await run([500], 25, 1)
  expect(status).toBe(0)
  expect(out).toContain('still at or above 25 after 1 s; starting tests')
})
