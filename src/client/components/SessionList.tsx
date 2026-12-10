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
  assignSessionsToRegions,
  buildManualRegions,
  buildManualSequence,
  createManualGroup,
  deleteManualGroup,
  groupEmptyGroupId,
  groupHeaderDropId,
  groupHeaderGroupId,
  isGroupEntry,
  isManualDropTargetId,
  moveGroup,
  moveGroupToEntry,
  moveManualSession,
  pruneManualSessionOrder,
  renameManualGroup,
  resolveManualDrop,
  toggleManualGroupCollapsed,
  flatManualSessionOrder,
  UNGROUPED_EMPTY_DROP_ID,
  type ManualSessionEntry,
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
  const [dragEntriesSnapshot, setDragEntriesSnapshot] = useState<ManualSessionEntry[] | null>(null)
  const lastNonActiveOverIdRef = useRef<string | null>(null)
  // Grouped drags relocate rows across region chunks (the dragged row, and
  // rows whose positional membership a header drag shifts). Those rows must
  // unmount from their old chunk without an exit animation — the drag-state
  // re-renders land mid-exit, reset the exiting copy's opacity, and leave a
  // half-exited duplicate in the DOM forever. A short window after each
  // grouped commit disables row exits entirely.
  const [suppressRowExits, setSuppressRowExits] = useState(false)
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
  // entries drop out; group entries survive (empty groups are deleted
  // explicitly by the user).
  useEffect(() => {
    if (manualSessionOrder.length === 0) return
    const currentIds = new Set<string>()
    for (const session of sessions) {
      currentIds.add(getSessionOrderKey(session))
      currentIds.add(session.id)
    }
    for (const session of dormantSessions) {
      currentIds.add(session.sessionId)
    }
    const validOrder = pruneManualSessionOrder(manualSessionOrder, currentIds)
    if (validOrder !== manualSessionOrder) {
      setManualSessionOrder(validOrder)
    }
  }, [sessions, dormantSessions, manualSessionOrder, setManualSessionOrder])

  // Manual mode's flat order for sortSessions: ungrouped sessions first,
  // then each group's members — the visual order of the grouped sidebar.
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
      manualSessionOrder.some(isGroupEntry),
    [sessionSortMode, manualSessionOrder]
  )

  // While dragging, regions render from the entries snapshot captured at
  // drag start — same freeze rule as the flat list's row-order snapshot.
  const entriesForRender = dragEntriesSnapshot ?? manualSessionOrder
  const groupedRegions = useMemo(() => {
    if (!manualGroupsExist) return null
    const regions = buildManualRegions(entriesForRender)
    const ordered = sortSessions(filteredSessions, {
      mode: 'manual',
      direction: sessionSortDirection,
      manualOrder: flatManualSessionOrder(entriesForRender),
    })
    return assignSessionsToRegions(ordered, getSessionOrderKey, regions)
  }, [manualGroupsExist, entriesForRender, filteredSessions, sessionSortDirection])

  // The visible sequence in entries order: session rows and group headers as
  // siblings, rendered exactly where their entries sit in the array.
  const groupedItems = useMemo(
    () => (groupedRegions ? buildManualSequence(entriesForRender, groupedRegions, getSessionOrderKey) : null),
    [groupedRegions, entriesForRender]
  )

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
      setDragEntriesSnapshot(manualSessionOrder)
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
    if (id && id !== event.active.id) {
      lastNonActiveOverIdRef.current = id
    }
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      setActiveId(null)
      setOverId(null)
      setDragOrderSnapshot(null)
      const entriesSnapshot = dragEntriesSnapshot
      setDragEntriesSnapshot(null)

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

      // Every grouped commit below relocates rows across region chunks —
      // arm the exit-suppression window alongside the order write.
      const commitGroupedOrder = (next: ManualSessionEntry[]) => {
        setManualSessionOrder(next)
        setSuppressRowExits(true)
        if (suppressRowExitsTimerRef.current) clearTimeout(suppressRowExitsTimerRef.current)
        suppressRowExitsTimerRef.current = setTimeout(
          () => setSuppressRowExits(false),
          EXIT_DURATION + 50
        )
      }

      // Group-header drag: relocate the group's whole block, never sessions
      // (the reverse is true for session drags below — the kinds are
      // branched on active.data, never inferred from the target). Over
      // another header it reorders between groups; over a session row or a
      // slot it places the block at that entries position (top of list,
      // above/below a session, or after an empty group). Standard sortable
      // direction — dragging down past the target inserts after it, dragging
      // up inserts before it — computed against the frozen entries snapshot
      // and the logical (unreversed) sequence, the same lookup the flat list
      // performs, so the bottom anchor needs no translation.
      if (active.data?.current?.kind === 'group-header') {
        const groupId = groupHeaderGroupId(active.id as string)
        if (!entriesSnapshot || !groupId) {
          return
        }
        const targetGroupId = groupHeaderGroupId(overId)
        if (targetGroupId) {
          if (targetGroupId === groupId) {
            return
          }
          const groupIds = buildManualRegions(entriesSnapshot).groups.map((group) => group.id)
          const fromIndex = groupIds.indexOf(groupId)
          const toIndex = groupIds.indexOf(targetGroupId)
          if (fromIndex !== -1 && toIndex !== -1) {
            commitGroupedOrder(
              moveGroup(entriesSnapshot, groupId, {
                targetGroupId,
                placeAfter: fromIndex < toIndex,
              })
            )
          }
          return
        }
        if (overId === UNGROUPED_EMPTY_DROP_ID) {
          // The top-of-list slot: the block becomes the first entries span.
          commitGroupedOrder(
            moveGroupToEntry(entriesSnapshot, groupId, { anchorKey: null, placeAfter: false })
          )
          return
        }
        const slotGroupId = groupEmptyGroupId(overId)
        if (slotGroupId) {
          // The slot renders at the end of that group's member block.
          if (slotGroupId !== groupId) {
            commitGroupedOrder(
              moveGroup(entriesSnapshot, groupId, { targetGroupId: slotGroupId, placeAfter: true })
            )
          }
          return
        }
        // A session row: anchor the block at that row's entry. The rows'
        // logical order is the rendered sequence — groupedItems is frozen
        // with the snapshot during the drag.
        const orderKeyOf = (rowId: string): string => {
          const session = sortedSessions.find((s) => s.id === rowId)
          return session ? getSessionOrderKey(session) : rowId
        }
        const logicalIds = (groupedItems ?? []).flatMap((item) =>
          item.kind === 'session'
            ? [item.session.id]
            : item.kind === 'group-header'
              ? [groupHeaderDropId(item.groupId)]
              : []
        )
        const fromIndex = logicalIds.indexOf(active.id as string)
        const toIndex = logicalIds.indexOf(overId)
        commitGroupedOrder(
          moveGroupToEntry(entriesSnapshot, groupId, {
            anchorKey: orderKeyOf(overId),
            placeAfter: fromIndex !== -1 && toIndex !== -1 && fromIndex < toIndex,
          })
        )
        return
      }

      // Grouped manual mode: resolve the drop against the frozen entries —
      // the regions the user actually saw — and commit the move there. This
      // also covers a drag started in status/created mode while groups
      // exist: the drop switches to manual (as it always has) and the
      // session lands in the region of the row it was dropped on.
      if (entriesSnapshot && manualGroupsExist) {
        const regions = buildManualRegions(entriesSnapshot)
        const orderKeyOf = (rowId: string): string => {
          if (isManualDropTargetId(rowId)) return rowId
          const session = sortedSessions.find((s) => s.id === rowId)
          return session ? getSessionOrderKey(session) : rowId
        }
        const decision = resolveManualDrop(regions, orderKeyOf(overId))
        if (decision) {
          const activeSession = sortedSessions.find((s) => s.id === active.id)
          const activeKey = activeSession
            ? getSessionOrderKey(activeSession)
            : (active.id as string)
          // Match the drop indicator's direction for sessions crossing into
          // a region they are not a member of: compare the rows' positions
          // in the rendered (frozen) sequence — entries order, with sessions
          // new to the order array after every entry.
          const renderedKeys = (groupedItems ?? []).flatMap((item) =>
            item.kind === 'session' ? [getSessionOrderKey(item.session)] : []
          )
          const renderedActive = renderedKeys.indexOf(activeKey)
          const renderedOver = decision.overSessionId
            ? renderedKeys.indexOf(decision.overSessionId)
            : -1
          commitGroupedOrder(
            moveManualSession(entriesSnapshot, {
              activeId: activeKey,
              targetGroupId: decision.targetGroupId,
              overSessionId: decision.overSessionId,
              placeAfter: renderedActive !== -1 && renderedOver !== -1 && renderedActive < renderedOver,
            })
          )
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

      // Switch to manual mode and update order. This branch runs only when
      // the order holds no groups (the grouped path returns above), so the
      // entry mapping cannot clobber any group structure.
      if (sessionSortMode !== 'manual') {
        setSessionSortMode('manual')
      }
      setManualSessionOrder(newOrder.map((id) => ({ type: 'session', id })))
    },
    [
      dragEntriesSnapshot,
      displaySessions,
      groupedItems,
      manualGroupsExist,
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
    setDragEntriesSnapshot(null)
    lastNonActiveOverIdRef.current = null
  }, [])

  const handleCreateGroup = useCallback(() => {
    setManualSessionOrder(createManualGroup(manualSessionOrder, 'New group'))
    // New groups render at the end of the entries list, below every session
    // card — on long boards the click otherwise looks like a no-op. Bring the
    // fresh header into view.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const headers = document.querySelectorAll('[data-testid="session-group-header"]')
        headers[headers.length - 1]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
  }, [manualSessionOrder, setManualSessionOrder])

  const handleToggleGroup = useCallback((groupId: string) => {
    setManualSessionOrder(toggleManualGroupCollapsed(manualSessionOrder, groupId))
  }, [manualSessionOrder, setManualSessionOrder])

  const handleRenameGroup = useCallback((groupId: string, label: string) => {
    setManualSessionOrder(renameManualGroup(manualSessionOrder, groupId, label))
  }, [manualSessionOrder, setManualSessionOrder])

  const handleDeleteGroup = useCallback((groupId: string) => {
    setManualSessionOrder(deleteManualGroup(manualSessionOrder, groupId))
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
    if (activeId && !currentIds.has(activeId)) {
      setActiveId(null)
      setDragOrderSnapshot(null)
    }
    if (overId && !currentIds.has(overId)) {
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
          suppressRowExits={suppressRowExits}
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
      {!groupedRegions && filteredSessions.length > 0 && (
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
