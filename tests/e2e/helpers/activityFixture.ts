// Fixture CLIs render a real prompt in private tmux. Only transcripts are synthetic.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { socketPath } from '../tmuxReap'

export const activityLine = (value: object) => JSON.stringify({ timestamp: new Date().toISOString(), ...value }) + '\n'
function tmux(args: string[]) {
  const dir = process.env.E2E_TMUX_TMPDIR
  if (!dir || !process.env.E2E_TMUX_SESSION) throw new Error('Requires isolated E2E environment')
  const env = { ...process.env }; delete env.TMUX
  const result = spawnSync('tmux', ['-S', socketPath(dir), ...args], { env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}
export function seedActivity(kind: 'claude' | 'codex' | 'antigravity', ownership = false, workspaceKnown = true) {
  const root = process.env.E2E_TMUX_TMPDIR!
  const sessionId = randomUUID(), childId = randomUUID()
  const name = `activity-${kind}-${sessionId.slice(0, 8)}`
  const project = path.join(root, name)
  fs.mkdirSync(project)
  const prompt = `Inspect fixture ${sessionId.slice(0, 8)}`
  const userPrompt = () => activityLine(kind === 'antigravity'
    ? { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>' + prompt + '</USER_REQUEST>' }
    : kind === 'claude'
    ? { type: 'user', sessionId, cwd: project, message: { role: 'user', content: prompt } }
    : { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } })
  const textFile = path.join(project, 'prompt.txt')
  fs.writeFileSync(textFile, kind === 'antigravity' ? '─'.repeat(80) + '\n> ' + prompt + '\n● Ready\n' : `${kind === 'claude' ? '❯' : '›'} ${prompt}\n`)
  const fixtureCli = path.join(project, kind === 'antigravity' ? 'agy' : kind)
  const gate = path.join(project, 'ready')
  // Print only after setting deterministic private-window geometry. This
  // prevents an earlier phone viewport from wrapping the matching prompt.
  fs.writeFileSync(fixtureCli, `#!/bin/sh\nwhile [ ! -f '${gate}' ]; do sleep 0.01; done\ncat '${textFile}'\nif [ "$1" = "--conversation" ]; then printf '%s' "$2" > '${project}/resumed-id'; fi\nsleep 600\n`, { mode: 0o755 })
  let log: string, child: string, agyDbPath: string | undefined
  if (kind === 'claude') {
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', project.replace(/\//g, '-'))
    fs.mkdirSync(dir, { recursive: true })
    log = path.join(dir, `${sessionId}.jsonl`)
    fs.writeFileSync(log, userPrompt() + activityLine({ type: 'api-request' }))
    const childDir = path.join(dir, sessionId, 'subagents')
    fs.mkdirSync(childDir, { recursive: true })
    child = path.join(childDir, `agent-${childId}.jsonl`)
    fs.writeFileSync(child, activityLine({ type: 'assistant', sessionId, agentId: childId, isSidechain: true, cwd: project, message: { content: [{ type: 'tool_use', id: 'bash1', name: 'Bash', input: { command: 'private command must not appear' } }] } }))
    fs.writeFileSync(child.replace('.jsonl', '.meta.json'), JSON.stringify({ description: 'Review activity parser' }))
  } else if (kind === 'antigravity') {
    const home = process.env.AGENTBOARD_ANTIGRAVITY_HOME!
    agyDbPath = path.join(home, 'conversation_summaries.db')
    const logs = (id: string) => path.join(home, 'brain', id, '.system_generated/logs/transcript.jsonl')
    log = logs(sessionId)
    child = logs(childId)
    fs.mkdirSync(path.dirname(log), { recursive: true })
    fs.mkdirSync(path.dirname(child), { recursive: true })
    const init = spawnSync('bun', ['-e', `
      const { Database } = require('bun:sqlite')
      const [file, parent, child, project] = Bun.argv.slice(1)
      const db = new Database(file)
      db.run("PRAGMA journal_mode=WAL")
      db.run("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT, status TEXT NOT NULL DEFAULT '', not_fully_idle NUMERIC NOT NULL DEFAULT 0, killed NUMERIC NOT NULL DEFAULT 0, has_waiting_steps NUMERIC NOT NULL DEFAULT 0, last_modified_time TEXT NOT NULL DEFAULT '')")
      const insert = db.query("INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id, agent_name) VALUES (?, ?, ?, ?)")
      const uris = JSON.stringify(${workspaceKnown} ? [require('node:url').pathToFileURL(project).href] : [])
      insert.run(parent, uris, '', '')
      insert.run(child, uris, parent, 'research')
      db.close()
    `, agyDbPath, sessionId, childId, project], { env: process.env, encoding: 'utf8' })
    if (init.status !== 0) throw new Error(init.stderr)
    fs.writeFileSync(log, userPrompt())
    fs.writeFileSync(child, activityLine({ step_index: 1, source: 'MODEL', status: 'DONE', type: 'PLANNER_RESPONSE',
      created_at: new Date().toISOString(), tool_calls: [{ name: 'read_file', args: { Path: 'secret body' } }] }))
  } else {
    const dir = path.join(process.env.CODEX_HOME!, 'sessions', '2026', '10', '30')
    fs.mkdirSync(dir, { recursive: true })
    log = path.join(dir, `rollout-${sessionId}.jsonl`)
    fs.writeFileSync(log, activityLine({ type: 'session_meta', payload: { id: sessionId, cwd: project, source: 'cli' } }) + userPrompt() + activityLine({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'main1' } }))
    child = path.join(dir, `rollout-${childId}.jsonl`)
    fs.writeFileSync(child, activityLine({ type: 'session_meta', payload: { id: childId, cwd: project, source: { subagent: { thread_spawn: { parent_thread_id: sessionId, agent_path: '/root/review-parser' } } } } }) + activityLine({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'child1' } }) + activityLine({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'exec1', name: 'exec', input: 'secret body' } }))
  }
  const registryControl = path.join(project, 'parked-job.json')
  let registryPath: string | undefined
  if (ownership) {
    if (kind !== 'claude') throw new Error('Ownership fixture is Claude only')
    // A real executable named claude lets process ancestry + UTC start-time
    // validation run unchanged. No ownership observations are mocked.
    // Homebrew's node executable depends on relative dylib paths, so it
    // cannot be relocated. Bun is self-contained and already required here.
    const executable = spawnSync('bun', ['-e', 'console.log(process.execPath)'], { env: process.env, encoding: 'utf8' })
    if (executable.status !== 0) throw new Error(executable.stderr)
    fs.copyFileSync(executable.stdout.trim(), fixtureCli)
    fs.chmodSync(fixtureCli, 0o755)
    const script = path.join(project, 'fixture.cjs')
    fs.writeFileSync(script, `
      const fs = require('node:fs');
      const { execFileSync } = require('node:child_process');
      const record = {
        pid: process.pid, sessionId: ${JSON.stringify(sessionId)},
        procStart: execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='],
          { env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, encoding: 'utf8' }).trim(),
        version: '2.1.322', kind: 'interactive', entrypoint: 'cli', pidDomain: process.platform
      };
      const registryDir = process.env.CLAUDE_CONFIG_DIR + '/sessions';
      fs.mkdirSync(registryDir, { recursive: true });
      const file = registryDir + '/' + process.pid + '.json';
      fs.writeFileSync(${JSON.stringify(path.join(project, 'registry-path'))}, file);
      const publish = () => {
        let parkedJobId;
        try { parkedJobId = JSON.parse(fs.readFileSync(${JSON.stringify(registryControl)}, 'utf8')); } catch {}
        fs.writeFileSync(file + '.tmp', JSON.stringify({ ...record, parkedJobId }));
        fs.renameSync(file + '.tmp', file);
      };
      publish();
      console.log(fs.readFileSync(${JSON.stringify(textFile)}, 'utf8'));
      setInterval(publish, 200);
    `)
  }
  // Publish complete transcripts before the board can discover the window or
  // its prompt. Discovery must never cache a fixture's half-created log tree.
  const windowId = tmux(['new-window', '-d', '-P', '-F', '#{window_id}', '-t', `=${process.env.E2E_TMUX_SESSION}`, '-n', name, '-c', project, ownership ? `'${fixtureCli}' '${path.join(project, 'fixture.cjs')}'` : fixtureCli])
  tmux(['resize-window', '-t', windowId, '-x', '160', '-y', '40'])
  const windowSize = tmux(['display-message', '-p', '-t', windowId, '#{window_width}x#{window_height}'])
  fs.writeFileSync(gate, 'ready')
  return {
    name, log, child, sessionId, childId, project, windowSize,
    setAntigravitySummary(id: string, fields: { status?: string; not_fully_idle?: number; killed?: number; has_waiting_steps?: number; last_modified_time?: string }) {
      if (!agyDbPath) throw new Error('Antigravity fixture only')
      const entries = Object.entries(fields)
      if (!entries.length) return
      const update = spawnSync('bun', ['-e', `
        const { Database } = require('bun:sqlite')
        const [file, id, json] = Bun.argv.slice(1)
        const entries = Object.entries(JSON.parse(json))
        const db = new Database(file)
        db.query('UPDATE conversation_summaries SET ' + entries.map(([k]) => k + ' = ?').join(', ') + ' WHERE conversation_id = ?')
          .run(...entries.map(([, v]) => v), id)
        db.close()
      `, agyDbPath, id, JSON.stringify(fields)], { env: process.env, encoding: 'utf8' })
      if (update.status !== 0) throw new Error(update.stderr)
    },
    // A missed first match is retried on log growth. Model the CLI continuing
    // to emit records until associated, then freeze the parent for child tests.
    refreshPrompt() { fs.appendFileSync(log, userPrompt()) },
    append(value: object) { fs.appendFileSync(child, activityLine(value)) },
    capture() { return tmux(['capture-pane', '-p', '-J', '-t', windowId, '-S', '-100']) },
    park(jobId: string | null) { fs.writeFileSync(registryControl, JSON.stringify(jobId)) },
    stop() {
      if (ownership) {
        try { registryPath = fs.readFileSync(path.join(project, 'registry-path'), 'utf8') } catch {}
      }
 try { tmux(['kill-window', '-t', windowId]) }
      catch (error) { if (!String(error).includes("can't find window")) throw error }
      if (registryPath) fs.rmSync(registryPath, { force: true })
    },
  }
}
