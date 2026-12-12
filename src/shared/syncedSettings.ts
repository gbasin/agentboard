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
export const MANUAL_ORDER_MAX_ID = 512
export const MANUAL_GROUP_MAX_ID = 128
export const MANUAL_ORDER_MAX_GROUPS = 50

export const MANUAL_ORDER_MAX_ENTRIES = 1000
export const MANUAL_GROUP_MAX_LABEL = 64

/** A named collapsible group with an explicit member list. A session key
 * lives in at most one group's `members`. */
export interface ManualSessionGroup {
  id: string
  label: string
  collapsed: boolean
  members: string[]
}

/**
 * manualSessionOrder v2: position and membership are decoupled. `order` is
 * the display sequence — session keys and group ids, interleaved arbitrarily
 * — while each group names its members explicitly, so a group's members
 * travel with it no matter where the group sits. Member rows render nested
 * under their header, so member keys do not appear in `order`; every other
 * live session key either has an `order` slot (ungrouped row) or no entry at
 * all (renders at the end, like the flat list's new sessions). Applies only
 * in manual sort mode.
 */
export interface ManualSessionOrder {
  version: 2
  order: string[]
  groups: ManualSessionGroup[]
}

export function emptyManualSessionOrder(): ManualSessionOrder {
  return { version: 2, order: [], groups: [] }
}

function isValidOrderKey(id: unknown): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= MANUAL_ORDER_MAX_ID
}

function isValidManualSessionGroup(value: unknown): value is ManualSessionGroup {
  if (typeof value !== 'object' || value === null) return false
  const g = value as Record<string, unknown>
  return (
    typeof g.id === 'string' && g.id.length >= 1 && g.id.length <= MANUAL_GROUP_MAX_ID &&
    typeof g.label === 'string' && g.label.trim().length >= 1 && g.label.length <= MANUAL_GROUP_MAX_LABEL &&
    typeof g.collapsed === 'boolean' &&
    Array.isArray(g.members) &&
    g.members.length <= MANUAL_ORDER_MAX_ENTRIES &&
    g.members.every(isValidOrderKey)
  )
}

/** The v2 shape, structurally valid. Membership invariants (a key in at most
 * one group, member keys absent from order) are repaired by
 * `migrateManualSessionOrder`, not enforced here. */
export function isValidManualSessionOrderV2(value: unknown): value is ManualSessionOrder {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  if (v.version !== 2) return false
  if (
    !Array.isArray(v.order) ||
    v.order.length > MANUAL_ORDER_MAX_ENTRIES ||
    !v.order.every(isValidOrderKey)
  ) return false
  return (
    Array.isArray(v.groups) &&
    v.groups.length <= MANUAL_ORDER_MAX_GROUPS &&
    v.groups.every(isValidManualSessionGroup)
  )
}

/** Legacy pre-v2 shape: one tagged entry per list position — a session key or
 * a group header whose followers are its members. */
export type ManualSessionOrderEntry =
  | { type: 'session'; id: string }
  | { type: 'group'; id: string; label: string; collapsed: boolean }

/**
 * Accepts every historical shape: the v2 object, the tagged positional
 * entries array, and the legacy plain string array. The sync-boundary
 * validator admits them all so old stored values (and values pushed by old
 * clients) still load; `migrateManualSessionOrder` converts them.
 */
export function isValidManualSessionOrder(value: unknown): boolean {
  if (isValidManualSessionOrderV2(value)) return true
  if (!Array.isArray(value) || value.length > MANUAL_ORDER_MAX_ENTRIES) return false
  return value.every((entry) => {
    if (typeof entry === 'string') {
      return isValidOrderKey(entry)
    }
    if (typeof entry !== 'object' || entry === null) return false
    const e = entry as Record<string, unknown>
    if (e.type === 'session') {
      return isValidOrderKey(e.id)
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
 * Migration for `manualSessionOrder` to v2, from every historical shape:
 *
 * - plain `string[]` (pre-groups): all keys become ungrouped `order` entries
 *   in the same sequence, no groups;
 * - tagged entries array (v1, positional membership): each group entry starts
 *   a group whose members are the session entries following it up to the next
 *   group entry; the display order is preserved by putting each group's id at
 *   its entry position and keeping only non-member session keys in `order`;
 * - v2 object: passes through, with the membership invariants repaired
 *   (duplicate claims dropped — first group wins — member keys removed from
 *   `order`, duplicate order keys deduped, missing group ids appended);
 * - anything else: empty v2 value, matching how the sync boundary discarded
 *   invalid values before.
 *
 * Old clients that still write plain strings clobber group structure —
 * inherent to a client-only shape change; the next edit from this client
 * re-pushes it.
 */
export function migrateManualSessionOrder(value: unknown): ManualSessionOrder {
  // Legacy plain string array (or an empty array, shape-ambiguous). One
  // invalid key must not discard the whole order: filter it out instead of
  // falling through to the empty fallback below.
  if (
    Array.isArray(value) &&
    value.length <= MANUAL_ORDER_MAX_ENTRIES &&
    value.every((id) => typeof id === 'string')
  ) {
    return { version: 2, order: value.filter((id) => isValidOrderKey(id)), groups: [] }
  }

  if (isValidManualSessionOrderV2(value)) {
    const claimed = new Set<string>()
    let groupsChanged = false
    const groups = value.groups.map((group) => {
      const members = group.members.filter((member) => {
        if (claimed.has(member)) return false
        claimed.add(member)
        return true
      })
      if (members.length === group.members.length) return group
      groupsChanged = true
      return { ...group, members }
    })
    const inOrder = new Set<string>()
    const order: string[] = []
    for (const key of value.order) {
      // Member keys never sit in order (they render nested under their
      // header). Stale session keys stay — the runtime prune pass owns
      // liveness. Duplicate keys keep their first occurrence.
      if (inOrder.has(key) || claimed.has(key)) continue
      inOrder.add(key)
      order.push(key)
    }
    for (const group of groups) {
      if (!inOrder.has(group.id)) {
        inOrder.add(group.id)
        order.push(group.id)
      }
    }
    const unchanged =
      !groupsChanged &&
      order.length === value.order.length &&
      order.every((key, index) => key === value.order[index])
    return unchanged ? value : { version: 2, order, groups }
  }

  // Tagged positional entries (v1): derive each group's members from its
  // contiguous block; session entries outside any block keep their order slot.
  if (Array.isArray(value) && value.length <= MANUAL_ORDER_MAX_ENTRIES && value.every(isManualSessionOrderEntry)) {
    const order: string[] = []
    const groups: ManualSessionGroup[] = []
    let current: ManualSessionGroup | null = null
    for (const entry of value) {
      if (entry.type === 'group') {
        current = { id: entry.id, label: entry.label, collapsed: entry.collapsed, members: [] }
        groups.push(current)
        order.push(entry.id)
        continue
      }
      if (current) current.members.push(entry.id)
      else order.push(entry.id)
    }
    return { version: 2, order, groups }
  }

  return emptyManualSessionOrder()
}

function isManualSessionOrderEntry(entry: unknown): entry is ManualSessionOrderEntry {
  if (typeof entry !== 'object' || entry === null) return false
  const e = entry as Record<string, unknown>
  if (e.type === 'session') return isValidOrderKey(e.id)
  if (e.type === 'group') {
    return (
      typeof e.id === 'string' && e.id.length >= 1 && e.id.length <= MANUAL_GROUP_MAX_ID &&
      typeof e.label === 'string' && e.label.trim().length >= 1 && e.label.length <= MANUAL_GROUP_MAX_LABEL &&
      typeof e.collapsed === 'boolean'
    )
  }
  return false
}

export interface SyncedSettings {
  theme?: 'dark' | 'light' | 'system'
  commandPresets?: SyncedCommandPreset[]
  defaultPresetId?: string
  defaultProjectDir?: string
  lastProjectPath?: string | null
  recentPaths?: string[]
  sessionSortMode?: 'status' | 'created' | 'manual'
  sessionSortDirection?: 'asc' | 'desc'
  manualSessionOrder?: ManualSessionOrder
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
  // Backwards-tolerant: admits every historical shape still stored on
  // servers (or pushed by older clients) — plain strings, tagged positional
  // entries, and the current v2 object.
  manualSessionOrder: isValidManualSessionOrder,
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
