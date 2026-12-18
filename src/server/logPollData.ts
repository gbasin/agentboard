import { isAntigravityAuxiliaryFile } from './antigravityLogs'
import { isKimiAuxiliaryFile } from './kimiLogs'
import { performance } from 'node:perf_hooks'
import type { AgentType } from '../shared/types'
import {
  claudeParentLogPath,
  extractProjectPath,
  extractSessionId,
  extractCodexSubagentLink,
  extractSlug,
  getLogTimes,
  getLogSearchDirs,
  inferAgentTypeFromPath,
  isCodexExec,
  isPiSubagent,
  scanAllLogDirs,
} from './logDiscovery'
import { getLogTokenCount } from './logMatcher'
import { LogReconciliation } from './logReconciliation'

// Module state lives in the persistent matching worker, not in poll requests.
const reconciliation = new LogReconciliation()

export interface LogEntrySnapshot {
  logPath: string
  mtime: number
  birthtime: number
  size: number
  sessionId: string | null
  projectPath: string | null
  slug: string | null
  agentType: AgentType | null
  isCodexSubagent: boolean
  isCodexExec: boolean
  isPiSubagent: boolean
  /** Codex subagent's parent thread id, when detectable. */
  codexParentId?: string | null
  logTokenCount: number
  revision?: string
  /** Persisted identity carried even when history is outside the full snapshot. */
  previousRevision?: string | null
  previousSize?: number | null
  lastUserMessage?: string | null
}

export interface LogEntryBatch {
  entries: LogEntrySnapshot[]
  scanMs: number
  sortMs: number
}

/** Known session info to skip expensive file reads for already-tracked logs */
export interface KnownSession {
  logFilePath: string
  sessionId: string
  projectPath: string | null
  slug: string | null
  agentType: AgentType | null
  isCodexExec: boolean
  lastKnownLogSize?: number | null
  lastKnownLogRevision?: string | null
}

export interface CollectLogEntryBatchOptions {
  /** Known sessions to skip enrichment for (avoids re-reading file contents) */
  knownSessions?: KnownSession[]
}

// Shared per-file enrichment used by full scans and pre-filtered path batches.
export function enrichLogEntry(
  logPath: string,
  mtime: number,
  birthtime: number,
  size: number,
  knownByPath: Map<string, KnownSession>
): LogEntrySnapshot {
  const known = knownByPath.get(logPath)
  if (known) {
    // Use cached metadata from DB, skip file content reads
    // logTokenCount = -1 indicates enrichment was skipped (already validated)
    // For codex sessions, backfill isCodexExec if not yet set (cheap header check)
    const codexExec = known.agentType === 'codex' && !known.isCodexExec
      ? isCodexExec(logPath)
      : known.isCodexExec
    // For Claude sessions, backfill slug when older DB rows have null slug.
    const slug = known.slug ?? (known.agentType === 'claude' ? extractSlug(logPath) : null)
    // Backfill project path if missing in known metadata.
    const projectPath = known.projectPath ?? extractProjectPath(logPath)
    return {
      logPath,
      mtime,
      birthtime,
      size,
      sessionId: known.sessionId,
      projectPath,
      slug,
      agentType: known.agentType,
      isCodexSubagent: false,
      isCodexExec: codexExec,
      isPiSubagent: false,
      logTokenCount: -1,
      previousRevision: known.lastKnownLogRevision,
      previousSize: known.lastKnownLogSize,
    } satisfies LogEntrySnapshot
  }

  // Unknown log - do full enrichment (read file contents)
  const agentType = inferAgentTypeFromPath(logPath)
  const sessionId = extractSessionId(logPath)
  const projectPath = extractProjectPath(logPath)
  const slug = agentType === 'claude' ? extractSlug(logPath) : null
  const codexLink =
    agentType === 'codex' ? extractCodexSubagentLink(logPath) : null
  const codexSubagent = codexLink !== null
  const codexExec = agentType === 'codex' ? isCodexExec(logPath) : false
  const piSubagent =
    agentType === 'pi' || agentType === 'omp' ? isPiSubagent(logPath) : false
  const shouldCountTokens =
    Boolean(sessionId) && !codexSubagent && !piSubagent && Boolean(agentType)
  const logTokenCount = shouldCountTokens ? getLogTokenCount(logPath) : 0

  return {
    logPath,
    mtime,
    birthtime,
    size,
    sessionId,
    projectPath,
    slug,
    agentType: agentType ?? null,
    isCodexSubagent: codexSubagent,
    isCodexExec: codexExec,
    isPiSubagent: piSubagent,
    codexParentId: codexLink?.parentId ?? null,
    logTokenCount,
  } satisfies LogEntrySnapshot
}

export function collectLogEntryBatch(
  maxLogs: number,
  options: CollectLogEntryBatchOptions = {}
): LogEntryBatch {
  const { knownSessions = [] } = options
  const knownByPath = new Map(
    knownSessions.map((s) => [s.logFilePath, s])
  )

  const scanStart = performance.now()
  const logPaths = scanAllLogDirs()
  const scanMs = performance.now() - scanStart

  const timeEntries = logPaths
    .map((logPath) => {
      const times = getLogTimes(logPath)
      if (!times) return null
      return {
        logPath,
        mtime: times.mtime.getTime(),
        birthtime: times.birthtime.getTime(),
        size: times.size,
      }
    })
    .filter(Boolean) as Array<{
    logPath: string
    mtime: number
    birthtime: number
    size: number
  }>

  const sortStart = performance.now()
  timeEntries.sort((a, b) => b.mtime - a.mtime)
  const limited = reconciliation.select(
    timeEntries,
    Math.max(1, Math.floor(maxLogs)),
    JSON.stringify(getLogSearchDirs())
  ).sort((a, b) => b.mtime - a.mtime)
  const sortMs = performance.now() - sortStart

  const entries = limited.map((entry) =>
    enrichLogEntry(
      entry.logPath,
      entry.mtime,
      entry.birthtime,
      entry.size,
      knownByPath
    )
  )

  return { entries, scanMs, sortMs }
}

export function collectLogEntriesForPaths(
  logPaths: string[],
  knownSessions: KnownSession[] = []
): LogEntrySnapshot[] {
  const knownByPath = new Map(
    knownSessions.map((session) => [session.logFilePath, session])
  )
  const entries: LogEntrySnapshot[] = []

  for (const logPath of new Set(logPaths)) {
    if (isAntigravityAuxiliaryFile(logPath) || isKimiAuxiliaryFile(logPath) || claudeParentLogPath(logPath)) continue
    const times = getLogTimes(logPath)
    if (!times) continue
    entries.push(
      enrichLogEntry(
        logPath,
        times.mtime.getTime(),
        times.birthtime.getTime(),
        times.size,
        knownByPath
      )
    )
  }

  return entries
}
