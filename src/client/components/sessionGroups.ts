/**
 * Pure logic for collapsible named session groups in the sidebar's manual
 * sort mode. The persisted order is a flat tagged array (see
 * `ManualSessionOrderEntry` in shared/syncedSettings): session entries belong
 * to the group entry most recently preceding them, or to the ungrouped
 * region (the entries before the first group entry). The sidebar renders in
 * entries-array order, so a group section can sit anywhere — above the
 * ungrouped sessions, below them, or between sessions of another group.
 * SessionList renders status/created sorts exactly as before; this
 * module applies only in manual mode, and only once at least one group
 * exists (a group-free manual order keeps the original flat list path).
 */
import type { ManualSessionOrderEntry } from '@shared/syncedSettings'
import { MANUAL_GROUP_MAX_LABEL } from '@shared/syncedSettings'

export type ManualSessionEntry = ManualSessionOrderEntry

export interface ManualSessionGroupEntry {
  type: 'group'
  id: string
  label: string
  collapsed: boolean
}

export const MAX_GROUPS = 50

export function isGroupEntry(entry: ManualSessionEntry): entry is ManualSessionGroupEntry {
  return entry.type === 'group'
}

/** Stable id for a new group; mirrors generatePresetId's collision retry. */
export function generateGroupId(existing: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const id = `group-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    if (!existing.has(id)) return id
  }
  return `group-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// --- Drop-target ids -------------------------------------------------------
// Group headers and empty regions are droppables in the same DndContext as
// session rows; prefixed ids keep them unambiguous against session ids.

const GROUP_HEADER_DROP_PREFIX = 'manual-group-header:'
const GROUP_EMPTY_DROP_PREFIX = 'manual-group-empty:'
export const UNGROUPED_EMPTY_DROP_ID = 'manual-ungrouped-empty'

export function groupHeaderDropId(groupId: string): string {
  return `${GROUP_HEADER_DROP_PREFIX}${groupId}`
}

/** Inverse of groupHeaderDropId: the group id inside a header drop id, or
 * null for anything else (session ids, other drop-target kinds). */
export function groupHeaderGroupId(id: string): string | null {
  return id.startsWith(GROUP_HEADER_DROP_PREFIX)
    ? id.slice(GROUP_HEADER_DROP_PREFIX.length)
    : null
}

export function groupEmptyDropId(groupId: string): string {
  return `${GROUP_EMPTY_DROP_PREFIX}${groupId}`
}

/** Inverse of groupEmptyDropId: the group id inside an empty-group slot's
 * drop id, or null for anything else. */
export function groupEmptyGroupId(id: string): string | null {
  return id.startsWith(GROUP_EMPTY_DROP_PREFIX)
    ? id.slice(GROUP_EMPTY_DROP_PREFIX.length)
    : null
}

/** True when a dnd-kit `over` id is one of this module's region drop slots
 * (header, empty slot, ungrouped slot) rather than a session row id. */
export function isManualDropTargetId(id: string): boolean {
  return (
    id === UNGROUPED_EMPTY_DROP_ID ||
    id.startsWith(GROUP_HEADER_DROP_PREFIX) ||
    id.startsWith(GROUP_EMPTY_DROP_PREFIX)
  )
}

// --- Regions ---------------------------------------------------------------

export interface ManualGroupRegion {
  id: string
  label: string
  collapsed: boolean
  sessionIds: string[]
}

export interface ManualRegions {
  /** Order keys of sessions outside any group, in entry order. */
  ungroupedIds: string[]
  groups: ManualGroupRegion[]
}

/**
 * Walk the order array once: each session entry joins the group most
 * recently preceding it, or the ungrouped region. Ungrouped entries may sit
 * before, between, or after groups; they all render in the single ungrouped
 * region at the top, in entry order.
 */
export function buildManualRegions(entries: ManualSessionEntry[]): ManualRegions {
  const ungroupedIds: string[] = []
  const groups: ManualGroupRegion[] = []
  let current: ManualGroupRegion | null = null
  for (const entry of entries) {
    if (isGroupEntry(entry)) {
      current = { id: entry.id, label: entry.label, collapsed: entry.collapsed, sessionIds: [] }
      groups.push(current)
      continue
    }
    if (current) current.sessionIds.push(entry.id)
    else ungroupedIds.push(entry.id)
  }
  return { ungroupedIds, groups }
}

/**
 * Flatten regions back to a plain order-key list: ungrouped first, then each
 * group's members in group order. This is the visual order of the grouped
 * sidebar and the order keyboard navigation should follow in manual mode.
 */
export function flatManualSessionOrder(entries: ManualSessionEntry[]): string[] {
  const { ungroupedIds, groups } = buildManualRegions(entries)
  return [...ungroupedIds, ...groups.flatMap((group) => group.sessionIds)]
}

export interface AssignedGroups<T> {
  ungrouped: T[]
  groups: { id: string; label: string; collapsed: boolean; sessions: T[] }[]
}

/**
 * Distribute already-ordered sessions into their regions. Sessions whose
 * order key is in no region (new sessions, or everything filtered the same
 * way) append to the ungrouped region in the given order, mirroring the flat
 * list's "new sessions go to the end".
 */
export function assignSessionsToRegions<T>(
  sessions: readonly T[],
  getOrderKey: (session: T) => string,
  regions: ManualRegions
): AssignedGroups<T> {
  const regionOf = new Map<string, 'ungrouped' | string>()
  for (const id of regions.ungroupedIds) regionOf.set(id, 'ungrouped')
  for (const group of regions.groups) {
    for (const id of group.sessionIds) regionOf.set(id, group.id)
  }

  const ungrouped: T[] = []
  const byGroup = new Map<string, T[]>(
    regions.groups.map((group) => [group.id, [] as T[]])
  )
  for (const session of sessions) {
    const region = regionOf.get(getOrderKey(session))
    if (region === 'ungrouped') ungrouped.push(session)
    else if (region !== undefined) byGroup.get(region)?.push(session)
    else ungrouped.push(session)
  }

  return {
    ungrouped,
    groups: regions.groups
      .map((group) => ({
        id: group.id,
        label: group.label,
        collapsed: group.collapsed,
        sessions: byGroup.get(group.id) ?? [],
      })),
  }
}

// --- Render sequence --------------------------------------------------------

export type ManualSequenceItem<T> =
  | { kind: 'session'; session: T; trailing?: boolean }
  | { kind: 'group-header'; groupId: string; label: string; collapsed: boolean; sessionCount: number }
  | { kind: 'group-slot'; groupId: string }
  | { kind: 'ungrouped-slot' }

/**
 * The sidebar's visible sequence in entries-array order: one item per row or
 * slot the grouped renderer draws. Every session entry renders at its own
 * array position, so a group section sits exactly where its group entry
 * sits — above, below, or between other sessions' rows — and a group's
 * members render from their own entries right after its header. Sessions
 * whose order key is in no entry (brand-new sessions) render at the very end
 * of the sequence, mirroring the flat list's "new sessions go to the end"
 * (and sortSessions, which orders unknown keys last) — entries-based rows
 * keep the familiar ungrouped top. Collapsed groups contribute no member
 * rows (their entries skip); an empty ungrouped span and expanded empty
 * groups contribute their drop slots. Pure data — the renderer maps items to
 * elements and feeds the sortable ids to one SortableContext.
 */
export function buildManualSequence<T>(
  entries: ManualSessionEntry[],
  assigned: AssignedGroups<T>,
  getKey: (session: T) => string
): ManualSequenceItem<T>[] {
  const byKey = new Map<string, T>()
  for (const session of assigned.ungrouped) byKey.set(getKey(session), session)
  for (const group of assigned.groups) {
    for (const session of group.sessions) byKey.set(getKey(session), session)
  }
  const entryKeys = new Set(
    entries.filter((entry) => !isGroupEntry(entry)).map((entry) => entry.id)
  )
  // Visible sessions with no entry in the order array; they render after
  // every entry, at the very end of the sequence.
  const unknown = assigned.ungrouped.filter((session) => !entryKeys.has(getKey(session)))
  // Visible ungrouped-span rows backed by entries — what the ungrouped slot
  // compares against.
  const spanRows = assigned.ungrouped.length - unknown.length

  const items: ManualSequenceItem<T>[] = []
  let firstGroupSeen = false
  // Membership is positional: a session entry belongs to the group entry
  // most recently preceding it, so a collapsed group hides the rows of every
  // session entry up to the next group entry.
  let currentGroupCollapsed = false
  for (const entry of entries) {
    if (!isGroupEntry(entry)) {
      if (currentGroupCollapsed) continue
      const session = byKey.get(entry.id)
      if (session !== undefined) items.push({ kind: 'session', session })
      continue
    }
    if (!firstGroupSeen) {
      firstGroupSeen = true
      if (spanRows === 0) items.push({ kind: 'ungrouped-slot' })
    }
    currentGroupCollapsed = entry.collapsed
    const group = assigned.groups.find((candidate) => candidate.id === entry.id)
    items.push({
      kind: 'group-header',
      groupId: entry.id,
      label: entry.label,
      collapsed: entry.collapsed,
      sessionCount: group?.sessions.length ?? 0,
    })
    // Member rows come from their own session entries as the walk continues;
    // an expanded group with no visible member rows shows its drop slot.
    if (!entry.collapsed && (!group || group.sessions.length === 0)) {
      items.push({ kind: 'group-slot', groupId: entry.id })
    }
  }
  // Group-free entries have no grouped renderer; keep the function total by
  // emitting the unknown sessions at the end. The trailing flag lets the
  // renderer keep them in their own animation chunk, separate from the last
  // group's member rows.
  for (const session of unknown) items.push({ kind: 'session', session, trailing: true })
  return items
}

// --- Drop resolution -------------------------------------------------------

export interface ManualDropDecision {
  /** Group to drop into, or null for the ungrouped region. */
  targetGroupId: string | null
  /** Session row the drop aims at, or null for append-to-region. */
  overSessionId: string | null
}

/**
 * Map a dnd-kit `over` id to a move target. Headers and empty-region slots
 * mean "append to that region"; a session row means "take that row's slot".
 */
export function resolveManualDrop(regions: ManualRegions, overId: string): ManualDropDecision | null {
  if (overId === UNGROUPED_EMPTY_DROP_ID) return { targetGroupId: null, overSessionId: null }
  if (overId.startsWith(GROUP_HEADER_DROP_PREFIX)) {
    return { targetGroupId: overId.slice(GROUP_HEADER_DROP_PREFIX.length), overSessionId: null }
  }
  if (overId.startsWith(GROUP_EMPTY_DROP_PREFIX)) {
    return { targetGroupId: overId.slice(GROUP_EMPTY_DROP_PREFIX.length), overSessionId: null }
  }
  if (regions.ungroupedIds.includes(overId)) return { targetGroupId: null, overSessionId: overId }
  for (const group of regions.groups) {
    if (group.sessionIds.includes(overId)) {
      return { targetGroupId: group.id, overSessionId: overId }
    }
  }
  return null
}

// --- Order operations -------------------------------------------------------
// Every operation returns a fresh entries array (or the same reference when
// nothing changed) so zustand and the synced-settings subscriber can compare
// identities as usual.

function newGroupId(entries: ManualSessionEntry[]): string {
  return generateGroupId(new Set(entries.map((entry) => entry.id)))
}

/** Append a new expanded group at the end of the manual order. */
export function createManualGroup(
  entries: ManualSessionEntry[],
  label: string
): ManualSessionEntry[] {
  if (entries.filter(isGroupEntry).length >= MAX_GROUPS) return entries
  const trimmed = label.trim().slice(0, MANUAL_GROUP_MAX_LABEL)
  return [...entries, { type: 'group', id: newGroupId(entries), label: trimmed, collapsed: false }]
}

export function renameManualGroup(
  entries: ManualSessionEntry[],
  groupId: string,
  label: string
): ManualSessionEntry[] {
  const trimmed = label.trim().slice(0, MANUAL_GROUP_MAX_LABEL)
  if (trimmed.length === 0) return entries
  return entries.map((entry) =>
    isGroupEntry(entry) && entry.id === groupId ? { ...entry, label: trimmed } : entry
  )
}

/**
 * Remove a group; its member session entries stay where they are and join
 * the ungrouped region (in the same relative order they had inside).
 */
export function deleteManualGroup(
  entries: ManualSessionEntry[],
  groupId: string
): ManualSessionEntry[] {
  return entries.filter((entry) => !(isGroupEntry(entry) && entry.id === groupId))
}

export function toggleManualGroupCollapsed(
  entries: ManualSessionEntry[],
  groupId: string
): ManualSessionEntry[] {
  return entries.map((entry) =>
    isGroupEntry(entry) && entry.id === groupId ? { ...entry, collapsed: !entry.collapsed } : entry
  )
}

export interface ManualGroupMoveTarget {
  /** The group whose block the dragged group lands next to. */
  targetGroupId: string
  /** Insert after the target's member block; false inserts before the
   * target's group entry (matching a drag-down vs drag-up drop). */
  placeAfter: boolean
}

function groupIndexOf(list: ManualSessionEntry[], id: string): number {
  for (let index = 0; index < list.length; index++) {
    const entry = list[index]
    if (isGroupEntry(entry) && entry.id === id) return index
  }
  return -1
}

/** End of the block starting at `start`: the next group entry, or the end
 * of the array. Session entries never follow another group's header. */
function blockEndAfter(list: ManualSessionEntry[], start: number): number {
  let end = start + 1
  while (end < list.length && !isGroupEntry(list[end])) end++
  return end
}

function sessionEntryIndexOf(list: ManualSessionEntry[], key: string): number {
  for (let index = 0; index < list.length; index++) {
    const entry = list[index]
    if (!isGroupEntry(entry) && entry.id === key) return index
  }
  return -1
}

/**
 * Reorder groups by relocating a group's whole block: the group entry plus
 * every session entry after it up to the next group entry. Membership is
 * positional, so moving the group entry alone would orphan or misassign its
 * members — the block moves as one unit, and the collapse state, which lives
 * on the group entry object, travels with it (untouched entries keep their
 * object identity). Ungrouped entries before the first group entry are part
 * of no block, so a group moved across them neither absorbs nor orphans
 * them. Returns the same reference when nothing would change: unknown group
 * id, unknown target id, or target === group.
 */
export function moveGroup(
  entries: ManualSessionEntry[],
  groupId: string,
  target: ManualGroupMoveTarget
): ManualSessionEntry[] {
  if (groupId === target.targetGroupId) return entries
  const from = groupIndexOf(entries, groupId)
  if (from === -1) return entries
  if (groupIndexOf(entries, target.targetGroupId) === -1) return entries

  const fromEnd = blockEndAfter(entries, from)
  const block = entries.slice(from, fromEnd)
  const without = [...entries.slice(0, from), ...entries.slice(fromEnd)]
  // The removal shifts the target's position when the dragged block sat
  // before it — locate it again in the shortened array.
  const targetStart = groupIndexOf(without, target.targetGroupId)
  const insertAt = target.placeAfter ? blockEndAfter(without, targetStart) : targetStart
  return [...without.slice(0, insertAt), ...block, ...without.slice(insertAt)]
}

export interface ManualGroupEntryTarget {
  /** Order key of the session entry to anchor the block at, or null to move
   * it to the very top of the list (entries index 0). */
  anchorKey: string | null
  /** Insert below the anchor's entry; false inserts above it. Ignored when
   * anchorKey is null. */
  placeAfter: boolean
}

/**
 * Place a group's whole block (group entry plus its member entries, the same
 * unit moveGroup relocates) at an arbitrary entries position: at the very
 * top, above a session entry, or below it — this is how a header drag puts a
 * group above the ungrouped sessions or between another group's members.
 * Membership stays positional: session entries the block lands in front of
 * join the block's group, and a group moved to the top leaves no ungrouped
 * span before it. An anchor that is one of the dragged group's own members
 * is a no-op (the block already covers it), and an anchor key with no entry
 * (a brand-new session row) anchors at the ends of the list: those rows
 * render after every entry, so above the anchor is the very top and below
 * it the very end. Returns the same reference when nothing would change:
 * unknown group id, or a member-key anchor.
 */
export function moveGroupToEntry(
  entries: ManualSessionEntry[],
  groupId: string,
  target: ManualGroupEntryTarget
): ManualSessionEntry[] {
  const from = groupIndexOf(entries, groupId)
  if (from === -1) return entries

  const fromEnd = blockEndAfter(entries, from)
  const block = entries.slice(from, fromEnd)
  const without = [...entries.slice(0, from), ...entries.slice(fromEnd)]

  let insertAt: number
  if (target.anchorKey === null) {
    insertAt = 0
  } else {
    const anchorIndex = sessionEntryIndexOf(without, target.anchorKey)
    if (anchorIndex !== -1) {
      insertAt = target.placeAfter ? anchorIndex + 1 : anchorIndex
    } else if (block.some((entry) => !isGroupEntry(entry) && entry.id === target.anchorKey)) {
      // The anchor is one of the dragged group's own members.
      return entries
    } else {
      // Anchor key unknown to the order array: its row renders after every
      // entry, so the slot above it is the very top and the slot below it
      // the very end.
      insertAt = target.placeAfter ? without.length : 0
    }
  }
  return [...without.slice(0, insertAt), ...block, ...without.slice(insertAt)]
}

export interface ManualMove {
  /** Order key of the dragged session. */
  activeId: string
  /** Group to drop into, or null for the ungrouped region. */
  targetGroupId: string | null
  /** Row the drop aims at within the target region, or null to append. */
  overSessionId: string | null
  /**
   * When the dragged session is not yet a member of the target region,
   * whether it rendered below the over row (drop indicator below the
   * target). The caller derives this from the rendered region order, which
   * is the only place that knows where a session new to the order array
   * actually shows; omit it to take the slot above the target.
   */
  placeAfter?: boolean
}

/**
 * Move a session to a slot in a target region, preserving every other
 * region's membership and order. Within the target region this is the same
 * array-move the flat list performs (splice out, splice in at the over row's
 * original index), so dragging down lands after the target and dragging up
 * lands on it. Dropping on a header or empty-region slot appends. Sessions
 * unknown to the order array (new sessions) are inserted rather than moved.
 *
 * Membership is positional, so the rebuild emits ungrouped entries before
 * the first group entry (the only region-free span of the array) and each
 * group's members right after its group entry. A session dragged into a
 * group therefore loses its old entry slot, and every other session keeps
 * its region and relative order.
 */
export function moveManualSession(
  entries: ManualSessionEntry[],
  move: ManualMove
): ManualSessionEntry[] {
  const regions = buildManualRegions(entries)
  const regionList = (targetGroupId: string | null): string[] =>
    targetGroupId === null
      ? regions.ungroupedIds
      : regions.groups.find((group) => group.id === targetGroupId)?.sessionIds ?? []

  const targetOriginal = [...regionList(move.targetGroupId)]
  const from = targetOriginal.indexOf(move.activeId)
  const to = move.overSessionId
    ? targetOriginal.indexOf(move.overSessionId)
    : targetOriginal.length
  if (move.overSessionId !== null && to === -1) {
    // The over row lives in another region than the decided target.
    return entries
  }

  const moved = [...targetOriginal]
  if (from === -1) {
    moved.splice(move.placeAfter ? to + 1 : to, 0, move.activeId)
  } else {
    moved.splice(from, 1)
    moved.splice(to, 0, move.activeId)
  }

  // New member list per region: the target region after the move, every
  // other region unchanged minus the dragged session.
  const queues = new Map<string | null, string[]>()
  queues.set(null, move.targetGroupId === null
    ? moved
    : regions.ungroupedIds.filter((id) => id !== move.activeId))
  for (const group of regions.groups) {
    queues.set(group.id, group.id === move.targetGroupId
      ? moved
      : group.sessionIds.filter((id) => id !== move.activeId))
  }

  const ungroupedQueue = [...(queues.get(null) ?? [])]
  const next: ManualSessionEntry[] = []
  let groupsEmitted = false
  for (const entry of entries) {
    if (!isGroupEntry(entry)) continue
    if (!groupsEmitted) {
      for (const id of ungroupedQueue.splice(0)) next.push({ type: 'session', id })
      groupsEmitted = true
    }
    next.push(entry)
    for (const id of (queues.get(entry.id) ?? []).splice(0)) {
      next.push({ type: 'session', id })
    }
  }
  // Group-free orders have no group entries: emit everything ungrouped.
  for (const id of ungroupedQueue.splice(0)) next.push({ type: 'session', id })
  return next
}

/**
 * Drop order entries whose session disappeared (killed, hibernated, renamed
 * order key). Groups survive even when empty — the user deletes them
 * explicitly. Mirrors the flat list's stale-id cleanup.
 */
export function pruneManualSessionOrder(
  entries: ManualSessionEntry[],
  validIds: Set<string>
): ManualSessionEntry[] {
  const seen = new Set<string>()
  const next = entries.filter((entry) => {
    if (isGroupEntry(entry)) return true
    if (!validIds.has(entry.id) || seen.has(entry.id)) return false
    seen.add(entry.id)
    return true
  })
  return next.length === entries.length ? entries : next
}
