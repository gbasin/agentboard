/**
 * Sidebar session rows: the dnd-kit sortable wrapper and the row itself.
 * Shared by SessionList's flat list and the grouped manual-mode sections
 * (SessionGroupSections), so selection, drag and context-menu behaviour
 * cannot drift between the two render paths.
 */
import { useState, useRef, useEffect, useCallback, forwardRef } from 'react'
import { motion } from 'motion/react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { Session } from '@shared/types'
import { formatRelativeTime } from '../utils/time'
import { getPathLeaf } from '../utils/sessionLabel'
import { getSessionIdShort } from '../utils/sessionId'
import { copyText } from '../utils/copyText'
import { composeSortableTransform } from '../utils/sortableTransform'
import { useSettingsStore } from '../stores/settingsStore'
import { getEffectiveModifier, getModifierDisplay } from '../utils/device'
import { useMenuViewportFit } from '../hooks/useMenuViewportFit'
import AgentIcon from './AgentIcon'
import SessionActivity from './SessionActivity'
import { Copy01Icon, Edit05Icon, File06Icon, HandIcon, Moon01Icon, XCloseIcon } from './icons'
import { ICON_SIZE, MOBILE_ROW_TARGET_CLASS } from './controlStyles'
import ProjectBadge from './ProjectBadge'
import HostBadge from './HostBadge'
import { PrChips } from './PrChips'

/** Status pill classes for the time/activity badge */
const statusPillClass: Record<Session['status'], string> = {
  working: 'session-working-status',
  waiting: 'text-muted',
  permission: 'bg-approval/10 text-approval',
  unknown: 'text-muted',
}

/**
 * Which row-level actions a session offers: remote sessions depend on the
 * server's control permission, and hibernating needs a local managed agent
 * conversation to wake.
 */
export function sessionControlFlags(
  session: Session,
  remoteAllowControl: boolean
): { isRemote: boolean; canControl: boolean; canHibernate: boolean } {
  const isRemote = session.remote === true
  const isManaged = session.source === 'managed'
  return {
    isRemote,
    canControl: !isRemote || (remoteAllowControl && isManaged),
    canHibernate: Boolean(!isRemote && isManaged && session.agentSessionId?.trim()),
  }
}

interface SortableSessionItemProps {
  session: Session
  isNew: boolean
  exitDuration: number
  prefersReducedMotion: boolean | null
  useSafariLayoutFallback: boolean
  isSelected: boolean
  isEditing: boolean
  showSessionIdPrefix: boolean
  showProjectName: boolean
  showLastUserMessage: boolean
  showHostInfo: boolean
  dropIndicator: 'above' | 'below' | null
  /** Coarse pointers only: drag activates from the card's handle so the row
   * body keeps native panning (dnd-kit listeners move onto the handle). */
  dragViaHandle: boolean
  onSelect: () => void
  onStartEdit?: () => void
  onCancelEdit: () => void
  onRename: (newName: string) => void
  onHibernate?: () => void
  onKill?: () => void
  onDuplicate?: () => void
}

export const SortableSessionItem = forwardRef<HTMLDivElement, SortableSessionItemProps>(function SortableSessionItem({
  session,
  isNew,
  exitDuration,
  prefersReducedMotion,
  useSafariLayoutFallback,
  isSelected,
  isEditing,
  showSessionIdPrefix,
  showProjectName,
  showLastUserMessage,
  showHostInfo,
  dropIndicator,
  dragViaHandle,
  onSelect,
  onStartEdit,
  onCancelEdit,
  onRename,
  onHibernate,
  onKill,
  onDuplicate,
}, ref) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: session.id,
    animateLayoutChanges: ({ isSorting, wasDragging }) => isSorting || wasDragging,
  })


  // Pin the drag transform to the vertical axis: a horizontally-tracking card
  // extends the scroller's scrollable overflow, which lets wheel flicks and
  // dnd-kit's edge auto-scroll drag the whole list sideways off the panel.
  const dndTransform = CSS.Transform.toString(
    transform ? { ...transform, x: 0 } : transform
  )
  const shouldApplyStyleTransform = Boolean(prefersReducedMotion && dndTransform)
  const style = {
    ...(shouldApplyStyleTransform ? { transform: dndTransform } : {}),
    // dnd-kit's transition only applies while sorting (or during the drop
    // settle) — the dragged node gets undefined so it tracks the pointer 1:1.
    // Without it, displaced siblings teleport instead of easing out of the way.
    ...(transition && !prefersReducedMotion ? { transition } : {}),
    zIndex: isDragging ? 10 : undefined,
    opacity: isDragging ? 0.9 : undefined,
  }

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node)
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref) {
        ref.current = node
      }
    },
    [setNodeRef, ref],
  )

  return (
    // Deliberately no framer `layout` prop: animated resorts slide rows through
    // each other, overlapping two sessions' text mid-flight (#159). Rows snap to
    // their new position; drag previews still animate via the dnd-kit transform.
    <motion.div
      ref={setRefs}
      data-session-id={session.id}
      style={{ ...style, overflow: 'hidden' }}
      className="relative"
      transformTemplate={(_, generatedTransform) =>
        composeSortableTransform({
          useSafariLayoutFallback,
          isDragging,
          dndTransform,
          generatedTransform,
        })
      }
      initial={
        prefersReducedMotion || !isNew
          ? false
          : useSafariLayoutFallback
            ? { opacity: 0 }
            : { opacity: 0, scale: 0.97 }
      }
      // height: 'auto' is load-bearing, not cosmetic. A session that re-enters
      // mid exit-collapse (kill rollback, flaky snapshot) cancels the exit; the
      // animate target then decides what happens to the half-collapsed inline
      // height. Without a height target, motion settles it as a fixed px and
      // overflow:hidden clips any later content growth (e.g. a last-user
      // message arriving on the next poll) mid-glyph.
      animate={
        prefersReducedMotion
          ? { opacity: 1 }
          : isNew
            ? useSafariLayoutFallback
              ? { opacity: 1, height: 'auto' }
              : { opacity: 1, scale: [1.02, 0.99, 1], height: 'auto' }
            : { opacity: 1, scale: 1, height: 'auto' }
      }
      exit={prefersReducedMotion
        ? { opacity: 0 }
        : useSafariLayoutFallback
          ? { opacity: 0, height: 0 }
          : { opacity: 0, height: 0, scale: 0.97 }}
      transition={
        prefersReducedMotion
          ? { duration: 0 }
          : useSafariLayoutFallback
            ? {
              opacity: { duration: exitDuration / 1000 },
              height: { duration: exitDuration / 1000, ease: 'easeOut' },
            }
            : {
              opacity: { duration: exitDuration / 1000 },
              scale: { duration: exitDuration / 1000, ease: [0.34, 1.56, 0.64, 1] },
              height: { duration: exitDuration / 1000, ease: 'easeOut' },
            }
      }
      {...attributes}
      {...(dragViaHandle ? {} : listeners)}
    >
      {/* Drop indicator line */}
      {dropIndicator === 'above' && (
        <div className="absolute -top-px left-3 right-3 h-0.5 border-t-2 border-dashed border-accent" />
      )}
      <SessionRow
        session={session}
        isSelected={isSelected}
        isEditing={isEditing}
        showSessionIdPrefix={showSessionIdPrefix}
        showProjectName={showProjectName}
        showLastUserMessage={showLastUserMessage}
        showHostInfo={showHostInfo}
        isDragging={isDragging}
        dragHandleListeners={dragViaHandle ? listeners : undefined}
        onSelect={onSelect}
        onStartEdit={onStartEdit}
        onCancelEdit={onCancelEdit}
        onRename={onRename}
        onHibernate={onHibernate}
        onKill={onKill}
        onDuplicate={onDuplicate}
      />
      {dropIndicator === 'below' && (
        <div className="absolute -bottom-px left-3 right-3 h-0.5 border-t-2 border-dashed border-accent" />
      )}
    </motion.div>
  )
})

SortableSessionItem.displayName = 'SortableSessionItem'

interface SessionRowProps {
  session: Session
  isSelected: boolean
  isEditing: boolean
  showSessionIdPrefix: boolean
  showProjectName: boolean
  showLastUserMessage: boolean
  showHostInfo: boolean
  isDragging?: boolean
  /** Present only on coarse pointers: the dnd-kit activator listeners move off
   * the card body onto the drag handle so the row can still pan natively. */
  dragHandleListeners?: NonNullable<ReturnType<typeof useSortable>['listeners']>
  onSelect: () => void
  onStartEdit?: () => void
  onCancelEdit: () => void
  onRename: (newName: string) => void
  onHibernate?: () => void
  onKill?: () => void
  onDuplicate?: () => void
}

function SessionRow({
  session,
  isSelected,
  isEditing,
  showSessionIdPrefix,
  showProjectName,
  showLastUserMessage,
  showHostInfo,
  isDragging = false,
  dragHandleListeners,
  onSelect,
  onStartEdit,
  onCancelEdit,
  onRename,
  onHibernate,
  onKill,
  onDuplicate,
}: SessionRowProps) {
  const shortcutModifier = useSettingsStore((state) => state.shortcutModifier)
  const modDisplay = getModifierDisplay(getEffectiveModifier(shortcutModifier))
  const lastActivity = formatRelativeTime(session.lastActivity)
  const inputRef = useRef<HTMLInputElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const displayName =
    session.agentSessionName?.trim() ||
    session.name?.trim() ||
    session.id
  const [editValue, setEditValue] = useState(displayName)
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const contextMenuPosition = useMenuViewportFit(contextMenuRef, contextMenu)
  const directoryLeaf = getPathLeaf(session.projectPath)
  const hostLabel = session.host?.trim()
  const needsInput = session.status === 'permission'
  const agentSessionId = session.agentSessionId?.trim()
  const sessionIdPrefix =
    showSessionIdPrefix && agentSessionId
      ? getSessionIdShort(agentSessionId)
      : ''
  const showDirectory = showProjectName && Boolean(directoryLeaf)
  const showHostBadge = showHostInfo && Boolean(hostLabel)
  const showMessage = showLastUserMessage && Boolean(session.lastUserMessage)

  // Track previous status for transition animation
  const prevStatusRef = useRef<Session['status']>(session.status)
  const [isPulsingComplete, setIsPulsingComplete] = useState(false)

  useEffect(() => {
    const prevStatus = prevStatusRef.current
    const currentStatus = session.status

    // Detect transition from working → waiting (not permission, which needs immediate attention)
    if (prevStatus === 'working' && currentStatus === 'waiting') {
      setIsPulsingComplete(true)
      // Don't update ref yet - will update when animation ends
    } else {
      prevStatusRef.current = currentStatus
    }
  }, [session.status])

  const handlePulseAnimationEnd = () => {
    setIsPulsingComplete(false)
    prevStatusRef.current = session.status
  }

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [isEditing])

  useEffect(() => {
    setEditValue(displayName)
  }, [displayName])

  const handleSubmit = () => {
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== displayName) {
      onRename(trimmed)
    } else {
      onCancelEdit()
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleSubmit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setEditValue(displayName)
      onCancelEdit()
    }
  }

  const touchStartPos = useRef<{ x: number; y: number } | null>(null)

  const handleTouchStart = (e: React.TouchEvent) => {
    if (isDragging) return
    // A touch on the drag handle starts a dnd-kit drag — don't also arm the
    // long-press context menu under the same gesture.
    const touchTarget = e.target as HTMLElement | null
    if (
      typeof touchTarget?.closest === 'function' &&
      touchTarget.closest('[data-testid="drag-handle"]')
    )
      return
    const touch = e.touches[0]
    touchStartPos.current = { x: touch.clientX, y: touch.clientY }
    longPressTimer.current = setTimeout(() => {
      if (touchStartPos.current) {
        setContextMenu(touchStartPos.current)
      }
    }, 500)
  }

  const handleTouchEnd = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  // Close context menu on click outside or escape
  useEffect(() => {
    if (!contextMenu) return

    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null)
      }
    }

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('touchstart', handleClickOutside)
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('touchstart', handleClickOutside)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [contextMenu])

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ x: e.clientX, y: e.clientY })
  }

  return (
    <div
      className={`session-row group cursor-pointer select-none pl-1 pr-3 py-2 ${MOBILE_ROW_TARGET_CLASS} ${isSelected ? 'selected' : ''} ${isDragging ? 'cursor-grabbing shadow-lg ring-1 ring-accent/30 bg-elevated' : 'cursor-grab'}`}
      role="button"
      aria-pressed={isSelected}
      tabIndex={0}
      data-testid="session-card"
      data-session-id={session.id}
      onClick={isDragging ? undefined : onSelect}
      onKeyDown={(e) => {
        // Only the card's own keys select it. Keys aimed at nested controls
        // (PR chips, the "+N" strip and its portaled chips, the rename
        // input) bubble here too; selecting on them would start a terminal
        // attach whose focusAfterAttach then yanks focus out of that control.
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') onSelect()
      }}
      onContextMenu={handleContextMenu}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      <SessionActivity
        session={session}
        statusClassName={needsInput
          ? `ml-1 flex shrink-0 items-center justify-center rounded-full px-1.5 py-0.5 ${statusPillClass[session.status]} pulse-approval`
          : `ml-1 shrink-0 rounded-full px-1.5 py-0.5 text-right text-xs tabular-nums ${statusPillClass[session.status]}${isPulsingComplete ? ' pulse-complete' : ''}`}
        onAnimationEnd={handlePulseAnimationEnd}
        statusContent={needsInput
          ? <HandIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} aria-label="Needs input" />
          : lastActivity}
      >
        {(counter, status) => (
          <div className="flex items-start gap-[6px] pl-0.5">
            <div data-testid="session-agent-column" className={`flex w-[28px] shrink-0 flex-col items-center gap-1 pt-[3px] ${session.activity?.total ? 'min-h-[44px]' : ''}`}>
              {dragHandleListeners ? (
                // On coarse pointers the icon doubles as the drag handle.
                // touch-action:none keeps the browser from claiming the pan for
                // scrolling, which would pointercancel the drag at activation;
                // the padding widens the hit target without growing the icon.
                <span
                  {...dragHandleListeners}
                  data-testid="drag-handle"
                  aria-label="Drag to reorder"
                  style={{ touchAction: 'none' }}
                  className="-my-1 -ml-1 flex items-center py-1 pl-1 cursor-grab"
                >
                  <AgentIcon
                    agentType={session.agentType}
                    command={session.command}
                    sessionName={session.name}
                    className="h-3.5 w-3.5 shrink-0 text-muted"
                  />
                </span>
              ) : (
                <AgentIcon
                  agentType={session.agentType}
                  command={session.command}
                  sessionName={session.name}
                  className="h-3.5 w-3.5 shrink-0 text-muted"
                />
              )}
              {counter}
            </div>
            <div className="session-details flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex items-center gap-2">
                {isEditing ? (
                  <input
                    ref={inputRef}
                    type="text"
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onBlur={handleSubmit}
                    onKeyDown={handleKeyDown}
                    onClick={(e) => e.stopPropagation()}
                    // Without this, dragging to select text inside the input arms
                    // the row's dnd-kit PointerSensor on the wrapper.
                    onPointerDown={(e) => e.stopPropagation()}
                    className="min-w-0 flex-1 rounded border border-border bg-surface px-1.5 py-0.5 text-sm font-medium text-primary outline-none focus:border-accent"
                  />
                ) : (
                  <span className="session-name min-w-0 flex-1 truncate text-primary">
                    {displayName}
                  </span>
                )}
                {sessionIdPrefix && (
                  <span
                    className="shrink-0 text-[11px] font-mono text-muted"
                    title={agentSessionId}
                  >
                    {sessionIdPrefix}
                  </span>
                )}
                {status}
              </div>
              {/* Project metadata and preview occupy their own stable lines. */}
              {(showDirectory || showHostBadge) && (
                <div className="session-metadata">
                  {showHostBadge && <HostBadge name={hostLabel!} />}
                  {showDirectory && (
                    <ProjectBadge name={directoryLeaf!} fullPath={session.projectPath} />
                  )}
                </div>
              )}
              {showMessage && (
                <span className="session-preview">
                  {session.lastUserMessage!.length > 200
                    ? session.lastUserMessage!.slice(0, 200) + '…'
                    : session.lastUserMessage}
                </span>
              )}

              {/* PR context stays below the preview. */}
              {session.prs && session.prs.length > 0 && (
                <PrChips prs={session.prs} className="font-mono" />
              )}
            </div>
          </div>
        )}
      </SessionActivity>

      {/* Context menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="fixed z-50 min-w-[160px] rounded-md border border-border bg-elevated shadow-lg py-1"
          style={contextMenuPosition ?? undefined}
          role="menu"
        >
          {onStartEdit && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                setContextMenu(null)
                onStartEdit()
              }}
              className="w-full px-3 py-2 text-left text-sm text-secondary hover:bg-hover hover:text-primary flex items-center gap-2"
              role="menuitem"
            >
              <Edit05Icon width={ICON_SIZE.default} height={ICON_SIZE.default} />
              Rename
            </button>
          )}
          {onDuplicate && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                setContextMenu(null)
                onDuplicate()
              }}
              className="w-full px-3 py-2 text-left text-sm text-secondary hover:bg-hover hover:text-primary flex items-center gap-2"
              role="menuitem"
              title="Create a copy in a new tmux window"
            >
              <Copy01Icon width={ICON_SIZE.default} height={ICON_SIZE.default} />
              Duplicate
            </button>
          )}
          {onHibernate && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                setContextMenu(null)
                onHibernate()
              }}
              className="w-full px-3 py-2 text-left text-sm text-secondary hover:bg-hover hover:text-primary flex items-center gap-2"
              role="menuitem"
              title="Close the live window and keep this session ready to wake"
            >
              <Moon01Icon width={ICON_SIZE.default} height={ICON_SIZE.default} />
              Hibernate
            </button>
          )}
          {session.logFilePath && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                setContextMenu(null)
                if (session.logFilePath) {
                  copyText(session.logFilePath)
                }
              }}
              className="w-full px-3 py-2 text-left text-sm text-secondary hover:bg-hover hover:text-primary flex items-center gap-2"
              role="menuitem"
              title={session.logFilePath}
            >
              <File06Icon width={ICON_SIZE.default} height={ICON_SIZE.default} />
              Copy Log Path
            </button>
          )}
          {onKill && (
            <>
              <div className="my-1 border-t border-border" />
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  setContextMenu(null)
                  onKill()
                }}
                className="w-full px-3 py-2 text-left text-sm text-danger hover:bg-danger/10 flex items-center gap-2"
                role="menuitem"
              >
                <XCloseIcon width={ICON_SIZE.default} height={ICON_SIZE.default} />
                Kill Session
                {isSelected && <kbd className="ml-auto pl-3 text-xs font-mono">{modDisplay}X</kbd>}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
