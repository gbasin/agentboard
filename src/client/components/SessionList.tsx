import { useState, useRef, useEffect, useCallback, useMemo, type ReactNode } from 'react'
import { motion, AnimatePresence, useReducedMotion } from 'motion/react'
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import type { AgentSession, Session, SessionKillSource } from '@shared/types'
import { freezeListOrderDuringDrag, getSessionOrderKey, getUniqueHosts, getUniqueProjects, sortSessions } from '../utils/sessions'
import { formatRelativeTime } from '../utils/time'
import { useSettingsStore, type SidebarAnchor } from '../stores/settingsStore'
import { useSessionStore } from '../stores/sessionStore'
import { getEffectiveModifier, getModifierDisplay } from '../utils/device'
import { useCounterBump } from '../hooks/useCounterBump'
import { useExitCleanup } from '../hooks/useExitCleanup'
import { useScrollToSelection } from '../hooks/useScrollToSelection'
import { useIsMobileLayout } from '../hooks/useMobileLayout'
import { useBottomPinnedScroll } from '../hooks/useBottomPinnedScroll'
import { PlusIcon } from './icons'
import { ICON_SIZE } from './controlStyles'
import SessionFilterButton from './SessionFilterButton'
import SessionSortButton from './SessionSortButton'
import SessionPreviewModal from './SessionPreviewModal'
import { HibernatingSection, HistorySection } from './DormantSessionSections'
import { SortableSessionItem, sessionControlFlags } from './SessionRow'
import { SessionGroupSections } from './SessionGroupSections'
import {
  addSessionToGroup,
  buildSequence,
  createGroup,
  deleteGroup,
  flatManualSessionOrder,
  groupEmptyGroupId,
  groupHeaderDropId,
  groupHeaderGroupId,
  groupOf,
  isManualDropTargetId,
  moveHeaderToIndex,
  moveSessionWithinGroup,
  moveUngroupedSession,
  prune,
  rekeyManualSessionOrder,
  removeSessionFromGroup,
  renameGroup,
  resolveManualDrop,
  toggleGroupCollapsed,
  UNGROUPED_EMPTY_DROP_ID,
  type ManualSessionOrder,
} from './sessionGroups'

interface SessionListProps {
  sessions: Session[]
  hibernatingSessions?: AgentSession[]
  historySessions?: AgentSession[]
  selectedSessionId: string | null
  selectedHibernatingSessionId?: string | null
  loading: boolean
  error: string | null
  onSelect: (sessionId: string) => void
  onSelectHibernating?: (sessionId: string) => void
  onRename: (sessionId: string, newName: string) => void
  onResume?: (sessionId: string) => void
  onHibernate?: (sessionId: string) => void
  onKill?: (sessionId: string, source?: SessionKillSource) => void
  onDuplicate?: (sessionId: string) => void
  onMoveToHistory?: (sessionId: string) => void
  onNewSession?: () => void
  /** False while the list is off-screen (closed mobile drawer): defers
   * scroll-to-selection until it becomes visible again. */
  scrollSelectionActive?: boolean
  /** 'bottom' mirrors the column vertically (desktop only): sections and rows
   * render in reverse, the filter bar sticks to the bottom, and the list
   * stays pinned to its bottom edge. Sort order and indices are unchanged. */
  anchor?: SidebarAnchor
  /** Expose the anchor preference in the desktop sort menu only. */
  showAnchorControl?: boolean
  /** Global controls at the right end of the filter bar (desktop only;
   * the mobile drawer has its own header). */
  filterBarControls?: ReactNode
  /** Optional banner (e.g. session recovery) that belongs to the list region.
   * Top: directly under the filter bar, scrolling with the rows. Bottom: a
   * pinned row at the top of the column, since the first row must sit flush
   * on the filter bar. Never above the controls bar under Top. */
  notice?: ReactNode
}

function useTimestampRefresh() {
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 30000)
    return () => clearInterval(id)
  }, [])
}

export default function SessionList({
  sessions,
  hibernatingSessions = [],
  historySessions = [],
  selectedSessionId,
  selectedHibernatingSessionId = null,
  loading,
  error,
  onSelect,
  onSelectHibernating,
  onRename,
  onResume,
  onHibernate,
  onKill,
  onDuplicate,
  onMoveToHistory,
  onNewSession,
  scrollSelectionActive = true,
  anchor = 'top',
  showAnchorControl = false,
  filterBarControls,
  notice,
}: SessionListProps) {
  const isBottom = anchor === 'bottom'
  const [openListMenu, setOpenListMenu] = useState<'filter' | 'sort' | null>(null)
  useTimestampRefresh()
  const isSafari = useMemo(() => {
    if (typeof navigator === 'undefined') return false
    return /^((?!chrome|android).)*safari/i.test(navigator.userAgent)
  }, [])
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const showHibernating = useSettingsStore((state) => state.hibernatingSessionsExpanded)
  const [previewSession, setPreviewSession] = useState<AgentSession | null>(null)
  const prefersReducedMotion = useReducedMotion()
  const useSafariLayoutFallback = isSafari && !prefersReducedMotion
  const dormantSessions = useMemo(
    () => [...hibernatingSessions, ...historySessions],
    [hibernatingSessions, historySessions]
  )

  // Animation sequencing constants (in ms)
  const EXIT_DURATION = 200

  // Counter bump animations
  const [activeCounterBump, clearActiveCounterBump] = useCounterBump(
    sessions.length,
    EXIT_DURATION
  )
  const [historyCounterBump, clearHistoryCounterBump] = useCounterBump(historySessions.length, EXIT_DURATION, true)

  // Track newly added sessions for entry animations
  const prevActiveIdsRef = useRef<Set<string>>(new Set(sessions.map((s) => s.id)))
  const prevDormantIdsForActiveRef = useRef<Set<string>>(
    new Set(
      [...hibernatingSessions, ...historySessions].map((session) => session.sessionId)
    )
  )
  const [newlyActiveIds, setNewlyActiveIds] = useState<Set<string>>(new Set())

  // Detect newly active sessions
  useEffect(() => {
    const currentIds = new Set(sessions.map((s) => s.id))
    const currentDormantIds = new Set(
      [...hibernatingSessions, ...historySessions].map((session) => session.sessionId)
    )
    const newIds = new Set<string>()
    for (const id of currentIds) {
      if (!prevActiveIdsRef.current.has(id)) {
        newIds.add(id)
      }
    }
    for (const session of sessions) {
      const agentId = session.agentSessionId?.trim()
      if (
        agentId &&
        prevDormantIdsForActiveRef.current.has(agentId) &&
        !currentDormantIds.has(agentId)
      ) {
        newIds.add(session.id)
      }
    }
    prevActiveIdsRef.current = currentIds
    prevDormantIdsForActiveRef.current = currentDormantIds

    if (newIds.size > 0) {
      setNewlyActiveIds(newIds)
    }
  }, [sessions, hibernatingSessions, historySessions])

  // Auto-clear newlyActiveIds after delay (separate effect to avoid timer bugs)
  useEffect(() => {
    if (newlyActiveIds.size === 0) return
    const timer = setTimeout(() => setNewlyActiveIds(new Set()), 500)
    return () => clearTimeout(timer)
  }, [newlyActiveIds])

  const shortcutModifier = useSettingsStore((state) => state.shortcutModifier)
  const modDisplay = getModifierDisplay(getEffectiveModifier(shortcutModifier))
  const sessionSortMode = useSettingsStore((state) => state.sessionSortMode)
  const setSessionSortMode = useSettingsStore((state) => state.setSessionSortMode)
  const sessionSortDirection = useSettingsStore(
    (state) => state.sessionSortDirection
  )
  const manualSessionOrder = useSettingsStore((state) => state.manualSessionOrder)
  const setManualSessionOrder = useSettingsStore((state) => state.setManualSessionOrder)
  const showProjectName = useSettingsStore((state) => state.showProjectName)
  const showLastUserMessage = useSettingsStore(
    (state) => state.showLastUserMessage
  )
  const showSessionIdPrefix = useSettingsStore(
    (state) => state.showSessionIdPrefix
  )
  const projectFilters = useSettingsStore((state) => state.projectFilters)
  const setProjectFilters = useSettingsStore((state) => state.setProjectFilters)
  const hostFilters = useSettingsStore((state) => state.hostFilters)
  const setHostFilters = useSettingsStore((state) => state.setHostFilters)

  // Get exiting sessions from store (for kill-failed rollback only)
  const exitingSessions = useSessionStore((state) => state.exitingSessions)
  const clearExitingSession = useSessionStore((state) => state.clearExitingSession)
  const hostStatuses = useSessionStore((state) => state.hostStatuses)
  const remoteAllowControl = useSessionStore((state) => state.remoteAllowControl)

  // Clean up exiting session state after animations
  useExitCleanup(sessions, exitingSessions, clearExitingSession, EXIT_DURATION)

  // Drag state: the active/over row ids plus a frozen snapshot of the list
  // order, captured at drag start. Live session updates must not reorder the
  // list under a held pointer (dnd-kit measures droppable rects against the
  // rendered order; mid-drag churn teleports rows and mis-targets drops).
  const [activeId, setActiveId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const [dragOrderSnapshot, setDragOrderSnapshot] = useState<string[] | null>(null)
  const [dragStateSnapshot, setDragStateSnapshot] = useState<ManualSessionOrder | null>(null)
  const lastNonActiveOverIdRef = useRef<string | null>(null)
  // Grouped drags relocate rows across chunks (the dragged row, and rows
  // whose chunk a header drag shifted). Those rows must unmount from their
  // old chunk without an exit animation — the drag-state re-renders land
  // mid-exit, reset the exiting copy's opacity, and leave a half-exited
  // duplicate in the DOM forever. Each grouped commit bumps an epoch that
  // remounts every row-run presence outright (the epoch is part of the
  // presence keys in SessionGroupSections); it resets after a short window.
  // An epoch — not a boolean — so back-to-back commits inside the window
  // still flip the keys; a second commit while already suppressing would
  // otherwise leave relocated rows exit-animating out of their old chunks.
  const [suppressEpoch, setSuppressEpoch] = useState(0)
  const suppressSeqRef = useRef(0)
  const suppressRowExitsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (suppressRowExitsTimerRef.current) clearTimeout(suppressRowExitsTimerRef.current)
  }, [])

  // Keep the selected row visible when selection changes (keyboard nav,
  // auto-select after kill, persisted selection on reload). A hibernating
  // selection renders no row while its section is collapsed — skip scrolling.
  // Also skip while a drag is in progress: scrollIntoView would shift every
  // droppable rect mid-gesture.
  const listScrollRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  // Must run before useScrollToSelection (layout effects run in order).
  const syncBottomPin = useBottomPinnedScroll(listScrollRef, listContentRef, isBottom)
  useScrollToSelection(
    listScrollRef,
    selectedSessionId ?? selectedHibernatingSessionId,
    (id) => id !== selectedHibernatingSessionId || showHibernating,
    scrollSelectionActive && !activeId,
    syncBottomPin
  )


  // Clean up manualSessionOrder when sessions are removed: stale session
  // keys drop out of `order` and every group's members; groups survive
  // (empty groups are deleted explicitly by the user). Sessions that gained
  // their agent conversation id since they were grouped or ordered first
  // have their old id-form keys rewritten to the current order key — the
  // prune pass alone would keep them (an id is still "live") while the
  // grouped renderer could no longer match them, silently dropping the row
  // from its group.
  useEffect(() => {
    if (manualSessionOrder.order.length === 0 && manualSessionOrder.groups.length === 0) return
    const currentIds = new Set<string>()
    const remap = new Map<string, string>()
    for (const session of sessions) {
      currentIds.add(getSessionOrderKey(session))
      currentIds.add(session.id)
      const orderKey = getSessionOrderKey(session)
      if (orderKey !== session.id) remap.set(session.id, orderKey)
    }
    for (const session of dormantSessions) {
      currentIds.add(session.sessionId)
    }
    const rekeyed = remap.size > 0
      ? rekeyManualSessionOrder(manualSessionOrder, remap)
      : manualSessionOrder
    const validOrder = prune(rekeyed, currentIds)
    if (validOrder !== manualSessionOrder) {
      setManualSessionOrder(validOrder)
    }
  }, [sessions, dormantSessions, manualSessionOrder, setManualSessionOrder])

  // Manual mode's flat order for sortSessions: ungrouped sessions in `order`
  // sequence, then each group's members — the visual order of the grouped
  // sidebar.
  const manualIdOrder = useMemo(
    () =>
      sessionSortMode === 'manual'
        ? flatManualSessionOrder(manualSessionOrder)
        : undefined,
    [sessionSortMode, manualSessionOrder]
  )

  const sortedActive = useMemo(
    () =>
      sortSessions(sessions, {
        mode: sessionSortMode,
        direction: sessionSortDirection,
        manualOrder: manualIdOrder,
      }),
    [sessions, sessionSortMode, sessionSortDirection, manualIdOrder]
  )

  // Don't add exiting sessions back to the list - let AnimatePresence handle
  // the exit animation naturally. This prevents the 250ms delay before animation starts.
  const sortedSessions = sortedActive

  const uniqueProjects = useMemo(
    () => getUniqueProjects(sessions, dormantSessions),
    [sessions, dormantSessions]
  )

  const uniqueHosts = useMemo(() => {
    const sessionHosts = getUniqueHosts(sessions, dormantSessions)
    const statusHosts = hostStatuses.map((status) => status.host)
    const seen = new Set<string>()
    const merged: string[] = []

    for (const host of statusHosts) {
      if (!host || seen.has(host)) continue
      seen.add(host)
      merged.push(host)
    }

    for (const host of sessionHosts) {
      if (!host || seen.has(host)) continue
      seen.add(host)
      merged.push(host)
    }

    return merged
  }, [sessions, dormantSessions, hostStatuses])

  // Auto-show host info when multiple hosts are present
  const showHostInfo = useMemo(() => uniqueHosts.length > 1, [uniqueHosts])

  const filteredSessions = useMemo(() => {
    let next = sortedSessions
    if (projectFilters.length > 0) {
      next = next.filter((session) => projectFilters.includes(session.projectPath))
    }
    if (hostFilters.length > 0) {
      next = next.filter((session) => hostFilters.includes(session.host ?? ''))
    }
    return next
  }, [sortedSessions, projectFilters, hostFilters])

  const filterKey = useMemo(
    () => {
      const projectKey = projectFilters.length === 0 ? 'all-projects' : projectFilters.join('|')
      const hostKey = hostFilters.length === 0 ? 'all-hosts' : hostFilters.join('|')
      return `${projectKey}::${hostKey}`
    },
    [projectFilters, hostFilters]
  )

  // Session groups apply only in manual sort mode: status/created sorts and
  // a group-free manual order render through the original flat list path,
  // byte-for-byte as before. Once at least one group exists, the sidebar
  // switches to collapsible named sections (SessionGroupSections).
  const manualGroupsExist = useMemo(
    () =>
      sessionSortMode === 'manual' &&
      manualSessionOrder.groups.length > 0,
    [sessionSortMode, manualSessionOrder]
  )

  // While dragging, the grouped view renders from the state snapshot
  // captured at drag start — same freeze rule as the flat list's row-order
  // snapshot.
  const stateForRender = dragStateSnapshot ?? manualSessionOrder

  // The visible sequence in order sequence: session rows and group headers
  // as siblings, rendered exactly where their keys sit in `order`, with
  // member rows nested under their header.
  const groupedItems = useMemo(() => {
    if (!manualGroupsExist) return null
    const ordered = sortSessions(filteredSessions, {
      mode: 'manual',
      direction: sessionSortDirection,
      manualOrder: flatManualSessionOrder(stateForRender),
    })
    return buildSequence(stateForRender, ordered, getSessionOrderKey)
  }, [manualGroupsExist, stateForRender, filteredSessions, sessionSortDirection])

  // Track sessions that became visible due to filter changes (for entry animation)
  const prevFilteredIdsRef = useRef<Set<string>>(new Set(filteredSessions.map((s) => s.id)))
  const [newlyFilteredInIds, setNewlyFilteredInIds] = useState<Set<string>>(new Set())

  // Detect sessions that became visible due to filter changes
  useEffect(() => {
    const currentFilteredIds = new Set(filteredSessions.map((s) => s.id))
    const newlyVisible = new Set<string>()

    // Find sessions that are now visible but weren't before
    for (const id of currentFilteredIds) {
      if (!prevFilteredIdsRef.current.has(id)) {
        // Only mark as "newly filtered in" if the session already existed (wasn't truly new)
        // This distinguishes filter changes from actual new sessions
        if (!newlyActiveIds.has(id)) {
          newlyVisible.add(id)
        }
      }
    }

    prevFilteredIdsRef.current = currentFilteredIds

    if (newlyVisible.size > 0) {
      setNewlyFilteredInIds(newlyVisible)
    }
  }, [filteredSessions, newlyActiveIds])

  // Auto-clear newlyFilteredInIds after delay (separate effect to avoid timer bugs)
  useEffect(() => {
    if (newlyFilteredInIds.size === 0) return
    const timer = setTimeout(() => setNewlyFilteredInIds(new Set()), 500)
    return () => clearTimeout(timer)
  }, [newlyFilteredInIds])

  const filteredHibernatingSessions = useMemo(() => {
    let next = hibernatingSessions
    if (projectFilters.length > 0) {
      next = next.filter((session) => projectFilters.includes(session.projectPath))
    }
    if (hostFilters.length > 0) {
      next = next.filter((session) => hostFilters.includes(session.host ?? ''))
    }
    return next
  }, [hibernatingSessions, projectFilters, hostFilters])

  const filteredHistorySessions = useMemo(() => {
    let next = historySessions
    if (projectFilters.length > 0) {
      next = next.filter((session) => projectFilters.includes(session.projectPath))
    }
    if (hostFilters.length > 0) {
      next = next.filter((session) => hostFilters.includes(session.host ?? ''))
    }
    return next
  }, [historySessions, projectFilters, hostFilters])

  const hiddenPermissionCount = useMemo(() => {
    if (projectFilters.length === 0) return 0
    const filterSet = new Set(projectFilters)
    return sessions.filter(
      (session) =>
        !filterSet.has(session.projectPath) && session.status === 'permission'
    ).length
  }, [sessions, projectFilters])

  useEffect(() => {
    // Skip cleanup when no projects loaded yet (would clear persisted filters on initial load)
    if (projectFilters.length === 0 || uniqueProjects.length === 0) return
    const validProjects = new Set(uniqueProjects)
    const nextFilters = projectFilters.filter((project) => validProjects.has(project))
    if (nextFilters.length !== projectFilters.length) {
      setProjectFilters(nextFilters)
    }
  }, [projectFilters, uniqueProjects, setProjectFilters])

  useEffect(() => {
    if (hostFilters.length === 0 || uniqueHosts.length === 0) return
    const validHosts = new Set(uniqueHosts)
    const nextFilters = hostFilters.filter((host) => validHosts.has(host))
    if (nextFilters.length !== hostFilters.length) {
      setHostFilters(nextFilters)
    }
  }, [hostFilters, uniqueHosts, setHostFilters])

  // Drag-and-drop setup
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8, // Require 8px movement to start drag (prevents accidental drags)
      },
    })
  )

  // On coarse pointers the card body must keep native panning — with the
  // dnd-kit listeners on the whole row, Safari claims the gesture for
  // scrolling and pointercancel kills every touch drag. Rows instead get a
  // dedicated touch-action:none handle that owns the activator listeners.
  const coarsePointer = useIsMobileLayout('(pointer: coarse)')

  // While dragging, render in the snapshot order — never the live order.
  const displaySessions = useMemo(
    () => freezeListOrderDuringDrag(filteredSessions, dragOrderSnapshot),
    [filteredSessions, dragOrderSnapshot]
  )

  // Stable items array for SortableContext: useSortable treats a new array
  // identity as "items changed" and disables the displacement transition for
  // that render — a fresh array on every dragOver re-render would pin
  // `transition: transform 0s` on rows, undoing the eased glide.
  // Under the bottom anchor rows draw in reverse (index 0 lowest). dnd-kit's
  // vertical strategy needs items in on-screen order, so both the rendered
  // rows and the sortable items use this visual order.
  const visualSessions = useMemo(
    () => (isBottom ? [...displaySessions].reverse() : displaySessions),
    [displaySessions, isBottom]
  )
  const sortableItems = useMemo(
    () => visualSessions.map((s) => s.id),
    [visualSessions]
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      setActiveId(event.active.id as string)
      setDragOrderSnapshot(filteredSessions.map((s) => s.id))
      setDragStateSnapshot(manualSessionOrder)
      lastNonActiveOverIdRef.current = null
    },
    [filteredSessions, manualSessionOrder]
  )

  const handleDragOver = useCallback((event: DragOverEvent) => {
    const id = (event.over?.id as string | null) ?? null
    setOverId(id)
    // closestCenter reports the dragged row as `over` when the pointer sits
    // over its rect. Remember the last real target row so a drop on that
    // frame still commits to the slot the displaced rows were showing.
    // Manual drop-target ids (headers, slots) are excluded: releasing over
    // the dragged row's own rect must fall back to a row, never re-commit
    // against a header the pointer merely passed over (that would change
    // group membership for a drop-in-place gesture).
    if (id && id !== event.active.id && !isManualDropTargetId(id)) {
      lastNonActiveOverIdRef.current = id
    }
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      setActiveId(null)
      setOverId(null)
      setDragOrderSnapshot(null)
      const stateSnapshot = dragStateSnapshot
      setDragStateSnapshot(null)

      const overId =
        over && over.id !== active.id
          ? (over.id as string)
          : over?.id === active.id
            ? lastNonActiveOverIdRef.current
            : null
      lastNonActiveOverIdRef.current = null
      if (!overId) {
        return
      }

      // Every grouped commit below relocates rows across chunks — bump the
      // remount epoch alongside the state write. A no-op (the operation
      // returned the snapshot unchanged — e.g. dropping a session on its
      // own group's header when it is already the last member) skips the
      // bump: re-keying every row presence twice per no-op drop would
      // remount the whole list for nothing.
      const commitGroupedOrder = (next: ManualSessionOrder) => {
        if (next === stateSnapshot) return
        setManualSessionOrder(next)
        setSuppressEpoch(++suppressSeqRef.current)
        if (suppressRowExitsTimerRef.current) clearTimeout(suppressRowExitsTimerRef.current)
        suppressRowExitsTimerRef.current = setTimeout(
          () => setSuppressEpoch(0),
          EXIT_DURATION + 50
        )
      }

      // Row id → manual order key (an agent conversation id when present),
      // passing this module's slot ids through untouched.
      const orderKeyOf = (rowId: string): string => {
        if (isManualDropTargetId(rowId)) return rowId
        const session = sortedSessions.find((s) => s.id === rowId)
        return session ? getSessionOrderKey(session) : rowId
      }

      // Group-header drag: reorder the group's id within `order` — display
      // position only, membership is never touched (the reverse is true for
      // session drags below — the kinds are branched on active.data, never
      // inferred from the target). Over a session row, a member row anchors
      // at its group's id (members render nested, so the group entry is the
      // finest position); standard sortable direction — dragging down past
      // the target inserts after it, dragging up inserts before it —
      // computed against the frozen snapshot and the logical (unreversed)
      // sequence, the same lookup the flat list performs, so the bottom
      // anchor needs no translation.
      if (active.data?.current?.kind === 'group-header') {
        const groupId = groupHeaderGroupId(active.id as string)
        if (!stateSnapshot || !groupId) {
          return
        }
        const order = stateSnapshot.order
        let targetKey: string | null = null
        let placeAfter = false
        const targetGroupId = groupHeaderGroupId(overId)
        if (overId === UNGROUPED_EMPTY_DROP_ID) {
          targetKey = null
        } else if (targetGroupId) {
          if (targetGroupId === groupId) {
            return
          }
          targetKey = targetGroupId
          const fromIndex = order.indexOf(groupId)
          const toIndex = order.indexOf(targetGroupId)
          placeAfter = fromIndex !== -1 && toIndex !== -1 && fromIndex < toIndex
        } else {
          const slotGroupId = groupEmptyGroupId(overId)
          if (slotGroupId) {
            // The slot renders at the end of that group's member block.
            if (slotGroupId === groupId) {
              return
            }
            targetKey = slotGroupId
            const fromIndex = order.indexOf(groupId)
            const toIndex = order.indexOf(slotGroupId)
            placeAfter = fromIndex !== -1 && toIndex !== -1 && fromIndex < toIndex
          } else {
            // A session row: a member of the dragged group is already
            // covered by it; a member of another group anchors at that
            // group's id; an ungrouped row anchors at its own key.
            const key = orderKeyOf(overId)
            const owning = groupOf(stateSnapshot, key)
            if (owning && owning.id === groupId) {
              return
            }
            targetKey = owning ? owning.id : key
            const logicalIds = (groupedItems ?? []).flatMap((item) =>
              item.kind === 'session'
                ? [item.session.id]
                : item.kind === 'group-header'
                  ? [groupHeaderDropId(item.groupId)]
                  : []
            )
            const fromIndex = logicalIds.indexOf(active.id as string)
            const toIndex = logicalIds.indexOf(overId)
            placeAfter = fromIndex !== -1 && toIndex !== -1 && fromIndex < toIndex
          }
        }
        const nextOrder = moveHeaderToIndex(order, groupId, targetKey, placeAfter)
        if (nextOrder !== order) {
          commitGroupedOrder({ ...stateSnapshot, order: nextOrder })
        }
        return
      }

      // Grouped manual mode: resolve the drop against the frozen snapshot —
      // the state the user actually saw — and commit the move there.
      // Membership changes only when a session joins or leaves a group by
      // dropping into or out of one; reorders stay inside their region.
      if (stateSnapshot && manualGroupsExist) {
        const activeSession = sortedSessions.find((s) => s.id === active.id)
        const activeKey = activeSession
          ? getSessionOrderKey(activeSession)
          : (active.id as string)
        const decision = resolveManualDrop(stateSnapshot, orderKeyOf(overId))
        if (!decision) {
          return
        }
        // Match the drop indicator's direction: compare the rows' positions
        // in the rendered (frozen) logical sequence — order sequence, with
        // sessions new to the state after every entry.
        const renderedIds = (groupedItems ?? []).flatMap((item) =>
          item.kind === 'session' ? [item.session.id] : []
        )
        const renderedActive = renderedIds.indexOf(active.id as string)
        const renderedOver = decision.kind === 'row' ? renderedIds.indexOf(overId) : -1
        const placeAfter = renderedActive !== -1 && renderedOver !== -1 && renderedActive < renderedOver
        const activeGroup = groupOf(stateSnapshot, activeKey)

        switch (decision.kind) {
          case 'header':
          case 'group-slot': {
            if (decision.groupId === null) return
            commitGroupedOrder(addSessionToGroup(stateSnapshot, activeKey, decision.groupId))
            return
          }
          case 'ungrouped-slot': {
            commitGroupedOrder(
              activeGroup
                ? removeSessionFromGroup(stateSnapshot, activeKey)
                : moveUngroupedSession(stateSnapshot, activeKey, null, false)
            )
            return
          }
          case 'row': {
            if (decision.groupId !== null && decision.targetKey !== null) {
              if (activeGroup?.id === decision.groupId) {
                // Reorder inside its own group.
                commitGroupedOrder(
                  moveSessionWithinGroup(
                    stateSnapshot,
                    activeKey,
                    decision.targetKey,
                    placeAfter
                  )
                )
              } else {
                // Join another group at the target member's slot.
                commitGroupedOrder(
                  addSessionToGroup(stateSnapshot, activeKey, decision.groupId, {
                    targetMemberKey: decision.targetKey,
                    placeAfter,
                  })
                )
              }
              return
            }
            // An ungrouped row: reorder among ungrouped rows; a session
            // still in a group leaves it first.
            if (decision.targetKey !== null) {
              commitGroupedOrder(
                moveUngroupedSession(stateSnapshot, activeKey, decision.targetKey, placeAfter)
              )
            }
            return
          }
        }
        return
      }

      // Indices come from the frozen order — the order the user actually saw
      // and aimed at — not the live order, which may have churned mid-drag.
      // They are looked up by id in the logical (unreversed) order: moving
      // `active` to `over`'s slot there is the same move as in the reversed
      // on-screen order, so the bottom anchor needs no translation.
      const oldIndex = displaySessions.findIndex((s) => s.id === active.id)
      const newIndex = displaySessions.findIndex((s) => s.id === overId)
      if (oldIndex === -1 || newIndex === -1) {
        return
      }

      const reorderedVisible = displaySessions.map((s) => getSessionOrderKey(s))
      const [removed] = reorderedVisible.splice(oldIndex, 1)
      reorderedVisible.splice(newIndex, 0, removed)

      const fullOrder = sortedSessions.map((s) => getSessionOrderKey(s))
      const visibleSet = new Set(reorderedVisible)
      let visibleIndex = 0
      const newOrder = fullOrder.map((id) => {
        if (!visibleSet.has(id)) return id
        const nextId = reorderedVisible[visibleIndex]
        visibleIndex += 1
        return nextId
      })

      // Switch to manual mode and update the order. This branch runs only
      // when the grouped path did not — either group-free manual mode, or a
      // status/created sort that still has groups. Existing member keys are
      // filtered out of the flat sequence (they render nested under their
      // group) and the groups themselves are preserved untouched — including
      // their position entries: the flat sequence is session keys only, so
      // any group id it dropped is re-appended (mirroring the sync-boundary
      // migration's repair) or the grouped renderer would render no header
      // for it and every member session would vanish from the sidebar.
      if (sessionSortMode !== 'manual') {
        setSessionSortMode('manual')
      }
      const memberKeys = new Set(manualSessionOrder.groups.flatMap((group) => group.members))
      const presentIds = new Set(newOrder)
      const missingGroupIds = manualSessionOrder.groups
        .map((group) => group.id)
        .filter((id) => !presentIds.has(id))
      setManualSessionOrder({
        version: 2,
        order: [...newOrder.filter((id) => !memberKeys.has(id)), ...missingGroupIds],
        groups: manualSessionOrder.groups,
      })
    },
    [
      dragStateSnapshot,
      displaySessions,
      groupedItems,
      manualGroupsExist,
      manualSessionOrder,
      sortedSessions,
      sessionSortMode,
      setSessionSortMode,
      setManualSessionOrder,
    ]
  )

  const handleDragCancel = useCallback(() => {
    setActiveId(null)
    setOverId(null)
    setDragOrderSnapshot(null)
    setDragStateSnapshot(null)
    lastNonActiveOverIdRef.current = null
  }, [])

  const handleCreateGroup = useCallback(() => {
    const next = createGroup(manualSessionOrder, 'New group')
    setManualSessionOrder(next)
    if (next === manualSessionOrder) {
      // Group cap reached: nothing was created, so don't scroll.
      return
    }
    // New groups render at the end of the order, below every session
    // card — on long boards the click otherwise looks like a no-op. Bring the
    // fresh header into view. Under the bottom anchor the whole sequence
    // renders in reverse, so the logical-last group is DOM-first.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const headers = document.querySelectorAll('[data-testid="session-group-header"]')
        const target = isBottom ? headers[0] : headers[headers.length - 1]
        target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
  }, [manualSessionOrder, setManualSessionOrder, isBottom])

  const handleToggleGroup = useCallback((groupId: string) => {
    setManualSessionOrder(toggleGroupCollapsed(manualSessionOrder, groupId))
  }, [manualSessionOrder, setManualSessionOrder])

  const handleRenameGroup = useCallback((groupId: string, label: string) => {
    setManualSessionOrder(renameGroup(manualSessionOrder, groupId, label))
  }, [manualSessionOrder, setManualSessionOrder])

  const handleDeleteGroup = useCallback((groupId: string) => {
    setManualSessionOrder(deleteGroup(manualSessionOrder, groupId))
  }, [manualSessionOrder, setManualSessionOrder])

  // Sessions to animate in, from either a real arrival or a filter change
  // revealing them; the grouped sections share this with the flat list.
  const animatedNewIds = useMemo(
    () => new Set([...newlyActiveIds, ...newlyFilteredInIds]),
    [newlyActiveIds, newlyFilteredInIds]
  )

  useEffect(() => {
    if (!activeId && !overId) return
    const currentIds = new Set(filteredSessions.map((s) => s.id))
    // Manual drop-target ids (group headers, empty slots) are never session
    // ids: exempt them or this cleanup would null the header drag's active
    // state one frame in — re-enabling mid-gesture scroll-to-selection and
    // new-row bounce, and dead-poing the over state on every header/slot
    // hover.
    if (activeId && !isManualDropTargetId(activeId) && !currentIds.has(activeId)) {
      setActiveId(null)
      setDragOrderSnapshot(null)
    }
    if (overId && !isManualDropTargetId(overId) && !currentIds.has(overId)) {
      setOverId(null)
    }
  }, [filteredSessions, activeId, overId])

  const handleRename = (sessionId: string, newName: string) => {
    onRename(sessionId, newName)
    setEditingSessionId(null)
  }

  const filterBar = (
    <div
      key="filter-bar"
      className={`session-toolbar sticky z-10 flex h-[40px] items-center gap-2 bg-elevated px-3 ${
        // shrink-0: under bottom the bar is a flex item of the scroll column
        isBottom ? 'bottom-0 shrink-0 border-t border-border' : 'top-0 border-b border-border'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 [@media(pointer:coarse)]:gap-[22px]">
        <SessionFilterButton
          open={openListMenu === 'filter'}
          onOpenChange={(open) => setOpenListMenu(open ? 'filter' : null)}
          projects={uniqueProjects}
          selectedProjects={projectFilters}
          onSelectProjects={setProjectFilters}
          hosts={uniqueHosts}
          selectedHosts={hostFilters}
          onSelectHosts={setHostFilters}
          hostStatuses={hostStatuses}
          showHosts={showHostInfo}
          hasHiddenPermissions={hiddenPermissionCount > 0}
          placement={isBottom ? 'up' : 'down'}
        />
        <SessionSortButton
          showAnchorControl={showAnchorControl}
          open={openListMenu === 'sort'}
          onOpenChange={(open) => setOpenListMenu(open ? 'sort' : null)}
          placement={isBottom ? 'up' : 'down'}
        />
      </div>
      {filterBarControls}
    </div>
  )

  const displayPrefs = { showSessionIdPrefix, showProjectName, showLastUserMessage }

  const activeSection = loading ? (
    <div className="space-y-1 p-2">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="h-14 animate-pulse rounded bg-surface"
        />
      ))}
    </div>
  ) : (
    <>
      <div className="flex items-center justify-between px-3 py-2 text-xs font-medium uppercase tracking-wider text-muted">
        <span>Active</span>
        <div className="flex items-center gap-2">
          {sessionSortMode === 'manual' && (
            <button
              type="button"
              onClick={handleCreateGroup}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium normal-case tracking-normal text-accent hover:bg-hover"
              title="New session group"
            >
              <PlusIcon width={ICON_SIZE.default} height={ICON_SIZE.default} />
              Group
            </button>
          )}
          {filteredSessions.length === 0 && onNewSession && (
            <button
              type="button"
              onClick={onNewSession}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium normal-case tracking-normal text-accent hover:bg-hover"
              title={`Start a new session (${modDisplay}N)`}
            >
              <PlusIcon width={ICON_SIZE.default} height={ICON_SIZE.default} />
              New session
            </button>
          )}
          <motion.span
            className="w-8 text-right text-xs"
            animate={activeCounterBump && !prefersReducedMotion ? { scale: [1, 1.3, 1] } : {}}
            transition={{ duration: 0.3 }}
            onAnimationComplete={clearActiveCounterBump}
          >
            {filteredSessions.length}
          </motion.span>
        </div>
      </div>
      {groupedItems && (
        <SessionGroupSections
          anchor={anchor}
          items={groupedItems}
          prefersReducedMotion={prefersReducedMotion}
          useSafariLayoutFallback={useSafariLayoutFallback}
          exitDuration={EXIT_DURATION}
          newIds={animatedNewIds}
          suppressEpoch={suppressEpoch}
          selectedSessionId={selectedSessionId}
          editingSessionId={editingSessionId}
          sensors={sensors}
          activeId={activeId}
          overId={overId}
          lastNonActiveOverIdRef={lastNonActiveOverIdRef}
          remoteAllowControl={remoteAllowControl}
          coarsePointer={coarsePointer}
          showSessionIdPrefix={showSessionIdPrefix}
          showProjectName={showProjectName}
          showLastUserMessage={showLastUserMessage}
          showHostInfo={showHostInfo}
          onSelect={onSelect}
          onStartEdit={setEditingSessionId}
          onCancelEdit={() => setEditingSessionId(null)}
          onRename={handleRename}
          onHibernate={onHibernate}
          onKill={onKill}
          onDuplicate={onDuplicate}
          onToggleGroup={handleToggleGroup}
          onRenameGroup={handleRenameGroup}
          onDeleteGroup={handleDeleteGroup}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        />
      )}
      {!groupedItems && filteredSessions.length > 0 && (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext
            items={sortableItems}
            strategy={verticalListSortingStrategy}
          >
            <div key={filterKey}>
              {/* sync (not popLayout): without per-row layout animation,
                  popLayout would overlap an exiting row with the sibling
                  snapping into its place */}
              <AnimatePresence initial={false} mode="sync">
                {visualSessions.map((session, index) => {
                  const isTrulyNew = newlyActiveIds.has(session.id)
                  const isFilteredIn = newlyFilteredInIds.has(session.id)
                  const flags = sessionControlFlags(session, remoteAllowControl)
                  const canControl = flags.canControl
                  const canHibernate = Boolean(onHibernate && flags.canHibernate)
                  // Drop indicator position, from on-screen (visual) indices
                  const activeIndex = activeId
                    ? visualSessions.findIndex((s) => s.id === activeId)
                    : -1
                  // Over the dragged row's own rect counts as the last
                  // real target — keeps the indicator from blinking off.
                  const effectiveOverId =
                    overId && overId !== activeId
                      ? overId
                      : overId === activeId
                        ? lastNonActiveOverIdRef.current
                        : null
                  const isOver = effectiveOverId === session.id
                  const showDropIndicator = isOver ? (activeIndex > index ? 'above' : 'below') : null
                  // Show bounce for both new and filter-in, but delay only for truly new.
                  // Suppressed mid-drag: a bounce would fight the dnd-kit displacement transform.
                  const isNew = (isTrulyNew || isFilteredIn) && !activeId
                  return (
                    <SortableSessionItem
                      key={session.id}
                      session={session}
                      isNew={isNew}
                      exitDuration={EXIT_DURATION}
                      prefersReducedMotion={prefersReducedMotion}
                      useSafariLayoutFallback={useSafariLayoutFallback}
                      isSelected={session.id === selectedSessionId}
                      isEditing={session.id === editingSessionId}
                      {...displayPrefs}
                      showHostInfo={showHostInfo}
                      dropIndicator={showDropIndicator}
                      dragViaHandle={coarsePointer}
                      onSelect={() => onSelect(session.id)}
                      onStartEdit={canControl ? () => setEditingSessionId(session.id) : undefined}
                      onCancelEdit={() => setEditingSessionId(null)}
                      onRename={(newName) => handleRename(session.id, newName)}
                      onHibernate={
                        canHibernate
                          ? () => onHibernate?.(session.agentSessionId!.trim())
                          : undefined
                      }
                      onKill={
                        onKill && canControl
                          ? () => onKill(session.id, 'session_list_context_menu')
                          : undefined
                      }
                      onDuplicate={onDuplicate && canControl ? () => onDuplicate(session.id) : undefined}
                    />
                  )
                })}
              </AnimatePresence>
            </div>
          </SortableContext>
        </DndContext>
      )}
    </>
  )

  const hibernatingSection = !loading && (
    <HibernatingSection
      anchor={anchor}
      sessions={filteredHibernatingSessions}
      selectedSessionId={selectedHibernatingSessionId}
      {...displayPrefs}
      onSelect={onSelectHibernating}
      onWake={onResume}
      onRename={handleRename}
      onMoveToHistory={onMoveToHistory}
    />
  )

  const historySection = (
    <HistorySection
      anchor={anchor}
      sessions={filteredHistorySessions}
      counterBump={historyCounterBump}
      onCounterBumpComplete={clearHistoryCounterBump}
      prefersReducedMotion={prefersReducedMotion}
      {...displayPrefs}
      onResume={onResume}
      onPreview={setPreviewSession}
    />
  )

  return (
    <aside className="session-sidebar flex min-h-0 flex-1 flex-col border-r border-border bg-elevated">
      {error && (
        <div className="shrink-0 border-b border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}

      {isBottom && notice && <div className="shrink-0">{notice}</div>}

      {isBottom ? (
        // Mirrored: rows stack from the bottom edge (mt-auto spacer, not
        // justify-end, which would make overflow unreachable); scroll-pb-[40px]
        // keeps selected rows clear of the sticky bottom filter bar.
        // Native scroll anchoring would preserve a moving row during status
        // sorts, fighting useBottomPinnedScroll and disarming its bottom pin.
        <div
          ref={listScrollRef}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain scroll-pb-[40px] [overflow-anchor:none]"
        >
          <div ref={listContentRef} className="mt-auto shrink-0">
            {historySection}
            {hibernatingSection}
            {activeSection}
          </div>
          {filterBar}
        </div>
      ) : (
        // scroll-pt-[40px] keeps rows scrolled past the sticky h-10 filter bar
        <div
          ref={listScrollRef}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scroll-pt-[40px]"
        >
          {filterBar}
          {notice}
          {activeSection}
          {hibernatingSection}
          {historySection}
        </div>
      )}

      {previewSession && (
        <SessionPreviewModal
          session={previewSession}
          onClose={() => setPreviewSession(null)}
          onResume={(sessionId) => {
            setPreviewSession(null)
            onResume?.(sessionId)
          }}
        />
      )}
    </aside>
  )
}

export { formatRelativeTime }
