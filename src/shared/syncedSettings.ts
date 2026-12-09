/**
 * Client settings that are persisted server-side and synced across all
 * connected browsers/devices. These describe the shared world (sessions,
 * server host, other clients) rather than the local device, so a value set
 * in one browser should apply everywhere.
 *
 * Synced keys are stored in the app_settings table under the
 * `synced_settings.` prefix and pushed to clients in a `synced-settings`
 * WebSocket message on connect and after every write.
 */
import type { AgentType } from './types'

export interface SyncedCommandPreset {
  id: string
  label: string
  command: string
  isBuiltIn: boolean
  agentType?: AgentType
}

export const ANTIGRAVITY_PRESET: SyncedCommandPreset = {
  id: 'antigravity',
  label: 'Antigravity',
  command: `agy --settings '{"altScreenMode":"always"}'`,
  isBuiltIn: true,
  agentType: 'antigravity',
}

export function migrateLegacyAntigravityPreset(preset: SyncedCommandPreset): SyncedCommandPreset {
  if (
    preset.id === ANTIGRAVITY_PRESET.id &&
    preset.label === ANTIGRAVITY_PRESET.label &&
    preset.agentType === ANTIGRAVITY_PRESET.agentType &&
    preset.isBuiltIn &&
    preset.command === 'agy'
  ) {
    return { ...preset, command: ANTIGRAVITY_PRESET.command }
  }
  return preset
}

/** Longest session order key: a tmux target (`session:@id`) or an agent
 * conversation id. Validation caps only against garbage, not real keys. */
const MANUAL_ORDER_MAX_ID = 512
const MANUAL_GROUP_MAX_ID = 128

/**
 * Accepts only the current tagged shape. Legacy plain string arrays are
 * rejected here; the sync-boundary validator below admits them so old
 * stored values still load, and `migrateManualSessionOrder` converts them.
 */
export function isValidManualSessionOrder(value: unknown): value is ManualSessionOrderEntry[] {
  if (!Array.isArray(value) || value.length > MANUAL_ORDER_MAX_ENTRIES) return false
  return value.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false
    const e = entry as Record<string, unknown>
    if (e.type === 'session') {
      return typeof e.id === 'string' && e.id.length >= 1 && e.id.length <= MANUAL_ORDER_MAX_ID
    }
    if (e.type === 'group') {
      return (
        typeof e.id === 'string' && e.id.length >= 1 && e.id.length <= MANUAL_GROUP_MAX_ID &&
        typeof e.label === 'string' && e.label.trim().length >= 1 && e.label.length <= MANUAL_GROUP_MAX_LABEL &&
        typeof e.collapsed === 'boolean'
      )
    }
    return false
  })
}

/**
 * Migration for `manualSessionOrder`: the pre-groups shape was a plain
 * string array of order keys. Legacy arrays become session entries in the
 * same order (no groups exist yet); already-migrated arrays pass through
 * unchanged; anything else (mixed, oversized, garbage) is dropped, matching
 * how the sync boundary discarded invalid values before. Old clients that
 * still write plain strings clobber group structure — inherent to a
 * client-only shape change; the next edit from this client re-pushes it.
 */
export function migrateManualSessionOrder(value: unknown): ManualSessionOrderEntry[] {
  if (
    Array.isArray(value) &&
    value.length <= MANUAL_ORDER_MAX_ENTRIES &&
    value.every((id) => typeof id === 'string' && id.length >= 1 && id.length <= MANUAL_ORDER_MAX_ID)
  ) {
    return value.map((id) => ({ type: 'session', id }))
  }
  if (isValidManualSessionOrder(value)) return value
  return []
}

/**
 * One entry of the manual session order: either a session's order key or a
 * named collapsible group. Entries appear in the array in list order; a
 * session entry belongs to the group entry most recently preceding it (or to
 * the ungrouped region when no group precedes it). Applies only in manual
 * sort mode.
 */
export type ManualSessionOrderEntry =
  | { type: 'session'; id: string }
  | { type: 'group'; id: string; label: string; collapsed: boolean }

export const MANUAL_ORDER_MAX_ENTRIES = 1000
export const MANUAL_GROUP_MAX_LABEL = 64

export interface SyncedSettings {
  theme?: 'dark' | 'light' | 'system'
  commandPresets?: SyncedCommandPreset[]
  defaultPresetId?: string
  defaultProjectDir?: string
  lastProjectPath?: string | null
  recentPaths?: string[]
  sessionSortMode?: 'status' | 'created' | 'manual'
  sessionSortDirection?: 'asc' | 'desc'
  manualSessionOrder?: ManualSessionOrderEntry[]
  sidebarAnchor?: 'top' | 'bottom'
  projectFilters?: string[]
  hostFilters?: string[]
  showProjectName?: boolean
  showLastUserMessage?: boolean
  showSessionIdPrefix?: boolean
  soundOnPermission?: boolean
  soundOnIdle?: boolean
}

export const SYNCED_SETTINGS_KEYS = [
  'theme',
  'commandPresets',
  'defaultPresetId',
  'defaultProjectDir',
  'lastProjectPath',
  'recentPaths',
  'sessionSortMode',
  'sessionSortDirection',
  'manualSessionOrder',
  'sidebarAnchor',
  'projectFilters',
  'hostFilters',
  'showProjectName',
  'showLastUserMessage',
  'showSessionIdPrefix',
  'soundOnPermission',
  'soundOnIdle',
] as const

export type SyncedSettingsKey = (typeof SYNCED_SETTINGS_KEYS)[number]

const AGENT_TYPES: readonly string[] = [
  'claude',
  'claude-rp',
  'codex',
  'pi',
  'devin',
  'antigravity',
  'grok',
  'omp',
  // Client-side icon id only (custom-preset Kimi glyph); no detection adapter
  // infers it, so it is not part of the AgentType union in types.ts.
  'kimi',
]

function isBoolean(value: unknown): boolean {
  return typeof value === 'boolean'
}

function isStringArray(value: unknown, maxLen: number): boolean {
  return (
    Array.isArray(value) &&
    value.length <= maxLen &&
    value.every((item) => typeof item === 'string')
  )
}

function isValidSyncedPreset(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Record<string, unknown>
  return (
    typeof p.id === 'string' && p.id.length >= 1 && p.id.length <= 128 &&
    typeof p.label === 'string' && p.label.trim().length >= 1 && p.label.length <= 64 &&
    typeof p.command === 'string' && p.command.trim().length >= 1 && p.command.length <= 1024 &&
    typeof p.isBuiltIn === 'boolean' &&
    (p.agentType === undefined || AGENT_TYPES.includes(p.agentType as string))
  )
}

const VALIDATORS: Record<SyncedSettingsKey, (value: unknown) => boolean> = {
  theme: (v) => v === 'dark' || v === 'light' || v === 'system',
  commandPresets: (v) =>
    Array.isArray(v) && v.length <= 50 && v.every(isValidSyncedPreset),
  defaultPresetId: (v) => typeof v === 'string' && v.length <= 128,
  defaultProjectDir: (v) => typeof v === 'string' && v.length <= 4096,
  lastProjectPath: (v) =>
    v === null || (typeof v === 'string' && v.length <= 4096),
  recentPaths: (v) => isStringArray(v, 50),
  sessionSortMode: (v) => v === 'status' || v === 'created' || v === 'manual',
  sessionSortDirection: (v) => v === 'asc' || v === 'desc',
  // Backwards-tolerant: admits the legacy plain-string shape still stored on
  // servers (and pushed by older clients) alongside the tagged entry shape.
  manualSessionOrder: (v) => isStringArray(v, MANUAL_ORDER_MAX_ENTRIES) || isValidManualSessionOrder(v),
  sidebarAnchor: (v) => v === 'top' || v === 'bottom',
  projectFilters: (v) => isStringArray(v, 500),
  hostFilters: (v) => isStringArray(v, 500),
  showProjectName: isBoolean,
  showLastUserMessage: isBoolean,
  showSessionIdPrefix: isBoolean,
  soundOnPermission: isBoolean,
  soundOnIdle: isBoolean,
}

export function isSyncedSettingsKey(key: string): key is SyncedSettingsKey {
  return (SYNCED_SETTINGS_KEYS as readonly string[]).includes(key)
}

export function isValidSyncedSetting(
  key: SyncedSettingsKey,
  value: unknown
): boolean {
  return VALIDATORS[key](value)
}
