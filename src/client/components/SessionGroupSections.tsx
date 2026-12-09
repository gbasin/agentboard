/**
 * Grouped manual-mode sections of the session sidebar: the ungrouped region
 * followed by one collapsible named group per group entry. Rendered only in
 * "Sort: Manual order" once at least one group exists — status/created sorts
 * and group-free manual orders keep SessionList's original flat list.
 *
 * One DndContext spans every region; each region is its own SortableContext
 * so rows move within and across regions, and group headers plus empty
 * region slots accept drops ("append to that region"). SessionList owns the
 * drag state and the order mutations — the drag events are relayed to it.
 * Under the 'bottom' anchor each region's rows render in reverse and the
 * section sequence mirrors, matching the flat list's bottom anchor.
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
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
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import type { Session, SessionKillSource } from '@shared/types'
import { ChevronDownIcon, ChevronRightIcon, DeleteIcon, Edit05Icon } from './icons'
import { ICON_SIZE, ROW_ICON_BUTTON_CLASS } from './controlStyles'
import type { SidebarAnchor } from '../stores/settingsStore'
import { sessionControlFlags, SortableSessionItem } from './SessionRow'
import {
  assignSessionsToRegions,
  groupEmptyDropId,
  groupHeaderDropId,
  UNGROUPED_EMPTY_DROP_ID,
} from './sessionGroups'

const CONFIRM_RESET_MS = 4000

interface DisplayPrefs {
  showSessionIdPrefix: boolean
  showProjectName: boolean
  showLastUserMessage: boolean
}

interface SessionGroupSectionsProps extends DisplayPrefs {
  anchor: SidebarAnchor
  regions: ReturnType<typeof assignSessionsToRegions<Session>>
  showHostInfo: boolean
  prefersReducedMotion: boolean | null
  useSafariLayoutFallback: boolean
  exitDuration: number
  /** Sessions to animate in (newly created or newly filtered in). */
  newIds: Set<string>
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

export function SessionGroupSections({
  anchor,
  regions,
  prefersReducedMotion,
  useSafariLayoutFallback,
  exitDuration,
  newIds,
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

  const visual = <T,>(rows: T[]): T[] => (isBottom ? [...rows].reverse() : rows)

  // Drop-indicator direction per row: compare the dragged row's on-screen
  // position with the target's across the flattened visual sequence. The
  // flat list compares indices within one array; regions need the union.
  const indicatorBySessionId = new Map<string, 'above' | 'below'>()
  {
    const flat: string[] = [
      ...visual(regions.ungrouped).map((session) => session.id),
      ...regions.groups.flatMap((group) => visual(group.sessions).map((session) => session.id)),
    ]
    const activeIndex = activeId ? flat.indexOf(activeId) : -1
    const overIndex = effectiveOverId ? flat.indexOf(effectiveOverId) : -1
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
          flags.canHibernate
            ? () => onHibernate?.(session.agentSessionId!.trim())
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

  const regionRows = (sessions: Session[]) => (
    <SortableContext
      items={visual(sessions).map((session) => session.id)}
      strategy={verticalListSortingStrategy}
    >
      {/* sync (not popLayout): without per-row layout animation, popLayout
          would overlap an exiting row with the sibling snapping into its
          place (same reason the flat list uses sync). */}
      <AnimatePresence initial={false} mode="sync">
        {visual(sessions).map((session) => renderRow(session))}
      </AnimatePresence>
    </SortableContext>
  )

  const ungroupedBlock = (
    <div key="ungrouped">
      {regionRows(regions.ungrouped)}
      {regions.ungrouped.length === 0 && <UngroupedDropSlot />}
    </div>
  )

  const groupBlocks = regions.groups.map((group) => (
    <div key={group.id}>
      <ManualGroupHeader
        groupId={group.id}
        label={group.label}
        collapsed={group.collapsed}
        sessionCount={group.sessions.length}
        isDropTarget={effectiveOverId === groupHeaderDropId(group.id)}
        onToggle={() => onToggleGroup(group.id)}
        onRenameCommit={(label) => onRenameGroup(group.id, label)}
        onDelete={() => onDeleteGroup(group.id)}
      />
      {group.collapsed
        ? null
        : group.sessions.length > 0
          ? regionRows(group.sessions)
          : <GroupDropSlot groupId={group.id} />}
    </div>
  ))

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={onDragCancel}
    >
      {isBottom ? [...groupBlocks, ungroupedBlock].reverse() : [ungroupedBlock, ...groupBlocks]}
    </DndContext>
  )
}

/** Drop slot shown when the ungrouped region renders no rows: the target
 * that lets a session leave its group for the (empty) top region. */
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
 * appends a dragged session to the group.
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
  const { setNodeRef, isOver } = useDroppable({ id: groupHeaderDropId(groupId) })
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
      data-testid="session-group-header"
      data-group-id={groupId}
      className={`flex items-center gap-1 px-2 pr-3 ${isOver || isDropTarget ? 'ring-1 ring-inset ring-accent/50' : ''}`}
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
