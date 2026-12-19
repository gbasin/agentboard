/** Isolated full-app test server with real Claude/Codex windows. No live tmux or app data. */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
const repo = resolve(import.meta.dir, '../..')
const root = mkdtempSync('/tmp/abac-')
const workspace = join(root, 'workspace')
mkdirSync(workspace)
const env = { ...process.env, TMUX: undefined, CLAUDECODE: undefined, TMUX_TMPDIR: root }
const session = 'autocorrect-test'
function tmux(args: string[]) {
  const result = Bun.spawnSync(['tmux', '-L', 'default', ...args], { env, cwd: workspace })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}
// Preserve normal CLI authentication. Disable Claude's hooks/tools; Codex runs read-only.
const commands = {
  claude: ['claude', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', '{"disableAllHooks":true}', '--append-system-prompt', 'This is a keyboard input test. Reply OK only. Do not use tools.'],
  codex: ['codex', '--sandbox', 'read-only', '--no-alt-screen', '-c', 'developer_instructions="This is a keyboard input test. Reply OK only. Do not use tools."'],
}
function quote(value: string) { return "'" + value.replaceAll("'", "'\\''") + "'" }
for (const [index, [name, args]] of Object.entries(commands).entries()) {
  const command = args.map(quote).join(' ')
  tmux(index === 0 ? ['new-session', '-d', '-s', session, '-n', name, '-x', '80', '-y', '30', command]
    : ['new-window', '-t', session, '-n', name, command])
}
for (const name of ['claude', 'codex', 'pi', 'devin', 'grok']) mkdirSync(join(root, name))
const appEnv = { ...env, PORT: '18502', TMUX_SESSION: session, DISCOVER_PREFIXES: session,
  AGENTBOARD_DATA_DIR: root, AGENTBOARD_DB_PATH: join(root, 'agentboard.db'), LOG_FILE: join(root, 'app.log'),
  AGENTBOARD_STATIC_DIR: join(repo, 'dist/client'), CLAUDE_CONFIG_DIR: join(root, 'claude'),
  AGENTBOARD_ANTIGRAVITY_HOME: join(root, 'antigravity-cli'),
  KIMI_CODE_HOME: join(root, 'kimi-code'),
  CODEX_HOME: join(root, 'codex'), PI_HOME: join(root, 'pi'), DEVIN_CLI_DIR: join(root, 'devin'), GROK_HOME: join(root, 'grok'),
}
const app = Bun.spawn(['bun', 'src/server/index.ts'], { cwd: repo, env: appEnv, stdout: Bun.file(join(root, 'server.log')), stderr: Bun.file(join(root, 'server.err')) })
writeFileSync(join(root, 'run.json'), JSON.stringify({root, workspace, session, port:18502, appPid:app.pid}, null, 2))
console.log(JSON.stringify({root, session, port:18502, appPid:app.pid}))
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  app.kill('SIGTERM')
  await app.exited
  // Stop only sessions on the private socket created by this run.
  try { for (const name of tmux(['list-sessions', '-F', '#{session_name}']).split('\n')) tmux(['kill-session', '-t', `=${name}`]) } catch { /* server exits when its final session closes */ }
  process.exit(0)
}
process.on('SIGINT', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
await app.exited
