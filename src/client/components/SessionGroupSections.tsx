/**
 * Grouped manual-mode sections of the session sidebar, rendered in `order`
 * sequence. Rendered only in "Sort: Manual order" once at least one group
 * exists — status/created sorts and group-free manual orders keep
 * SessionList's original flat list.
 *
 * One SortableContext spans the flat visible sequence (buildSequence):
 * session rows and group headers are sibling sortable items, so dnd-kit's
 * index math is uniform across kinds and a group header can be dragged to
 * any position — above the ungrouped rows, below them, or between them.
 * @dnd-kit/sortable 10.0.0 only displaces items when the active and over ids
 * are both in the sortable context (disableTransforms = over found && active
 * missing); with every row and header in one context that holds for every
 * drag, and SessionList branches on active.data.kind at drag-end so the two
 * drag kinds never cross. Header drags reorder display only (membership is
 * explicit in the v2 model, so repositioning a group never absorbs
 * sessions); sessions join or leave groups only by dropping into or out of
 * them. Empty regions keep plain useDroppable slots (headers, empty groups,
 * empty ungrouped span) for "join that group" — they are not sortable items
 * and never take part in the index math. SessionList owns the drag state and
 * the order mutations — the drag events are relayed to it.
 * Under the 'bottom' anchor the whole sequence renders in reverse, matching
 * the flat list's bottom anchor.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { AnimatePresence } from 'motion/react'
import {
  DndContext,
  closestCenter,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DragCancelEvent,
  useDroppable,
  type SensorDescriptor,
  type SensorOptions,
} from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { Session, SessionKillSource } from '@shared/types'
import { ChevronDownIcon, ChevronRightIcon, DeleteIcon, Edit05Icon } from './icons'
import { ICON_SIZE, ROW_ICON_BUTTON_CLASS } from './controlStyles'
import type { SidebarAnchor } from '../stores/settingsStore'
import { sessionControlFlags, SortableSessionItem } from './SessionRow'
import {
  groupEmptyDropId,
  groupHeaderDropId,
  isGroupMemberChunk,
  UNGROUPED_EMPTY_DROP_ID,
  type ManualSequenceItem,
} from './sessionGroups'

const CONFIRM_RESET_MS = 4000

/** The membership boundary box around each expanded group's member rows
 * (and around an empty expanded group's drop slot): a quiet inset panel —
 * the rows keep their full width inside it, so drag targets barely move. */
const GROUP_BOX_CLASS = 'mx-1 my-0.5 rounded-lg border border-border/60 py-0.5'

interface DisplayPrefs {
  showSessionIdPrefix: boolean
  showProjectName: boolean
  showLastUserMessage: boolean
}

interface SessionGroupSectionsProps extends DisplayPrefs {
  anchor: SidebarAnchor
  /** Visible rows/slots in order sequence (buildSequence output). */
  items: ManualSequenceItem<Session>[]
  showHostInfo: boolean
  prefersReducedMotion: boolean | null
  useSafariLayoutFallback: boolean
  exitDuration: number
  /** Sessions to animate in (newly created or newly filtered in). */
  newIds: Set<string>
  /** Non-zero for the brief window after a grouped drag commits: rows
   * relocated across chunks (the dragged row, or rows whose chunk a header
   * drag shifted) must not run exit animations, or their half-exited copies
   * linger in the old chunk forever — the drag-state re-renders land
   * mid-exit and reset the exiting copy's opacity, so the exit never
   * completes. The epoch is part of each row-run presence's key below, so
   * the commit render unmounts the old presences outright — and because
   * every commit bumps the epoch, back-to-back commits inside the window
   * still remount (a boolean would leave the second commit's relocations
   * exit-animating out of their old chunks). */
  suppressEpoch: number
  selectedSessionId: string | null
  editingSessionId: string | null
  sensors: SensorDescriptor<SensorOptions>[]
  activeId: string | null
  overId: string | null
  lastNonActiveOverIdRef: RefObject<string | null>
  remoteAllowControl: boolean
  coarsePointer: boolean
  onSelect: (sessionId: string) => void
  onStartEdit: (sessionId: string) => void
  onCancelEdit: () => void
  onRename: (sessionId: string, newName: string) => void
  onHibernate?: (sessionId: string) => void
  onKill?: (sessionId: string, source: SessionKillSource) => void
  onDuplicate?: (sessionId: string) => void
  onToggleGroup: (groupId: string) => void
  onRenameGroup: (groupId: string, label: string) => void
  onDeleteGroup: (groupId: string) => void
  onDragStart: (event: DragStartEvent) => void
  onDragOver: (event: DragOverEvent) => void
  onDragEnd: (event: DragEndEvent) => void
  onDragCancel: (event: DragCancelEvent) => void
}

const itemId = (item: ManualSequenceItem<Session>): string | null => {
  switch (item.kind) {
    case 'session':
      return item.session.id
    case 'group-header':
      return groupHeaderDropId(item.groupId)
    default:
      // Slots are plain droppables, not sortable items.
      return null
  }
}

export function SessionGroupSections({
  anchor,
  items,
  prefersReducedMotion,
  useSafariLayoutFallback,
  exitDuration,
  newIds,
  suppressEpoch,
  selectedSessionId,
  editingSessionId,
  sensors,
  activeId,
  overId,
  lastNonActiveOverIdRef,
  remoteAllowControl,
  coarsePointer,
  showSessionIdPrefix,
  showProjectName,
  showLastUserMessage,
  showHostInfo,
  onSelect,
  onStartEdit,
  onCancelEdit,
  onRename,
  onHibernate,
  onKill,
  onDuplicate,
  onToggleGroup,
  onRenameGroup,
  onDeleteGroup,
  onDragStart,
  onDragOver,
  onDragEnd,
  onDragCancel,
}: SessionGroupSectionsProps) {
  const isBottom = anchor === 'bottom'
  const effectiveOverId =
    overId && overId !== activeId
      ? overId
      : overId === activeId
        ? lastNonActiveOverIdRef.current
        : null

  // Under the bottom anchor rows draw in reverse (index 0 lowest); the whole
  // sequence mirrors at once — sections and rows alike, like the flat list.
  // Memoized so dnd-kit does not treat every render as "items changed" and
  // pin transitions off.
  const sequence = useMemo(
    () => (isBottom ? [...items].reverse() : items),
    [items, isBottom]
  )
  const sortableItems = useMemo(
    () =>
      sequence
        .map(itemId)
        .filter((id): id is string => id !== null),
    [sequence]
  )

  // Row runs get their own AnimatePresence each (one per region, exactly as
  // the per-region render used to): collapsing a group unmounts its whole
  // presence, so member rows leave instantly instead of animating an exit
  // under the collapsing header — the collapse behaviour is unchanged. Kills
  // and filter-outs inside a region still animate through it. Runs split on
  // the chunk id each session item carries (buildSequence): ungrouped runs
  // between headers, each group's members, and the trailing sessions that
  // are new to the state. Headers and slots are plain keyed siblings;
  // dnd-kit only sees the flat sortable ids.
  type Chunk =
    | { kind: 'rows'; key: string; rows: ManualSequenceItem<Session>[] }
    | { kind: 'single'; item: ManualSequenceItem<Session> }
  const chunks = useMemo(() => {
    const next: Chunk[] = []
    let rows: ManualSequenceItem<Session>[] = []
    let rowsKey: string | null = null
    const flush = () => {
      if (rows.length > 0 && rowsKey !== null) next.push({ kind: 'rows', key: rowsKey, rows })
      rows = []
    }
    for (const item of sequence) {
      if (item.kind === 'session') {
        if (item.chunk !== rowsKey) {
          flush()
          rowsKey = item.chunk
        }
        rows.push(item)
        continue
      }
      flush()
      rowsKey = null
      next.push({ kind: 'single', item })
    }
    flush()
    return next
  }, [sequence])

  // Drop-indicator direction per row: compare the dragged row's on-screen
  // position with the target's across the flattened visual sequence. Headers
  // share the sequence's index space; only session rows draw the indicator.
  const indicatorBySessionId = new Map<string, 'above' | 'below'>()
  {
    const sessionIds = sequence
      .filter((item): item is Extract<ManualSequenceItem<Session>, { kind: 'session' }> =>
        item.kind === 'session')
      .map((item) => item.session.id)
    const activeIndex = activeId ? sessionIds.indexOf(activeId) : -1
    const overIndex = effectiveOverId ? sessionIds.indexOf(effectiveOverId) : -1
    if (activeIndex !== -1 && overIndex !== -1 && activeIndex !== overIndex && effectiveOverId) {
      indicatorBySessionId.set(effectiveOverId, activeIndex > overIndex ? 'above' : 'below')
    }
  }

  const renderRow = (session: Session) => {
    const flags = sessionControlFlags(session, remoteAllowControl)
    const isNew = newIds.has(session.id) && !activeId
    return (
      <SortableSessionItem
        key={session.id}
        session={session}
        isNew={isNew}
        exitDuration={exitDuration}
        prefersReducedMotion={prefersReducedMotion}
        useSafariLayoutFallback={useSafariLayoutFallback}
        isSelected={session.id === selectedSessionId}
        isEditing={session.id === editingSessionId}
        showSessionIdPrefix={showSessionIdPrefix}
        showProjectName={showProjectName}
        showLastUserMessage={showLastUserMessage}
        showHostInfo={showHostInfo}
        dropIndicator={indicatorBySessionId.get(session.id) ?? null}
        dragViaHandle={coarsePointer}
        onSelect={() => onSelect(session.id)}
        onStartEdit={flags.canControl ? () => onStartEdit(session.id) : undefined}
        onCancelEdit={onCancelEdit}
        onRename={(newName) => onRename(session.id, newName)}
        onHibernate={
          flags.canHibernate && onHibernate
            ? () => onHibernate(session.agentSessionId!.trim())
            : undefined
        }
        onKill={
          onKill && flags.canControl
            ? () => onKill(session.id, 'session_list_context_menu')
            : undefined
        }
        onDuplicate={onDuplicate && flags.canControl ? () => onDuplicate(session.id) : undefined}
      />
    )
  }

  const renderItem = (item: ManualSequenceItem<Session>) => {
    switch (item.kind) {
      case 'session':
        return renderRow(item.session)
      case 'group-header':
        return (
          <ManualGroupHeader
            key={groupHeaderDropId(item.groupId)}
            groupId={item.groupId}
            label={item.label}
            collapsed={item.collapsed}
            sessionCount={item.sessionCount}
            isDropTarget={effectiveOverId === groupHeaderDropId(item.groupId)}
            onToggle={() => onToggleGroup(item.groupId)}
            onRenameCommit={(label) => onRenameGroup(item.groupId, label)}
            onDelete={() => onDeleteGroup(item.groupId)}
          />
        )
      case 'group-slot':
        return <GroupDropSlot key={groupEmptyDropId(item.groupId)} groupId={item.groupId} />
      case 'ungrouped-slot':
        return <UngroupedDropSlot key="ungrouped-slot" />
    }
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={onDragCancel}
    >
      {/* One flat sortable context: rows and headers are siblings, so the
          index space never splits and headers sort against the sequence they
          visually live in. Slots stay droppable-only. */}
      <SortableContext items={sortableItems} strategy={verticalListSortingStrategy}>
        {/* sync (not popLayout): without per-row layout animation, popLayout
            would overlap an exiting row with the sibling snapping into its
            place (same reason the flat list uses sync). The remount prefix on
            the presence keys: when a grouped drag commits, SessionList bumps
            suppressEpoch for one exitDuration — the key changes, so the old
            presences unmount outright in that same commit instead of keeping
            relocated rows alive as half-exited duplicates. */}
        {chunks.map((chunk) => {
          if (chunk.kind === 'rows') {
            const presence = (
              <AnimatePresence
                key={(suppressEpoch > 0 ? `s${suppressEpoch}:` : '') + chunk.key}
                initial={false}
                mode="sync"
              >
                {chunk.rows.map((item) => renderItem(item))}
              </AnimatePresence>
            )
            // Group member runs draw the membership boundary box; ungrouped
            // and trailing runs render bare. The wrapper is presentation
            // only — the presence key (and the commit-epoch remount) is
            // untouched, and dnd-kit measures the row nodes, not chunks.
            if (!isGroupMemberChunk(chunk.key)) return presence
            return (
              // `box:` prefix: the chunk key is the header drop id, which is
              // already the header sibling's key — reusing it verbatim here
              // would put two children with the same key in this list.
              <div
                key={`box:${chunk.key}`}
                data-testid="session-group-box"
                className={GROUP_BOX_CLASS}
              >
                {presence}
              </div>
            )
          }
          if (chunk.item.kind === 'group-slot') {
            // An expanded empty group: the box bounds its drop slot.
            return (
              <div
                key={groupEmptyDropId(chunk.item.groupId)}
                data-testid="session-group-box"
                className={GROUP_BOX_CLASS}
              >
                {renderItem(chunk.item)}
              </div>
            )
          }
          return renderItem(chunk.item)
        })}
      </SortableContext>
    </DndContext>
  )
}

/** Drop slot shown when the ungrouped span renders no rows: the target
 * that lets a session leave its group for the (empty) top span, and that
 * places a dragged group header at the very top of the list. */
function UngroupedDropSlot() {
  const { setNodeRef } = useDroppable({ id: UNGROUPED_EMPTY_DROP_ID })
  return (
    <div
      ref={setNodeRef}
      data-testid="ungrouped-drop-slot"
      className="mx-3 my-1 min-h-[12px] rounded border border-dashed border-border"
    />
  )
}

/** Drop slot inside an expanded, empty group: the visible target for
 * dragging a session in. Collapsed groups take drops on their header. */
function GroupDropSlot({ groupId }: { groupId: string }) {
  const { setNodeRef } = useDroppable({ id: groupEmptyDropId(groupId) })
  return (
    <div
      ref={setNodeRef}
      data-testid="group-drop-slot"
      className="mx-3 my-1 min-h-[12px] rounded border border-dashed border-border"
    />
  )
}

interface ManualGroupHeaderProps {
  groupId: string
  label: string
  collapsed: boolean
  sessionCount: number
  isDropTarget: boolean
  onToggle: () => void
  onRenameCommit: (label: string) => void
  onDelete: () => void
}

/**
 * Group header: chevron + label toggle collapse; rename and delete appear
 * only while expanded. Delete takes a second, confirming click (the same
 * pattern as PresetRow's delete); rename commits on Enter/blur like the
 * session rows' inline rename. The whole header is a drop target that
 * appends a dragged session to the group, and — via useSortable in the one
 * flat context — a draggable handle for relocating the group anywhere in
 * the sequence (kind: 'group-header'; SessionList branches on it so the two
 * drag kinds never cross). dnd-kit's default attributes supply role,
 * tabIndex and aria-roledescription="sortable", keeping keyboard activation
 * on par with the session rows.
 */
function ManualGroupHeader({
  groupId,
  label,
  collapsed,
  sessionCount,
  isDropTarget,
  onToggle,
  onRenameCommit,
  onDelete,
}: ManualGroupHeaderProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    isOver,
    isDragging,
    transform,
    transition,
  } = useSortable({
    id: groupHeaderDropId(groupId),
    data: { kind: 'group-header' },
  })
  // Same vertical pin as the session rows: a horizontally-tracking header
  // extends the scroller's overflow and lets wheel flicks drag it sideways.
  const dndTransform = CSS.Transform.toString(transform ? { ...transform, x: 0 } : transform)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(label)
  const [confirming, setConfirming] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  useEffect(() => {
    if (!confirming) return
    const timer = setTimeout(() => setConfirming(false), CONFIRM_RESET_MS)
    return () => clearTimeout(timer)
  }, [confirming])

  const startEdit = () => {
    setDraft(label)
    setEditing(true)
  }

  const submitEdit = () => {
    const trimmed = draft.trim()
    if (trimmed && trimmed !== label) {
      onRenameCommit(trimmed)
    }
    setEditing(false)
  }

  const handleDelete = () => {
    if (confirming) {
      onDelete()
      return
    }
    setConfirming(true)
  }

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      data-testid="session-group-header"
      data-group-id={groupId}
      style={{
        ...(dndTransform ? { transform: dndTransform } : {}),
        ...(transition ? { transition } : {}),
        zIndex: isDragging ? 10 : undefined,
        opacity: isDragging ? 0.9 : undefined,
      }}
      className={`flex cursor-grab items-center gap-1 px-2 pr-3 ${isOver || isDropTarget ? 'ring-1 ring-inset ring-accent/50' : ''}`}
    >
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          value={draft}
          aria-label={`Rename group ${label}`}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={submitEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              submitEdit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setDraft(label)
              setEditing(false)
            }
          }}
          // Without this, dragging to select text inside the input arms the
          // header's dnd-kit PointerSensor on the wrapper (same as the
          // session rows' rename inputs).
          onPointerDown={(e) => e.stopPropagation()}
          maxLength={64}
          className="my-1 min-w-0 flex-1 rounded border border-border bg-surface px-1.5 py-0.5 text-xs font-medium text-primary outline-none focus:border-accent"
        />
      ) : (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          className={`flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left text-xs font-medium hover:text-primary max-md:min-h-[44px] ${collapsed ? 'text-muted' : 'text-secondary'}`}
        >
          {collapsed ? (
            <ChevronRightIcon width={ICON_SIZE.default} height={ICON_SIZE.default} />
          ) : (
            <ChevronDownIcon width={ICON_SIZE.default} height={ICON_SIZE.default} />
          )}
          <span className="truncate">{label}</span>
        </button>
      )}
      {!editing && !collapsed && (
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={startEdit}
            aria-label={`Rename group ${label}`}
            className={ROW_ICON_BUTTON_CLASS}
          >
            <Edit05Icon width={ICON_SIZE.default} height={ICON_SIZE.default} />
          </button>
          <button
            type="button"
            onClick={handleDelete}
            onBlur={() => setConfirming(false)}
            aria-label={confirming ? `Confirm delete group ${label}` : `Delete group ${label}`}
            title={confirming ? 'Click again to delete' : undefined}
            className={confirming
              ? 'rounded px-1 text-xs text-danger hover:bg-danger/10'
              : ROW_ICON_BUTTON_CLASS}
          >
            {confirming ? 'Delete?' : <DeleteIcon width={ICON_SIZE.default} height={ICON_SIZE.default} />}
          </button>
        </div>
      )}
      <span className="w-8 shrink-0 text-right text-xs text-muted">{sessionCount}</span>
    </div>
  )
}
