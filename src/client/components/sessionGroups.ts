/**
 * Pure logic for collapsible named session groups in the sidebar's manual
 * sort mode. manualSessionOrder v2 (see `ManualSessionOrder` in
 * shared/syncedSettings) decouples position from membership: `order` is the
 * display sequence — session keys and group ids, interleaved arbitrarily —
 * and each group lists its members explicitly, a key living in at most one
 * group's `members`. Dragging a header reorders only the group's position in
 * `order` (moveHeaderToIndex); sessions join or leave a group only by
 * dropping into or out of one (addSessionToGroup / removeSessionFromGroup).
 * Repositioning a group can therefore never absorb surrounding sessions.
 *
 * Member rows render nested under their header, so member keys do not sit in
 * `order`; every other live session key either has an `order` slot (an
 * ungrouped row) or no entry at all (renders at the very end, mirroring the
 * flat list's "new sessions go to the end"). SessionList renders
 * status/created sorts exactly as before; this module applies only in manual
 * mode, and only once at least one group exists (a group-free manual order
 * keeps the original flat list path).
 */
import type { ManualSessionGroup, ManualSessionOrder } from '@shared/syncedSettings'
import { MANUAL_GROUP_MAX_LABEL, MANUAL_ORDER_MAX_GROUPS } from '@shared/syncedSettings'

export type ManualSessionState = ManualSessionOrder
export type { ManualSessionGroup, ManualSessionOrder }

export const MAX_GROUPS = MANUAL_ORDER_MAX_GROUPS

export function emptyManualSessionOrder(): ManualSessionOrder {
  return { version: 2, order: [], groups: [] }
}

/** Stable id for a new group; mirrors generatePresetId's collision retry. */
export function generateGroupId(existing: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const id = `group-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    if (!existing.has(id)) return id
  }
  return `group-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** The group whose members contain the key, or null when ungrouped. */
export function groupOf(
  state: ManualSessionOrder,
  sessionKey: string
): ManualSessionGroup | null {
  return state.groups.find((group) => group.members.includes(sessionKey)) ?? null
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

/** True when a sequence item's chunk id identifies a group's member run —
 * the renderer draws the membership boundary box around exactly those runs
 * (ungrouped and trailing runs stay unwrapped). */
export function isGroupMemberChunk(chunk: string): boolean {
  return chunk.startsWith(GROUP_HEADER_DROP_PREFIX)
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

// --- Render sequence --------------------------------------------------------

export type ManualSequenceItem<T> =
  | { kind: 'session'; session: T; trailing?: boolean; chunk: string }
  | { kind: 'group-header'; groupId: string; label: string; collapsed: boolean; sessionCount: number }
  | { kind: 'group-slot'; groupId: string }
  | { kind: 'ungrouped-slot' }

/**
 * The sidebar's visible sequence in `order` sequence: one item per row or
 * slot the grouped renderer draws. A group id renders its header — with its
 * visible members nested directly beneath it, in member-list order — and an
 * ungrouped key renders its row at its own position, so a group section sits
 * exactly where its id sits: above the ungrouped sessions, below them, or
 * between them. Sessions whose key is neither in `order` nor in any group's
 * members (brand-new sessions) render at the very end of the sequence,
 * mirroring the flat list's "new sessions go to the end" (and sortSessions,
 * which orders unknown keys last). Collapsed groups contribute no member
 * rows; an expanded group with no visible members contributes its drop slot,
 * as does the top of the list when no ungrouped row leads the sequence.
 *
 * Each session item carries its animation-chunk id (see
 * SessionGroupSections): `ungrouped:<n>` per ungrouped run between headers,
 * the header drop id for the group's members, and `trailing` for the rows
 * new to the state. Pure data — the renderer maps items to elements and
 * feeds the sortable ids to one SortableContext.
 */
export function buildSequence<T>(
  state: ManualSessionOrder,
  sessions: readonly T[],
  getKey: (session: T) => string
): ManualSequenceItem<T>[] {
  const byKey = new Map<string, T>()
  for (const session of sessions) byKey.set(getKey(session), session)
  const memberOf = new Set<string>()
  for (const group of state.groups) {
    for (const member of group.members) memberOf.add(member)
  }
  const orderKeys = new Set(state.order)

  const items: ManualSequenceItem<T>[] = []
  // The ungrouped drop slot renders above the first header when no visible
  // ungrouped row leads the sequence — the target for header drags to the
  // top and for dropping a session out of its group at the top.
  let ledWithUngroupedRow = false
  // Ungrouped runs between headers get distinct chunk ids (ungrouped:1,
  // ungrouped:2, …) so the renderer's per-run AnimatePresence chunks stay
  // keyed and unique.
  let ungroupedRuns = 0
  let lastWasUngrouped = false
  for (const key of state.order) {
    const group = state.groups.find((candidate) => candidate.id === key)
    if (group) {
      if (!ledWithUngroupedRow) {
        items.push({ kind: 'ungrouped-slot' })
        ledWithUngroupedRow = true
      }
      lastWasUngrouped = false
      const visibleMembers = group.members.filter((member) => byKey.has(member))
      items.push({
        kind: 'group-header',
        groupId: group.id,
        label: group.label,
        collapsed: group.collapsed,
        sessionCount: visibleMembers.length,
      })
      if (!group.collapsed) {
        for (const member of visibleMembers) {
          items.push({
            kind: 'session',
            session: byKey.get(member)!,
            chunk: groupHeaderDropId(group.id),
          })
        }
      }
      if (!group.collapsed && visibleMembers.length === 0) {
        items.push({ kind: 'group-slot', groupId: group.id })
      }
      continue
    }
    if (memberOf.has(key)) continue
    const session = byKey.get(key)
    if (session === undefined) continue
    if (!lastWasUngrouped) ungroupedRuns += 1
    lastWasUngrouped = true
    ledWithUngroupedRow = true
    items.push({ kind: 'session', session, chunk: `ungrouped:${ungroupedRuns}` })
  }
  // Visible sessions with no order entry and no membership render after
  // everything, in the given (sorted) order.
  for (const [key, session] of byKey) {
    if (!orderKeys.has(key) && !memberOf.has(key)) {
      items.push({ kind: 'session', session, trailing: true, chunk: 'trailing' })
    }
  }
  return items
}

/**
 * Flatten the state to a plain order-key list: `order` walked top to bottom,
 * each group id expanding to its members in place — the visual order of the
 * grouped sidebar and the order keyboard navigation should follow in manual
 * mode. Groups missing from `order` (post-migration they are always present,
 * but tolerate hand-corrupted states) contribute their members at the end.
 */
export function flatManualSessionOrder(state: ManualSessionOrder): string[] {
  const keys: string[] = []
  const seenGroups = new Set<string>()
  for (const key of state.order) {
    const group = state.groups.find((candidate) => candidate.id === key)
    if (group) {
      seenGroups.add(group.id)
      keys.push(...group.members)
    } else {
      keys.push(key)
    }
  }
  for (const group of state.groups) {
    if (!seenGroups.has(group.id)) keys.push(...group.members)
  }
  return keys
}

// --- Drop resolution -------------------------------------------------------

export interface ManualDropDecision {
  kind:
    | 'header'        // a group header: join/append to that group
    | 'group-slot'    // an empty expanded group's slot: join/append
    | 'ungrouped-slot' // the empty top span: leave any group / move to front
    | 'row'           // a session row: reorder or join per the row's group
  /** The group involved: the header/slot's group; for a row, the group
   * owning it (null when the row is ungrouped). */
  groupId: string | null
  /** The over key itself — a group id for headers, a session order key
   * otherwise; null for the slots. */
  targetKey: string | null
}

/**
 * Map a dnd-kit `over` id to a drop decision against the state. Headers and
 * empty-group slots mean "join that group"; the ungrouped slot means "leave
 * any group / move to the front"; a session row resolves to its owning
 * group (null = ungrouped) so the caller can distinguish a within-group
 * reorder from a cross-group join.
 */
export function resolveManualDrop(
  state: ManualSessionOrder,
  overId: string
): ManualDropDecision | null {
  if (overId === UNGROUPED_EMPTY_DROP_ID) {
    return { kind: 'ungrouped-slot', groupId: null, targetKey: null }
  }
  const headerGroup = groupHeaderGroupId(overId)
  if (headerGroup) return { kind: 'header', groupId: headerGroup, targetKey: headerGroup }
  const slotGroup = groupEmptyGroupId(overId)
  if (slotGroup) return { kind: 'group-slot', groupId: slotGroup, targetKey: null }
  const group = groupOf(state, overId)
  return { kind: 'row', groupId: group?.id ?? null, targetKey: overId }
}

// --- Order operations -------------------------------------------------------
// Every operation returns a fresh state (or the same reference when nothing
// would change) so zustand and the synced-settings subscriber can compare
// identities as usual.

function membersWithout(group: ManualSessionGroup, sessionKey: string): string[] {
  return group.members.filter((member) => member !== sessionKey)
}

function groupsWithMembers(
  state: ManualSessionOrder,
  groupId: string,
  members: string[]
): ManualSessionGroup[] {
  return state.groups.map((group) =>
    group.id === groupId && group.members !== members ? { ...group, members } : group
  )
}

function orderEquals(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index])
}

/**
 * Reorder a group id within `order` — display position only, membership is
 * never touched. `targetKey === null` places the group at the very top;
 * otherwise it anchors at the order entry to sit above (placeAfter false) or
 * below (placeAfter true). An anchor that is the group's own id is a no-op.
 * An anchor key absent from `order` is a trailing row (it renders after
 * every order entry), so the group anchors at the end of the list either
 * way — landing right above the trailing run instead of teleporting to the
 * top when the drop indicator pointed down-list.
 */
export function moveHeaderToIndex(
  order: string[],
  groupId: string,
  targetKey: string | null,
  placeAfter: boolean
): string[] {
  const from = order.indexOf(groupId)
  if (from === -1 || targetKey === groupId) return order
  const without = order.filter((_, index) => index !== from)
  let insertAt: number
  if (targetKey === null) {
    insertAt = 0
  } else {
    const anchorIndex = without.indexOf(targetKey)
    insertAt = anchorIndex === -1 ? without.length : anchorIndex + (placeAfter ? 1 : 0)
  }
  if (insertAt === from) return order
  return [...without.slice(0, insertAt), groupId, ...without.slice(insertAt)]
}

/** Where a joining session lands inside the target group's member list.
 * Omitted, the session appends (dropping on a header or empty slot). */
export interface ManualMemberAnchor {
  targetMemberKey: string
  placeAfter: boolean
}

/**
 * Make the session a member of the group: removed from any other group's
 * members and from its old `order` slot (member rows render nested), then
 * appended to the target group's members — or, with an anchor, placed at
 * that member's slot (above it when placeAfter is false, below when true).
 * Unknown group ids return the same reference; a session already the last
 * member joining without an anchor is a no-op.
 */
export function addSessionToGroup(
  state: ManualSessionOrder,
  sessionKey: string,
  groupId: string,
  anchor?: ManualMemberAnchor
): ManualSessionOrder {
  const target = state.groups.find((group) => group.id === groupId)
  if (!target) return state

  let touched = false
  const nextGroups = state.groups.map((group) => {
    if (group.id === groupId) return group
    if (!group.members.includes(sessionKey)) return group
    touched = true
    return { ...group, members: membersWithout(group, sessionKey) }
  })

  const withoutSelf = membersWithout(target, sessionKey)
  const members = [...withoutSelf]
  if (anchor) {
    const anchorIndex = withoutSelf.indexOf(anchor.targetMemberKey)
    const insertAt = anchorIndex === -1
      ? members.length
      : anchorIndex + (anchor.placeAfter ? 1 : 0)
    members.splice(insertAt, 0, sessionKey)
  } else {
    members.push(sessionKey)
  }
  if (orderEquals(members, target.members)) {
    return touched ? { ...state, groups: nextGroups } : state
  }

  const order = state.order.filter((key) => key !== sessionKey)
  return {
    version: 2,
    order,
    groups: groupsWithMembers({ version: 2, order, groups: nextGroups }, groupId, members),
  }
}

/**
 * Remove the session from its group; it stays in the list as an ungrouped
 * row by joining `order` right after the group it left, so a drag-out lands
 * it just below the block it escaped. Not a member: same reference.
 */
export function removeSessionFromGroup(
  state: ManualSessionOrder,
  sessionKey: string
): ManualSessionOrder {
  const group = groupOf(state, sessionKey)
  if (!group) return state
  const groups = groupsWithMembers(state, group.id, membersWithout(group, sessionKey))
  const order = [...state.order]
  const groupIndex = order.indexOf(group.id)
  const insertAt = groupIndex === -1 ? order.length : groupIndex + 1
  order.splice(insertAt, 0, sessionKey)
  return { version: 2, order, groups }
}

/**
 * Reorder members inside one group: the dragged member takes the target
 * member's slot (splice out, splice in at the target's post-removal index —
 * dragging down lands after it, dragging up on it). Both keys must be
 * members of the same group; anything else is a no-op returning the same
 * reference.
 */
export function moveSessionWithinGroup(
  state: ManualSessionOrder,
  sessionKey: string,
  targetMemberKey: string,
  placeAfter: boolean
): ManualSessionOrder {
  const group = groupOf(state, sessionKey)
  if (!group) return state
  const from = group.members.indexOf(sessionKey)
  const to = group.members.indexOf(targetMemberKey)
  if (from === -1 || to === -1 || from === to) return state

  const members = [...group.members]
  members.splice(from, 1)
  const reTarget = members.indexOf(targetMemberKey)
  members.splice(placeAfter ? reTarget + 1 : reTarget, 0, sessionKey)
  return { ...state, groups: groupsWithMembers(state, group.id, members) }
}

/**
 * Place an ungrouped session at a slot among the ungrouped rows: it takes
 * the target key's slot in `order` (above it when placeAfter is false,
 * below it when true), or the very front when the target is null (the
 * ungrouped top slot). A session still in a group leaves it first — this is
 * the drag-out-onto-a-row path. A session with no `order` entry is inserted
 * rather than moved; an anchor key absent from `order` is a trailing row
 * (it renders after every order entry), so the session joins at the end of
 * `order` — right above the trailing run — mirroring moveHeaderToIndex.
 * Nothing would change: same reference.
 */
export function moveUngroupedSession(
  state: ManualSessionOrder,
  sessionKey: string,
  targetKey: string | null,
  placeAfter: boolean
): ManualSessionOrder {
  const group = groupOf(state, sessionKey)
  const groups = group
    ? groupsWithMembers(state, group.id, membersWithout(group, sessionKey))
    : state.groups

  const without = state.order.filter((key) => key !== sessionKey)
  let insertAt: number
  if (targetKey === null) {
    insertAt = 0
  } else {
    const anchorIndex = without.indexOf(targetKey)
    insertAt = anchorIndex === -1 ? without.length : anchorIndex + (placeAfter ? 1 : 0)
  }
  const order = [...without.slice(0, insertAt), sessionKey, ...without.slice(insertAt)]
  if (orderEquals(order, state.order) && groups === state.groups) return state
  return { version: 2, order, groups }
}

/** Append a new expanded group at the end of the manual order. */
export function createGroup(state: ManualSessionOrder, label: string): ManualSessionOrder {
  if (state.groups.length >= MAX_GROUPS) return state
  const trimmed = label.trim().slice(0, MANUAL_GROUP_MAX_LABEL)
  // An empty label can never pass the sync-boundary validator
  // (isValidManualSessionGroup requires a non-blank label), so refuse it
  // here rather than creating a group that can never sync.
  if (trimmed.length === 0) return state
  const id = generateGroupId(new Set([...state.groups.map((group) => group.id), ...state.order]))
  return {
    version: 2,
    order: [...state.order, id],
    groups: [...state.groups, { id, label: trimmed, collapsed: false, members: [] }],
  }
}

export function renameGroup(
  state: ManualSessionOrder,
  groupId: string,
  label: string
): ManualSessionOrder {
  const trimmed = label.trim().slice(0, MANUAL_GROUP_MAX_LABEL)
  const group = state.groups.find((candidate) => candidate.id === groupId)
  if (!group || trimmed.length === 0 || trimmed === group.label) return state
  return {
    ...state,
    groups: state.groups.map((candidate) =>
      candidate.id === groupId ? { ...candidate, label: trimmed } : candidate
    ),
  }
}

/**
 * Remove a group; its members become ungrouped, their keys appended to the
 * end of `order` (in the same relative order they had inside). Unknown ids:
 * same reference.
 */
export function deleteGroup(state: ManualSessionOrder, groupId: string): ManualSessionOrder {
  const group = state.groups.find((candidate) => candidate.id === groupId)
  if (!group) return state
  return {
    version: 2,
    order: [...state.order.filter((key) => key !== groupId), ...group.members],
    groups: state.groups.filter((candidate) => candidate.id !== groupId),
  }
}

export function toggleGroupCollapsed(
  state: ManualSessionOrder,
  groupId: string
): ManualSessionOrder {
  const group = state.groups.find((candidate) => candidate.id === groupId)
  if (!group) return state
  return {
    ...state,
    groups: state.groups.map((candidate) =>
      candidate.id === groupId ? { ...candidate, collapsed: !candidate.collapsed } : candidate
    ),
  }
}

/**
 * Drop order keys and memberships whose session disappeared (killed,
 * hibernated, renamed order key). Groups survive even when empty — the user
 * deletes them explicitly — and the membership invariants are re-enforced:
 * a member key never sits in `order`, a key claims at most one group (first
 * wins), duplicate order keys keep their first occurrence. Returns the same
 * reference when nothing is stale or invalid.
 */
export function prune(state: ManualSessionOrder, liveKeys: Set<string>): ManualSessionOrder {
  const claimed = new Set<string>()
  let groupsChanged = false
  const groups = state.groups.map((group) => {
    const members = group.members.filter((member) => {
      if (!liveKeys.has(member) || claimed.has(member)) return false
      claimed.add(member)
      return true
    })
    if (members.length === group.members.length) return group
    groupsChanged = true
    return { ...group, members }
  })

  const groupIds = new Set(state.groups.map((group) => group.id))
  const seen = new Set<string>()
  const order = state.order.filter((key) => {
    if (seen.has(key) || claimed.has(key)) return false
    // Group ids survive; session keys must still be live.
    if (!groupIds.has(key) && !liveKeys.has(key)) return false
    seen.add(key)
    return true
  })

  if (!groupsChanged && orderEquals(order, state.order)) return state
  return { version: 2, order, groups }
}

/**
 * Rewrite order keys and memberships written in a session's previous key
 * form. A session's order key is its agent conversation id when one has
 * been detected and its id otherwise (getSessionOrderKey), so a session
 * grouped or ordered before detection changes key form on a later poll —
 * without this pass its row silently leaves its group (or its order slot)
 * and a stale member key lingers forever, because the prune pass keeps the
 * old form alive: it is still the session's id, hence still "live".
 */
export function rekeyManualSessionOrder(
  state: ManualSessionOrder,
  remap: Map<string, string>
): ManualSessionOrder {
  let changed = false
  const mapKey = (key: string): string => {
    const next = remap.get(key)
    if (next === undefined || next === key) return key
    changed = true
    return next
  }
  const order = state.order.map(mapKey)
  const groups = state.groups.map((group) => {
    let groupChanged = false
    const members = group.members.map((member) => {
      const next = remap.get(member)
      if (next === undefined || next === member) return member
      groupChanged = true
      return next
    })
    if (!groupChanged) return group
    changed = true
    return { ...group, members }
  })
  if (!changed) return state
  return { version: 2, order, groups }
}
