import { logger } from './logger'
import { config } from './config'
import type { AgentSessionRecord, SessionDatabase } from './db'
import type { PollSnapshot, SessionReader, SnapshotOptions } from './sessionReads'
import { claudeParentLogPath, getLogSearchDirs, normalizeProjectPath } from './logDiscovery'
import { agentFamily } from './agentDetection'
import { DEFAULT_SCROLLBACK_LINES, extractLastEntryTimestamp, isSameOrChildPath, isToolNotificationText } from './logMatcher'
import { deriveDisplayName } from './agentSessions'
import { registerCodexSubagent, setCodexSubagentIndex } from './subagentLogs'
import { generateUniqueSessionName } from './nameGenerator'
import type { SessionRegistry } from './SessionRegistry'
import { LogMatchWorkerClient } from './logMatchWorkerClient'
import { LogWatcher } from './logWatcher'
import type { AgentType, Session } from '../shared/types'
import type { LogEntrySnapshot } from './logPollData'
import {
  getEntriesNeedingMatch,
  type SessionSnapshot,
} from './logMatchGate'
import type {
  MatchWorkerRequest,
  MatchWorkerResponse,
  OrphanCandidate,
  LastMessageCandidate,
} from './logMatchWorkerTypes'
import { getDevinLogOutDir } from './devinSync'
import { matchDevinLocksToWindows } from './devinLockMatch'
import {
  DevinSyncWorkerClient,
  type DevinSyncResponse,
} from './devinSyncWorkerClient'

const MIN_INTERVAL_MS = 2000
const DEFAULT_INTERVAL_MS = 5000
const DEFAULT_MAX_LOGS = 25
// Poll cycles only need history sessions with recent activity: entry routing in
// processMatchResponse resolves via getSessionByLogPath, and duplicate-insert
// protection comes from knownSessions (loaded in full via getKnownSessionKeys).
// Unbounded history loads dragged the entire table — including every stored
// last_user_message — through the main thread on each cycle.
const HISTORY_SNAPSHOT_MAX_AGE_HOURS = 72
// The worker only inspects lastUserMessage to decide whether to re-extract it
// from the log (presence + isToolNotificationText, both prefix-safe), so a
// short prefix is enough — full texts made each postMessage clone ~100+ MB.
const SNAPSHOT_MESSAGE_MAX_LENGTH = 2048
const STARTUP_LAST_MESSAGE_BACKFILL_MAX = 100
const STARTUP_RECONCILIATION_DELAY_MS = 5000
const MIN_LOG_TOKENS_FOR_INSERT = 1
const REMATCH_COOLDOWN_MS = 60 * 1000 // 1 minute between re-match attempts
const WAKE_PENDING_REMATCH_TTL_MS = 10 * 60 * 1000
// Codex subagent linkage rarely changes for existing files — live entries
// feed the index via enrichment, so a full rg backfill only needs to run
// occasionally to catch files created while the server was down.
const CODEX_INDEX_REFRESH_MS = 5 * 60 * 1000

// Type for session records from the database
interface SessionRecord {
  sessionId: string
  logFilePath: string | null
  projectPath: string | null
  slug: string | null
  agentType: string | null
  displayName: string
  createdAt: string
  lastActivityAt: string
  lastUserMessage: string | null
  currentWindow: string | null
  isHibernating: boolean
  lastResumeError: string | null
  wakeStartedAt: string | null
  lastKnownLogRevision?: string | null
  lastKnownLogSize: number | null
  isCodexExec: boolean
}

function toSnapshotMessage(message: string | null): string | null {
  if (message && message.length > SNAPSHOT_MESSAGE_MAX_LENGTH) {
    return message.slice(0, SNAPSHOT_MESSAGE_MAX_LENGTH)
  }
  return message
}

// Fields that applyLogEntryToExistingRecord may update
type SessionUpdate = Pick<
  SessionRecord,
  | 'lastActivityAt'
  | 'lastUserMessage'
  | 'lastKnownLogSize'
  | 'lastKnownLogRevision'
  | 'isCodexExec'
  | 'slug'
>

/**
 * Computes the update object for an existing session record based on a log entry.
 * Shared logic between the "existing by logPath" and "existing by sessionId" branches.
 * Uses stat revisions to refresh derived metadata after appends and rewrites.
 */
function applyLogEntryToExistingRecord(
  record: SessionRecord,
  entry: LogEntrySnapshot,
  opts: { isLastUserMessageLocked: boolean; logPath: string }
): Partial<SessionUpdate> | null {
  const update: Partial<SessionUpdate> = {}

  // Backfill isCodexExec if the entry detected it but record doesn't have it
  if (entry.isCodexExec && !record.isCodexExec) {
    update.isCodexExec = true
  }
  // Backfill slug/project for older records that were inserted before metadata was available.
  if (!record.slug && entry.slug) {
    update.slug = entry.slug
  }

  // Revision changes trigger parsing, while transcript timestamps establish activity.
  const lastKnownSize = record.lastKnownLogSize ?? 0
  const isFirstObservation = record.lastKnownLogSize === null
  const sizeChanged = entry.size !== lastKnownSize
  const revisionChanged = entry.revision !== undefined && entry.revision !== record.lastKnownLogRevision
  const hasGrown = entry.size > lastKnownSize

  // Enter block on size change OR first observation (to initialize null -> actual size)
  if (sizeChanged || isFirstObservation || revisionChanged) {
    // Log size changed - could be growth or truncation/rotation
    if (hasGrown || revisionChanged) {
      // Log grew - extract timestamp from the last entry
      const logTimestamp = extractLastEntryTimestamp(opts.logPath)
      if (logTimestamp) {
        update.lastActivityAt = logTimestamp
      } else if (sizeChanged || (entry.lastUserMessage !== undefined && entry.lastUserMessage !== record.lastUserMessage)) {
        // Fallback to mtime if we can't parse a timestamp
        update.lastActivityAt = new Date(entry.mtime).toISOString()
      }
    }
    // Always update lastKnownLogSize on any size change (including truncation)
    update.lastKnownLogSize = entry.size
    if (entry.revision !== undefined && !opts.isLastUserMessageLocked) update.lastKnownLogRevision = entry.revision
  }

  if (entry.lastUserMessage !== undefined && (!entry.lastUserMessage || !isToolNotificationText(entry.lastUserMessage))) {
    // Skip if Enter-key capture recently set a value (prevents stale log overwrites)
    if (!opts.isLastUserMessageLocked) {
      const shouldReplace =
        !record.lastUserMessage ||
        isToolNotificationText(record.lastUserMessage) ||
        ((sizeChanged || revisionChanged) && entry.lastUserMessage !== record.lastUserMessage)
      if (shouldReplace) {
        update.lastUserMessage = entry.lastUserMessage
      }
    }
  }

  return Object.keys(update).length > 0 ? update : null
}

function hasRecoverableWakePending(record: {
  wakeStartedAt: string | null
}): boolean {
  if (!record.wakeStartedAt) return false
  const startedAt = Date.parse(record.wakeStartedAt)
  if (!Number.isFinite(startedAt)) return false
  return Date.now() - startedAt <= WAKE_PENDING_REMATCH_TTL_MS
}

function canAttemptDormantRematch(record: {
  isHibernating: boolean
  wakeStartedAt: string | null
}): boolean {
  return !record.isHibernating || hasRecoverableWakePending(record)
}

interface PollStats {
  logsScanned: number
  newSessions: number
  matches: number
  orphans: number
  errors: number
  durationMs: number
  completed: boolean
}

interface MatchWorkerClient {
  poll(
    request: Omit<MatchWorkerRequest, 'id'>,
    options?: { timeoutMs?: number }
  ): Promise<MatchWorkerResponse>
  dispose(): void
}

interface DevinSyncClient {
  sync(outDir: string): Promise<DevinSyncResponse>
  dispose(): void
}

export class LogPoller {
  private interval: ReturnType<typeof setInterval> | null = null
  private startupReconciliationTimer: ReturnType<typeof setTimeout> | null = null
  private devinSyncInterval: ReturnType<typeof setInterval> | null = null
  private logWatcher: LogWatcher | null = null
  private reader?: SessionReader
  private stopped = false
  private db: SessionDatabase
  private registry: SessionRegistry
  private onSessionOrphaned?: (sessionId: string, supersededBy?: string) => void
  private onSessionUpdated?: (record: AgentSessionRecord) => void
  private onSessionActivated?: (sessionId: string, window: string) => void
  private onOrphanSessionsDiscovered?: (stats: { newOrphans: number }) => void
  private isLastUserMessageLocked?: (tmuxWindow: string) => boolean
  private maxLogsPerPoll: number
  private matchProfile: boolean
  private rgThreads?: number
  private startupReconciliationDelayMs: number
  private matchWorker: MatchWorkerClient | null
  private devinSyncClient: DevinSyncClient | null
  private devinSyncInFlight = false
  private pollInFlight = false
  private pendingChangedPaths = new Set<string>()
  matchingError: string | null = null
  private initialReconciliation: Promise<void> = Promise.resolve()
  private orphanRematchPending = true
  private orphanRematchInProgress = false
  private orphanRematchPromise: Promise<void> | null = null
  private warnedWorkerDisabled = false
  private startupLastMessageBackfillPending = true
  private lastCodexIndexAt = 0
  // Cache of empty logs: logPath -> size when checked (re-check if size changes)
  private emptyLogCache: Map<string, number> = new Map()
  // Cache of re-match attempts: sessionId -> timestamp of last attempt
  private allowsMatch: (window: string, sessionId: string) => boolean
  private rematchAttemptCache: Map<string, number> = new Map()

  constructor(
    db: SessionDatabase,
    registry: SessionRegistry,
    {
      allowsMatch,
      onSessionOrphaned,
      onSessionActivated,
      onSessionUpdated,
      onOrphanSessionsDiscovered,
      isLastUserMessageLocked,
      maxLogsPerPoll,
      matchProfile,
      rgThreads,
      matchWorker,
      matchWorkerClient,
      devinSyncClient,
      startupReconciliationDelayMs,
      reader,
    }: {
      allowsMatch?: (window: string, sessionId: string) => boolean
      onSessionOrphaned?: (sessionId: string, supersededBy?: string) => void
      onSessionUpdated?: (record: AgentSessionRecord) => void
      onSessionActivated?: (sessionId: string, window: string) => void
      onOrphanSessionsDiscovered?: (stats: { newOrphans: number }) => void
      isLastUserMessageLocked?: (tmuxWindow: string) => boolean
      maxLogsPerPoll?: number
      matchProfile?: boolean
      rgThreads?: number
      matchWorker?: boolean
      matchWorkerClient?: MatchWorkerClient
      devinSyncClient?: DevinSyncClient | null
      startupReconciliationDelayMs?: number
      reader?: SessionReader
    } = {}
  ) {
    this.allowsMatch = allowsMatch ?? (() => true)
    this.reader = reader
    this.db = db
    this.registry = registry
    this.onSessionOrphaned = onSessionOrphaned
    this.onSessionActivated = onSessionActivated
    this.onSessionUpdated = onSessionUpdated
    this.onOrphanSessionsDiscovered = onOrphanSessionsDiscovered
    this.isLastUserMessageLocked = isLastUserMessageLocked
    const limit = maxLogsPerPoll ?? DEFAULT_MAX_LOGS
    this.maxLogsPerPoll = Math.max(1, limit)
    this.matchProfile = matchProfile ?? false
    this.rgThreads = rgThreads
    this.startupReconciliationDelayMs = Math.max(
      0,
      startupReconciliationDelayMs ?? STARTUP_RECONCILIATION_DELAY_MS
    )
    this.matchWorker =
      matchWorkerClient ??
      (matchWorker ? (new LogMatchWorkerClient() as MatchWorkerClient) : null)
    // undefined → lazily spawn the real worker on first sync; null → disabled
    // (tests); an injected client is used as-is.
    this.devinSyncClient =
      devinSyncClient === undefined
        ? new DevinSyncWorkerClient()
        : devinSyncClient
  }

  private async readSnapshot(options: SnapshotOptions): Promise<PollSnapshot> {
    if (this.stopped) throw new Error('Log poller stopped')
    const snapshot = this.reader
      ? await this.reader.snapshot(options)
      : {
          lists: this.db.getSessionLists(options.maxAgeHours === undefined ? undefined : { maxAgeHours: options.maxAgeHours }),
          knownSessions: options.paths === undefined
            ? this.db.getKnownSessionKeys()
            : options.paths.flatMap((logPath) => {
                const record = this.db.getSessionByLogPath(logPath)
                return record ? [record] : []
              }),
        }
    if (this.stopped) throw new Error('Log poller stopped')
    return snapshot
  }

  start(intervalMs = DEFAULT_INTERVAL_MS, mode: 'poll' | 'watch' = 'poll'): void {
    if (this.interval || this.logWatcher) return
    if (intervalMs <= 0) {
      return
    }

    // Mirror devin's sessions.db into JSONL logs on the same cadence so the
    // regular pipeline picks up changes in both poll and watch modes. The
    // first sync waits for the first interval tick — an inline sync at start()
    // puts the worker spawn + cold sessions.db read on the server startup
    // critical path (and, in tests, leaves spawned workers for teardown).
    const syncInterval = Math.max(MIN_INTERVAL_MS, intervalMs)
    this.devinSyncInterval = setInterval(() => this.runDevinSync(), syncInterval)

    if (mode === 'watch') {
      this.startWatchMode(intervalMs)
      return
    }
    this.startPollMode(intervalMs)
  }

  private startPollMode(intervalMs: number): void {
    const safeInterval = Math.max(MIN_INTERVAL_MS, intervalMs)
    this.interval = setInterval(() => {
      void this.runComprehensiveReconciliation()
    }, safeInterval)
    // Start orphan rematch after the first successful comprehensive poll.
    this.initialReconciliation = this.runComprehensiveReconciliation()
  }

  private startWatchMode(fallbackIntervalMs: number): void {
    const watchDirs = getLogSearchDirs()
    this.logWatcher = new LogWatcher({
      dirs: watchDirs,
      debounceMs: 2000,
      maxWaitMs: 5000,
      onBatch: (paths) => void this.pollChanged(paths),
    })
    this.logWatcher.start()

    // On Linux, fs.watch({ recursive: true }) has known bugs (Bun #15939:
    // doesn't detect files in newly-created subdirectories), so use a shorter
    // fallback interval to avoid regressing from the default 5s poll mode.
    const minFallback = process.platform === 'linux' ? 15_000 : 60_000
    this.interval = setInterval(() => {
      void this.runComprehensiveReconciliation()
    }, Math.max(fallbackIntervalMs, minFallback))

    // Refresh only persisted live-session logs on startup. The watcher handles
    // new activity from this point forward, while a delayed and then periodic
    // comprehensive reconciliation finds logs created while we were offline.
    // This keeps a large historical log tree off the startup critical path.
    const startupPaths = this.db
      .getActiveSessions()
      .map((session) => session.logFilePath)
      .filter((logPath): logPath is string => Boolean(logPath))

    const startupRefresh = startupPaths.length > 0
      ? this.pollChanged(startupPaths)
      : Promise.resolve()

    void startupRefresh.then(() => {
      if (!this.logWatcher) return
      this.startupReconciliationTimer = setTimeout(() => {
        this.startupReconciliationTimer = null
        void this.runComprehensiveReconciliation()
      }, this.startupReconciliationDelayMs)
    })
  }

  private async runComprehensiveReconciliation(): Promise<void> {
    try {
      const stats = await this.pollOnce()
      if (!stats.completed || stats.errors > 0 || this.stopped) return
      if (this.orphanRematchPending && !this.orphanRematchInProgress) {
        this.orphanRematchPromise = this.runOrphanRematchInBackground()
      }
    } catch (error) {
      if (this.stopped) return
      this.matchingError = String(error)
      logger.warn('log_snapshot_error', { message: String(error) })
    }
  }

  /** Await poll-mode startup before joining its background orphan rematch. */
  async waitForOrphanRematch(): Promise<void> {
    await this.initialReconciliation
    if (this.orphanRematchPromise) {
      await this.orphanRematchPromise
    }
  }

  private async runOrphanRematchInBackground(): Promise<void> {
    if (this.orphanRematchInProgress || !this.orphanRematchPending) {
      return
    }
    if (!this.matchWorker) {
      this.orphanRematchPending = false
      logger.info('orphan_rematch_skip', { reason: 'match_worker_disabled' })
      return
    }
    this.orphanRematchPending = false
    this.orphanRematchInProgress = true

    // Use the existing match worker for orphan rematch; skip if disabled.
    const orphanWorker = this.matchWorker

    try {
      const windows = this.registry.getAll()
      const activeSessions = this.db.getActiveSessions()
      const initiallyClaimedWindows = new Set(
        activeSessions
          .map((session) => session.currentWindow)
          .filter(Boolean) as string[]
      )
      const unclaimedWindows = windows.filter(
        (window) => !initiallyClaimedWindows.has(window.tmuxWindow)
      )

      // The common restart path already has a persisted owner for every live
      // window. Avoid loading all history rows or touching any log files when
      // there is nothing the rematcher can claim.
      if (unclaimedWindows.length === 0) {
        logger.info('orphan_rematch_skip', {
          reason: 'no_unclaimed_windows',
          windowCount: windows.length,
        })
        return
      }

      const rematchStartedAt = Date.now()
      const selectionStartedAt = Date.now()
      const { lists } = await this.readSnapshot({ paths: [] })
      const dormantSessions = [...lists.hibernating, ...lists.history]
      const logDirs = getLogSearchDirs()
      const excludedProjects = config.excludeProjects ?? []

      // Build eligible dormant candidates. Project and agent metadata are not
      // hard filters here: the content matcher treats them as soft preferences,
      // which preserves recovery after a repo move, symlink change, or relaunch
      // from a different worktree path.
      const orphanCandidates: OrphanCandidate[] = []
      const orphanRecords: typeof dormantSessions = []
      for (const record of dormantSessions) {
        if (!canAttemptDormantRematch(record)) continue
        const logFilePath = record.logFilePath
        if (!logFilePath) continue
        // Skip sessions from excluded project directories
        // Use "<empty>" as a special marker to exclude sessions with no project path
        if (excludedProjects.length > 0) {
          const projectPath = record.projectPath ?? ''
          const shouldExclude = excludedProjects.some((excluded) => {
            if (excluded === '<empty>') return projectPath === ''
            return projectPath.startsWith(excluded)
          })
          if (shouldExclude) continue
        }
        orphanRecords.push(record)
        orphanCandidates.push({
          sessionId: record.sessionId,
          logFilePath,
          projectPath: record.projectPath ?? null,
          agentType: record.agentType ?? null,
          currentWindow: record.currentWindow ?? null,
        })
      }

      if (orphanCandidates.length === 0) {
        logger.info('orphan_rematch_skip', {
          reason: 'no_orphans',
          unclaimedWindowCount: unclaimedWindows.length,
          selectionMs: Date.now() - selectionStartedAt,
        })
        return
      }

      const selectionMs = Date.now() - selectionStartedAt
      logger.info('orphan_rematch_start', {
        orphanCount: orphanCandidates.length,
        unclaimedWindowCount: unclaimedWindows.length,
        selectionMs,
      })

      // Run orphan rematch on dedicated worker - doesn't block regular polling
      const sessions: SessionSnapshot[] = [
        ...activeSessions,
        ...orphanRecords,
      ].map((session) => ({
        sessionId: session.sessionId,
        logFilePath: session.logFilePath,
        currentWindow: session.currentWindow,
        lastActivityAt: session.lastActivityAt,
        lastUserMessage: toSnapshotMessage(session.lastUserMessage),
        lastKnownLogSize: null, // Force re-check for orphan matching
      }))

      // Use longer timeout for orphan rematch since it processes many files
      const response = await orphanWorker.poll(
        {
          windows,
          logDirs,
          maxLogsPerPoll: 1, // We only care about orphan matching, not batch scanning
          sessions,
          knownSessions: [],
          scrollbackLines: DEFAULT_SCROLLBACK_LINES,
          minTokensForMatch: MIN_LOG_TOKENS_FOR_INSERT,
          forceOrphanRematch: true,
          orphanCandidates,
          lastMessageCandidates: [],
          skipMatchingPatterns: config.skipMatchingPatterns,
          search: {
            rgThreads: this.rgThreads,
          },
        },
        { timeoutMs: 120000 } // 2 minutes for orphan rematch
      )

      // Process orphan matches
      const windowsByTmux = new Map(
        windows.map((window) => [window.tmuxWindow, window])
      )
      // Track claimed windows and matched orphan sessionIds for name fallback
      const claimedWindows = new Set(initiallyClaimedWindows)
      const matchedOrphanSessionIds = new Set<string>()
      let orphanMatches = 0

      for (const match of response.orphanMatches ?? []) {
        const window = windowsByTmux.get(match.tmuxWindow)
        if (!window) continue

        const existing = this.db.getSessionByLogPath(match.logPath)
        if (existing && !existing.currentWindow && canAttemptDormantRematch(existing)
          && this.allowsMatch(window.tmuxWindow, existing.sessionId)) {
          // Check if window is already claimed by another session
          if (claimedWindows.has(match.tmuxWindow)) {
            logger.info('orphan_rematch_skipped_window_claimed', {
              sessionId: existing.sessionId,
              window: match.tmuxWindow,
              claimedBySessionId: this.db.getSessionByWindow(match.tmuxWindow)?.sessionId,
            })
            continue
          }
          const claimed = this.db.claimCurrentWindow(
            existing.sessionId,
            match.tmuxWindow,
            {
              displayName: window.name,
              lastResumeError: null,
              wakeStartedAt: null,
              ...(window.command && !existing.launchCommand ? { launchCommand: window.command } : {}),
            }
          )
          if (!claimed) continue
          claimedWindows.add(match.tmuxWindow)
          matchedOrphanSessionIds.add(existing.sessionId)
          this.onSessionActivated?.(existing.sessionId, match.tmuxWindow)
          logger.info('orphan_rematch_success', {
            sessionId: existing.sessionId,
            window: match.tmuxWindow,
            displayName: window.name,
          })
          orphanMatches++
        }
      }

      // Name-based fallback for orphans that didn't get content-matched
      const unmatchedOrphans = orphanCandidates.filter(
        (o) => !matchedOrphanSessionIds.has(o.sessionId)
      )

      if (unmatchedOrphans.length > 0) {
        // Build map of unclaimed window name -> window (only if name is unique)
        // Only consider managed windows to avoid cross-session misassociation.
        const unclaimedByName = new Map<string, Session>()
        const ambiguousNames = new Set<string>()
        for (const window of windows) {
          if (window.source !== 'managed') continue
          if (claimedWindows.has(window.tmuxWindow)) continue
          if (ambiguousNames.has(window.name)) continue
          if (unclaimedByName.has(window.name)) {
            // Multiple windows with same name - mark as ambiguous, don't use for fallback
            unclaimedByName.delete(window.name)
            ambiguousNames.add(window.name)
            continue
          }
          unclaimedByName.set(window.name, window)
        }

        // Match unmatched orphans by display name
        for (const orphan of unmatchedOrphans) {
          const existing = this.db.getSessionByLogPath(orphan.logFilePath)
          if (!existing || existing.currentWindow || !canAttemptDormantRematch(existing)) continue

          const window = unclaimedByName.get(existing.displayName)
          if (window && this.allowsMatch(window.tmuxWindow, existing.sessionId)) {
            const claimed = this.db.claimCurrentWindow(
              existing.sessionId,
              window.tmuxWindow,
              {
                displayName: window.name,
                lastResumeError: null,
                wakeStartedAt: null,
                ...(window.command && !existing.launchCommand ? { launchCommand: window.command } : {}),
              }
            )
            if (!claimed) continue
            claimedWindows.add(window.tmuxWindow)
            unclaimedByName.delete(existing.displayName)
            this.onSessionActivated?.(existing.sessionId, window.tmuxWindow)
            logger.info('orphan_rematch_name_fallback', {
              sessionId: existing.sessionId,
              displayName: existing.displayName,
              window: window.tmuxWindow,
            })
            orphanMatches++
          }
        }
      }

      // Devin-specific fallback: match remaining devin orphans via session
      // lock PIDs (deterministic even when the prompt has scrolled away).
      const devinOrphans = unmatchedOrphans.filter(
        (o) =>
          o.agentType === 'devin' && !matchedOrphanSessionIds.has(o.sessionId)
      )
      if (devinOrphans.length > 0) {
        const lockMatches = await matchDevinLocksToWindows(windows)
        for (const orphan of devinOrphans) {
          const window = lockMatches.get(orphan.sessionId)
          if (!window || claimedWindows.has(window.tmuxWindow)) continue
          const existing = this.db.getSessionByLogPath(orphan.logFilePath)
          if (!existing || existing.currentWindow || !canAttemptDormantRematch(existing)) continue
          this.db.updateSession(existing.sessionId, {
            currentWindow: window.tmuxWindow,
            displayName: window.name,
          })
          claimedWindows.add(window.tmuxWindow)
          this.onSessionActivated?.(existing.sessionId, window.tmuxWindow)
          logger.info('orphan_rematch_devin_lock', {
            sessionId: existing.sessionId,
            window: window.tmuxWindow,
          })
          orphanMatches++
        }
      }

      logger.info('orphan_rematch_complete', {
        orphanCount: orphanCandidates.length,
        matches: orphanMatches,
        unclaimedWindowCount: unclaimedWindows.length,
        selectionMs,
        durationMs: Date.now() - rematchStartedAt,
        orphanScanMs: response.orphanScanMs ?? 0,
        orphanMatchMs: response.orphanMatchMs ?? 0,
      })
    } catch (error) {
      logger.warn('orphan_rematch_error', {
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.orphanRematchInProgress = false
    }
  }

  /**
   * Stop the log poller and dispose all resources.
   * LogPoller is single-use: after stop(), the match worker is permanently
   * disposed and the instance cannot be restarted. Create a new instance
   * if polling needs to resume.
   */
  stop(): void {
    this.stopped = true
    if (this.interval) {
      clearInterval(this.interval)
    }
    this.interval = null
    if (this.startupReconciliationTimer) {
      clearTimeout(this.startupReconciliationTimer)
    }
    this.startupReconciliationTimer = null
    if (this.devinSyncInterval) {
      clearInterval(this.devinSyncInterval)
      this.devinSyncInterval = null
    }
    this.logWatcher?.stop()
    this.logWatcher = null
    this.matchWorker?.dispose()
    this.matchWorker = null
    this.devinSyncClient?.dispose()
    this.devinSyncClient = null
  }

  private notifyOrphanSessionsDiscovered(newOrphans: number): void {
    if (newOrphans <= 0) return
    try {
      this.onOrphanSessionsDiscovered?.({ newOrphans })
    } catch (error) {
      logger.warn('log_poll_discovered_callback_error', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private runDevinSync(): void {
    if (!this.devinSyncClient) {
      return
    }
    if (this.devinSyncInFlight) {
      logger.debug('devin_sync_skipped', { reason: 'in_flight' })
      return
    }
    this.devinSyncInFlight = true
    const client = this.devinSyncClient
    void client
      .sync(getDevinLogOutDir())
      .then(({ result, durationMs }) => {
        if (result === null) {
          // No devin CLI db on this machine — keep the per-cycle line out of
          // info logs, it's pure noise there.
          logger.debug('devin_sync', { durationMs, synced: false })
          return
        }
        // Incremental sync makes most cycles no-ops; logging those at info
        // would add a line every interval to both log sinks.
        const changed = result.rewritten + result.appended + result.removed > 0
        const log = changed ? logger.info : logger.debug
        log('devin_sync', {
          durationMs,
          synced: true,
          sessions: result.sessions,
          rewritten: result.rewritten,
          appended: result.appended,
          removed: result.removed,
        })
      })
      .catch((error) => {
        logger.warn('devin_sync_error', {
          message: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        this.devinSyncInFlight = false
      })
  }

  async pollChanged(changedPaths: string[]): Promise<void> {
    for (const changedPath of changedPaths) {
      this.pendingChangedPaths.add(changedPath)
    }
    if (this.pollInFlight || this.pendingChangedPaths.size === 0) return

    const pathsToPoll = [...this.pendingChangedPaths].slice(
      0,
      this.maxLogsPerPoll
    )
    for (const pathToPoll of pathsToPoll) {
      this.pendingChangedPaths.delete(pathToPoll)
    }
    this.pollInFlight = true
    let succeeded = false

    try {
      if (!this.matchWorker) return

      const logDirs = getLogSearchDirs()
      const { lists, knownSessions } = await this.readSnapshot({
        maxAgeHours: HISTORY_SNAPSHOT_MAX_AGE_HOURS,
        paths: pathsToPoll,
      })
      const windows = this.registry.getAll()
      const sessionRecords = [...lists.active, ...lists.hibernating, ...lists.history]
      const sessions: SessionSnapshot[] = sessionRecords.map((session) => ({
        sessionId: session.sessionId,
        logFilePath: session.logFilePath,
        currentWindow: session.currentWindow,
        lastActivityAt: session.lastActivityAt,
        lastUserMessage: toSnapshotMessage(session.lastUserMessage),
        lastKnownLogSize: session.lastKnownLogSize,
        lastKnownLogRevision: session.lastKnownLogRevision,
      }))
      const response = await this.matchWorker.poll({
        windows,
        logDirs,
        maxLogsPerPoll: this.maxLogsPerPoll,
        sessions,
        knownSessions,
        scrollbackLines: DEFAULT_SCROLLBACK_LINES,
        minTokensForMatch: MIN_LOG_TOKENS_FOR_INSERT,
        forceOrphanRematch: false,
        orphanCandidates: [],
        lastMessageCandidates: [],
        skipMatchingPatterns: config.skipMatchingPatterns,
        preFilteredPaths: pathsToPoll,
        search: {
          rgThreads: this.rgThreads,
        },
      })

      const devinLockMatches = await this.resolveDevinLockMatches(response, windows)
      const stats = this.processMatchResponse(
        response,
        windows,
        sessionRecords,
        devinLockMatches
      )
      this.notifyOrphanSessionsDiscovered(stats.orphans)
      succeeded = true
    } catch (error) {
      this.matchingError = String(error)
      for (const file of pathsToPoll) this.pendingChangedPaths.add(file)
      logger.warn('log_poll_changed_error', {
        message: error instanceof Error ? error.message : String(error),
        pathCount: pathsToPoll.length,
      })
    } finally {
      this.pollInFlight = false
      if (succeeded) this.drainPendingChangedPaths()
    }
  }

  private drainPendingChangedPaths(): void {
    if (this.pendingChangedPaths.size === 0) return
    queueMicrotask(() => void this.pollChanged([]))
  }

  // Devin sessions also match windows deterministically via session lock
  // PIDs (session_locks/<id>.lock contains the devin process PID). Resolved
  // before processMatchResponse so its ps/tmux calls run off the event loop
  // and processing itself stays synchronous.
  private async resolveDevinLockMatches(
    response: MatchWorkerResponse,
    windows: Session[]
  ): Promise<Map<string, Session>> {
    const hasDevinEntries =
      (response.entries ?? []).some((entry) => entry.agentType === 'devin') ||
      (response.orphanEntries ?? []).some((entry) => entry.agentType === 'devin')
    return hasDevinEntries ? matchDevinLocksToWindows(windows) : new Map()
  }

  private processMatchResponse(
    response: MatchWorkerResponse,
    windows: Session[],
    sessionRecords: SessionRecord[],
    devinLockMatches: Map<string, Session>
  ): PollStats {
    this.matchingError=response.matchingError || null
    let logsScanned = 0
    let newSessions = 0
    let matches = 0
    let orphans = 0
    let errors = 0
    if (response.codexSubagents) {
      setCodexSubagentIndex(response.codexSubagents)
      this.lastCodexIndexAt = Date.now()
      logger.info('codex_subagent_index', {
        links: response.codexSubagents.length,
        codexIndexMs: response.codexIndexMs ?? 0,
      })
    }
    let entries = response.entries ?? []
    const orphanEntries = response.orphanEntries ?? []
    const sessions: SessionSnapshot[] = sessionRecords
      .filter(
        (session): session is SessionRecord & { logFilePath: string } =>
          Boolean(session.logFilePath)
      )
      .map((session) => ({
        sessionId: session.sessionId,
        logFilePath: session.logFilePath,
        currentWindow: session.currentWindow,
        lastActivityAt: session.lastActivityAt,
        lastUserMessage: session.lastUserMessage,
        lastKnownLogSize: session.lastKnownLogSize,
        lastKnownLogRevision: session.lastKnownLogRevision,
      }))

    const exactWindowMatches = new Map<string, Session>()
    const windowsByTmux = new Map(
      windows.map((window) => [window.tmuxWindow, window])
    )
    for (const match of response.matches ?? []) {
      const window = windowsByTmux.get(match.tmuxWindow)
      if (!window) continue
      exactWindowMatches.set(match.logPath, window)
    }

    // Build list of unclaimed, managed no-message windows for deferral checks.
    // Only unclaimed managed windows can trigger deferral — external windows and
    // windows already matched to a session are excluded to prevent unrelated blank
    // windows from suppressing legitimate session insertions.
    const deferralCandidates: Array<{ projectPath: string; agentType: AgentType | null }> = []
    for (const nmw of response.noMessageWindows ?? []) {
      if (!nmw.projectPath) continue
      if (nmw.source !== 'managed') continue
      if (this.db.getSessionByWindow(nmw.tmuxWindow)) continue
      const normalized = normalizeProjectPath(nmw.projectPath)
      if (normalized) deferralCandidates.push({ projectPath: normalized, agentType: nmw.agentType })
    }

    const matchForEntry = (entry: LogEntrySnapshot): Session | null => {
      const candidate = (entry.agentType === 'devin' && entry.sessionId
        ? devinLockMatches.get(entry.sessionId) : undefined) ?? exactWindowMatches.get(entry.logPath)
      return candidate && entry.sessionId && this.allowsMatch(candidate.tmuxWindow, entry.sessionId) ? candidate : null
    }

    const entriesToMatch = getEntriesNeedingMatch(response.entries ?? [], sessions, {
      minTokens: MIN_LOG_TOKENS_FOR_INSERT,
      skipMatchingPatterns: config.skipMatchingPatterns,
    })
    const matchEligibleLogPaths = new Set(
      entriesToMatch.map((entry) => entry.logPath)
    )
    for (const entry of orphanEntries) {
      matchEligibleLogPaths.add(entry.logPath)
    }

    if (orphanEntries.length > 0) {
      entries = [...entries, ...orphanEntries]
    }

    for (const entry of entries) {
      logsScanned += 1
      try {
        const existing = this.db.getSessionByLogPath(entry.logPath)
        if (existing) {
          // Use file size to detect actual log growth (mtime is unreliable due to backups/syncs)
          const hasGrown = entry.size > (existing.lastKnownLogSize ?? 0)
          const isLocked = Boolean(
            existing.currentWindow &&
            this.isLastUserMessageLocked?.(existing.currentWindow)
          )
          const update = applyLogEntryToExistingRecord(existing, entry, {
            isLastUserMessageLocked: isLocked,
            logPath: entry.logPath,
          })
          if (update) {
            this.db.updateSession(existing.sessionId, update)
            if (update.lastUserMessage !== undefined || update.lastActivityAt !== undefined) {
              this.onSessionUpdated?.({ ...existing, ...update })
            }
          }
          const shouldAttemptRematch =
            canAttemptDormantRematch(existing) &&
            !existing.currentWindow &&
            (hasGrown || matchEligibleLogPaths.has(entry.logPath))
          if (shouldAttemptRematch) {
            const lastAttempt =
              this.rematchAttemptCache.get(existing.sessionId) ?? 0
            if (Date.now() - lastAttempt > REMATCH_COOLDOWN_MS) {
              this.rematchAttemptCache.set(existing.sessionId, Date.now())
              const exactMatch = matchForEntry(entry)
              if (exactMatch) {
                const claimed = this.db.claimCurrentWindow(
                  existing.sessionId,
                  exactMatch.tmuxWindow,
                  {
                    displayName: exactMatch.name,
                    lastResumeError: null,
                    wakeStartedAt: null,
                    ...(exactMatch.command && !existing.launchCommand ? { launchCommand: exactMatch.command } : {}),
                  }
                )
                if (claimed) {
                  logger.info('session_rematched', {
                    sessionId: existing.sessionId,
                    window: exactMatch.tmuxWindow,
                    displayName: exactMatch.name,
                  })
                  this.onSessionActivated?.(
                    existing.sessionId,
                    exactMatch.tmuxWindow
                  )
                }
              }
            }
          }
          continue
        }

        // Skip logs we've already checked and found empty (unless size changed)
        const cachedSize = this.emptyLogCache.get(entry.logPath)
        if (cachedSize !== undefined && cachedSize >= entry.size) {
          continue
        }

        const agentType = entry.agentType
        if (!agentType) {
          continue
        }

        // Skip Codex subagent logs (e.g., review agents spawned by CLI),
        // but feed their parent link into the subagent index first.
        if (agentType === 'codex' && entry.isCodexSubagent) {
          if (entry.sessionId) {
            registerCodexSubagent(
              entry.sessionId,
              entry.codexParentId ?? null,
              entry.logPath
            )
          }
          continue
        }

        // Skip pi/omp subagent logs (task agents get a session_init entry)
        if ((agentType === 'pi' || agentType === 'omp') && entry.isPiSubagent) {
          continue
        }

        const sessionId = entry.sessionId
        if (!sessionId) {
          // No session ID yet - cache and retry on next poll when log has more content
          this.emptyLogCache.set(entry.logPath, entry.size)
          continue
        }
        const projectPath = entry.projectPath ?? ''
        const createdAt = new Date(entry.birthtime || entry.mtime).toISOString()
        // Extract timestamp from log entry for accurate activity time (mtime is unreliable due to backups/syncs)
        const logTimestamp = extractLastEntryTimestamp(entry.logPath)
        const lastActivityAt = logTimestamp || new Date(entry.mtime).toISOString()

        const existingById = this.db.getSessionById(sessionId)
        if (existingById) {
          // Use file size to detect actual log growth
          const hasGrown = entry.size > (existingById.lastKnownLogSize ?? 0)
          const isLocked = Boolean(
            existingById.currentWindow &&
            this.isLastUserMessageLocked?.(existingById.currentWindow)
          )
          const canonicalPath = existingById.logFilePath && claudeParentLogPath(existingById.logFilePath)
          const repairedPath = canonicalPath === entry.logPath ? canonicalPath : null
          const updateById = applyLogEntryToExistingRecord(existingById, entry, {
            isLastUserMessageLocked: isLocked,
            logPath: entry.logPath,
          })
          if (updateById || repairedPath) {
            const update = { ...updateById, ...(repairedPath ? { logFilePath: repairedPath } : {}) }
            this.db.updateSession(sessionId, update)
            if (repairedPath || update.lastUserMessage !== undefined || update.lastActivityAt !== undefined) {
              this.onSessionUpdated?.({ ...existingById, ...update })
            }
          }

          // Re-attempt matching for orphaned sessions (no currentWindow)
          const shouldAttemptRematch =
            canAttemptDormantRematch(existingById) &&
            !existingById.currentWindow &&
            (hasGrown || matchEligibleLogPaths.has(entry.logPath))
          if (shouldAttemptRematch) {
            const lastAttempt = this.rematchAttemptCache.get(sessionId) ?? 0
            if (Date.now() - lastAttempt > REMATCH_COOLDOWN_MS) {
              this.rematchAttemptCache.set(sessionId, Date.now())
              const exactMatch = matchForEntry(entry)
              if (exactMatch) {
                const claimed = this.db.claimCurrentWindow(
                  sessionId,
                  exactMatch.tmuxWindow,
                  {
                    displayName: exactMatch.name,
                    lastResumeError: null,
                    wakeStartedAt: null,
                    ...(exactMatch.command && !existingById.launchCommand ? { launchCommand: exactMatch.command } : {}),
                  }
                )
                if (claimed) {
                  logger.info('session_rematched', {
                    sessionId,
                    window: exactMatch.tmuxWindow,
                    displayName: exactMatch.name,
                  })
                  this.onSessionActivated?.(sessionId, exactMatch.tmuxWindow)
                }
              }
            }
          }
          continue
        }

        const exactMatch = matchForEntry(entry)
        logger.info('log_match_attempt', {
          logPath: entry.logPath,
          windowCount: windows.length,
          matched: Boolean(exactMatch),
          method: 'exact-rg',
          matchedWindow: exactMatch?.tmuxWindow ?? null,
          matchedName: exactMatch?.name ?? null,
        })

        const logTokenCount = entry.logTokenCount
        if (logTokenCount < MIN_LOG_TOKENS_FOR_INSERT) {
          // Cache this empty log so we don't re-check it every poll
          this.emptyLogCache.set(entry.logPath, entry.size)
          logger.info('log_match_skipped', {
            logPath: entry.logPath,
            reason: 'too_few_tokens',
            minTokens: MIN_LOG_TOKENS_FOR_INSERT,
            logTokens: logTokenCount,
          })
          continue
        }

        // Slug-based supersede: if this session shares a slug with an active session
        // in the same project, it's a plan→execute transition. Supersede the old session.
        const slug = entry.slug ?? null
        let predecessor: AgentSessionRecord | null = null
        let supersededWindow: string | null = null
        let inheritHibernationMarker = false
        let inheritDisplayName: string | null = null
        if (slug) {
          const slugMatch = this.db.getActiveSessionBySlugAndProject(
            slug,
            projectPath
          )
          if (slugMatch && slugMatch.sessionId !== sessionId
            && (!slugMatch.currentWindow || this.allowsMatch(slugMatch.currentWindow, sessionId))) {
            supersededWindow = slugMatch.currentWindow
            inheritHibernationMarker = slugMatch.isHibernating
            inheritDisplayName = slugMatch.displayName
            predecessor = slugMatch
          }
        }

        const matchedWindow = exactMatch
        let currentWindow: string | null = supersededWindow ?? matchedWindow?.tmuxWindow ?? null
        if (currentWindow) {
          const existingForWindow = this.db.getSessionByWindow(currentWindow)
          if (existingForWindow && existingForWindow.sessionId !== sessionId && existingForWindow.sessionId !== predecessor?.sessionId) {
            // Window already claimed by another session - don't steal it
            // The new session will be created as orphaned and can match later
            // if/when the existing session releases the window
            logger.info('log_match_skipped_window_claimed', {
              logPath: entry.logPath,
              sessionId,
              matchedWindow: currentWindow,
              claimedBySessionId: existingForWindow.sessionId,
            })
            currentWindow = null
          } else {
            matches += 1
          }
        }

        // Defer orphan insertion when the correct window may still be booting.
        // Only defers when an unclaimed window with overlapping project path (and
        // compatible agent type) has no extractable messages yet.
        if (!currentWindow && projectPath && deferralCandidates.length > 0) {
          const normalizedProject = normalizeProjectPath(projectPath)
          if (normalizedProject) {
            const hasBoot = deferralCandidates.some(
              (c) =>
                isSameOrChildPath(normalizedProject, c.projectPath) &&
                (!c.agentType || !agentType || agentFamily(c.agentType) === agentFamily(agentType))
            )
            if (hasBoot) {
              logger.info('log_match_deferred', {
                logPath: entry.logPath,
                sessionId,
                projectPath,
                reason: 'no_message_window_booting',
              })
              continue
            }
          }
        }

        let displayName = inheritDisplayName ?? deriveDisplayName(
          projectPath,
          sessionId,
          matchedWindow?.name
        )

        // Ensure display name is unique across all sessions (skip check for inherited names)
        if (!inheritDisplayName && this.db.displayNameExists(displayName)) {
          displayName = generateUniqueSessionName((name) =>
            this.db.displayNameExists(name)
          )
        }

        const successor = {
          sessionId,
          logFilePath: entry.logPath,
          projectPath,
          slug,
          agentType,
          displayName,
          createdAt,
          lastActivityAt,
          lastUserMessage: currentWindow ? null : (entry.lastUserMessage ?? null),
          currentWindow,
          isHibernating: inheritHibernationMarker,
          lastResumeError: null,
          lastKnownLogSize: entry.size,
          lastKnownLogRevision: entry.revision,
          isCodexExec: entry.isCodexExec,
          launchCommand: matchedWindow?.command ?? null,
        }
        if (predecessor) {
          this.db.supersedeSession(predecessor, successor)
          this.onSessionOrphaned?.(predecessor.sessionId, sessionId)
          logger.info("session_superseded_by_slug", {
            oldSessionId: predecessor.sessionId, newSessionId: sessionId, slug,
            window: currentWindow, hibernationMarkerTransferred: inheritHibernationMarker,
          })
        } else {
          this.db.insertSession(successor)
        }
        newSessions += 1
        if (currentWindow) {
          this.onSessionActivated?.(sessionId, currentWindow)
        } else {
          orphans += 1
        }
      } catch (error) {
        errors += 1
        logger.warn('log_poll_error', {
          logPath: entry.logPath,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      logsScanned,
      newSessions,
      matches,
      orphans,
      errors,
      durationMs: 0,
      completed: true,
    }
  }

  async pollOnce(): Promise<PollStats> {
    if (this.pollInFlight) {
      return {
        logsScanned: 0,
        newSessions: 0,
        matches: 0,
        orphans: 0,
        errors: 0,
        durationMs: 0,
        completed: false,
      }
    }
    this.pollInFlight = true
    const start = Date.now()
    let workerErrors = 0
    let snapshotMs = 0
    let workerMs = 0
    let processMs = 0

    try {
      const logDirs = getLogSearchDirs()
      const { lists, knownSessions } = await this.readSnapshot({
        maxAgeHours: HISTORY_SNAPSHOT_MAX_AGE_HOURS,
      })
      const windows = this.registry.getAll()
      const sessionRecords = [...lists.active, ...lists.hibernating, ...lists.history]
      let shouldBackfillLastMessage = false
      if (this.startupLastMessageBackfillPending) {
        shouldBackfillLastMessage = sessionRecords.some(
          (session) =>
            !session.lastUserMessage ||
            isToolNotificationText(session.lastUserMessage)
        )
        if (!shouldBackfillLastMessage) {
          this.startupLastMessageBackfillPending = false
        }
      }
      const sessions: SessionSnapshot[] = sessionRecords.map((session) => ({
        sessionId: session.sessionId,
        logFilePath: session.logFilePath,
        currentWindow: session.currentWindow,
        lastActivityAt: session.lastActivityAt,
        lastUserMessage: toSnapshotMessage(session.lastUserMessage),
        lastKnownLogSize: session.lastKnownLogSize,
        lastKnownLogRevision: session.lastKnownLogRevision,
      }))

      const lastMessageCandidates: LastMessageCandidate[] = []
      if (this.startupLastMessageBackfillPending) {
        for (const record of sessionRecords) {
          if (!record.currentWindow) continue
          if (
            record.lastUserMessage &&
            !isToolNotificationText(record.lastUserMessage)
          ) {
            continue
          }
          const logFilePath = record.logFilePath
          if (!logFilePath) continue
          lastMessageCandidates.push({
            sessionId: record.sessionId,
            logFilePath,
            projectPath: record.projectPath ?? null,
            agentType: record.agentType ?? null,
          })
        }
      }
      snapshotMs = Date.now() - start

      let response: MatchWorkerResponse | null = null
      const workerStartedAt = Date.now()
      if (!this.matchWorker) {
        if (!this.warnedWorkerDisabled) {
          this.warnedWorkerDisabled = true
          logger.warn('log_match_worker_disabled', {
            message: 'Log polling requires match worker; skipping cycle',
          })
        }
        workerErrors += 1
      } else {
        try {
          response = await this.matchWorker.poll({
            windows,
            logDirs,
            maxLogsPerPoll: shouldBackfillLastMessage
              ? Math.max(this.maxLogsPerPoll, STARTUP_LAST_MESSAGE_BACKFILL_MAX)
              : this.maxLogsPerPoll,
            sessions,
            knownSessions,
            scrollbackLines: DEFAULT_SCROLLBACK_LINES,
            minTokensForMatch: MIN_LOG_TOKENS_FOR_INSERT,
            forceOrphanRematch: false,
            orphanCandidates: [],
            lastMessageCandidates,
            skipMatchingPatterns: config.skipMatchingPatterns,
            buildCodexSubagentIndex:
              Date.now() - this.lastCodexIndexAt > CODEX_INDEX_REFRESH_MS,
            search: {
              rgThreads: this.rgThreads,
              profile: this.matchProfile,
            },
          })

          if (this.startupLastMessageBackfillPending && shouldBackfillLastMessage) {
            this.startupLastMessageBackfillPending = false
          }
        } catch (error) {
          workerErrors += 1
          this.matchingError = String(error)
          logger.warn('log_match_worker_error', {
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      workerMs = Date.now() - workerStartedAt

      if (response?.profile) {
        logger.info('log_match_profile', {
          windowCount: windows.length,
          logCount: (response.entries ?? []).length,
          scanMs: response.scanMs ?? 0,
          sortMs: response.sortMs ?? 0,
          matchMs: response.matchMs ?? 0,
          matchWindowCount: response.matchWindowCount ?? 0,
          matchLogCount: response.matchLogCount ?? 0,
          matchSkipped: response.matchSkipped ?? false,
          ...response.profile,
        })
      }

      const processStartedAt = Date.now()
      const devinLockMatches = response
        ? await this.resolveDevinLockMatches(response, windows)
        : new Map<string, Session>()
      const processed = response
        ? this.processMatchResponse(response, windows, sessionRecords, devinLockMatches)
        : {
            logsScanned: 0,
            newSessions: 0,
            matches: 0,
            orphans: 0,
            errors: 0,
            durationMs: 0,
            completed: false,
          }
      processMs = Date.now() - processStartedAt

      const durationMs = Date.now() - start
      const stats: PollStats = {
        logsScanned: processed.logsScanned,
        newSessions: processed.newSessions,
        matches: processed.matches,
        orphans: processed.orphans,
        errors: processed.errors + workerErrors,
        durationMs,
        completed: response !== null,
      }

      logger.info('log_poll', {
        ...stats,
        snapshotMs,
        workerMs,
        processMs,
        workerScanMs: response?.scanMs ?? null,
        workerSortMs: response?.sortMs ?? null,
        workerMatchMs: response?.matchMs ?? null,
      })
      this.notifyOrphanSessionsDiscovered(stats.orphans)
      return stats
    } finally {
      this.pollInFlight = false
      this.drainPendingChangedPaths()
    }
  }
}
