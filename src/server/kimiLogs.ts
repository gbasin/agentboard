// Kimi Code CLI stores modern sessions under $KIMI_CODE_HOME/sessions/<workDirKey>/<sessionId>/
// with state.json and agents/<agentId>/wire.jsonl (and legacy sessions under ~/.kimi/sessions/).
import fs from 'node:fs'
import path from 'node:path'

export interface KimiSessionInfo {
  sessionRoot: string
  sessionId: string
  agentId: string
  isMain: boolean
  legacy: boolean
}

function userHome(): string {
  return process.env.HOME || process.env.USERPROFILE || ''
}

export function kimiHome(): string {
  return process.env.KIMI_CODE_HOME?.trim() || path.join(userHome(), '.kimi-code')
}

export function kimiSessionsDir(): string {
  return path.join(kimiHome(), 'sessions')
}

export function legacyKimiHome(): string | null {
  return process.env.KIMI_CODE_HOME?.trim() ? null : path.join(userHome(), '.kimi')
}

export function legacyKimiSessionsDir(): string | null {
  const home = legacyKimiHome()
  return home ? path.join(home, 'sessions') : null
}

export function kimiLockDir(): string {
  return path.join(kimiHome(), 'locks', 'sessions')
}

function isInsideDir(file: string, dir: string): string | null {
  const resolvedFile = path.resolve(file)
  const resolvedDir = path.resolve(dir)
  const relative = path.relative(resolvedDir, resolvedFile)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null
  }
  return relative.split(path.sep).join('/')
}

export function kimiSessionInfo(file: string): KimiSessionInfo | null {
  if (path.basename(file) !== 'wire.jsonl') return null

  const modernSessions = kimiSessionsDir()
  const modernRel = isInsideDir(file, modernSessions)
  if (modernRel) {
    const parts = modernRel.split('/')
    // <workDirKey>/<sessionId>/agents/<agentId>/wire.jsonl
    if (parts.length === 5 && parts[2] === 'agents' && parts[1] && parts[3]) {
      return {
        sessionRoot: path.join(path.resolve(modernSessions), parts[0], parts[1]),
        sessionId: parts[1],
        agentId: parts[3],
        isMain: parts[3] === 'main',
        legacy: false,
      }
    }
    return null
  }

  const legacySessions = legacyKimiSessionsDir()
  if (legacySessions) {
    const legacyRel = isInsideDir(file, legacySessions)
    if (legacyRel) {
      const parts = legacyRel.split('/')
      // <workspace-hash>/<sessionId>/wire.jsonl
      if (parts.length === 3 && parts[0] && parts[1]) {
        return {
          sessionRoot: path.join(path.resolve(legacySessions), parts[0], parts[1]),
          sessionId: parts[1],
          agentId: 'main',
          isMain: true,
          legacy: true,
        }
      }
    }
  }

  return null
}

export function isKimiAuxiliaryFile(file: string): boolean {
  const inModern = isInsideDir(file, kimiHome()) !== null
  const legacyHome = legacyKimiHome()
  const inLegacy = legacyHome ? isInsideDir(file, legacyHome) !== null : false
  if (!inModern && !inLegacy) return false
  const info = kimiSessionInfo(file)
  return !info || !info.isMain
}

export function kimiProjectPath(sessionRootOrFile: string): string | null {
  const sessionRoot =
    path.basename(sessionRootOrFile) === 'wire.jsonl'
      ? kimiSessionInfo(sessionRootOrFile)?.sessionRoot
      : sessionRootOrFile
  if (!sessionRoot) return null
  try {
    const raw = fs.readFileSync(path.join(sessionRoot, 'state.json'), 'utf8')
    const parsed = JSON.parse(raw) as { workDir?: unknown }
    if (typeof parsed?.workDir === 'string' && parsed.workDir.trim()) {
      return parsed.workDir.trim()
    }
  } catch {
    // Missing or malformed state.json
  }
  return null
}

export function kimiSubagentLogs(mainLogPath: string): string[] {
  const info = kimiSessionInfo(mainLogPath)
  if (!info || !info.isMain || info.legacy) return []
  const agentsDir = path.join(info.sessionRoot, 'agents')
  try {
    const entries = fs.readdirSync(agentsDir, { withFileTypes: true })
    const logs: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'main') continue
      const candidate = path.join(agentsDir, entry.name, 'wire.jsonl')
      if (fs.existsSync(candidate)) {
        logs.push(candidate)
      }
    }
    logs.sort()
    return logs
  } catch {
    return []
  }
}
