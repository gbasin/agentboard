import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { ICON_SIZE } from './controlStyles'
import { ChevronRightIcon } from './icons'

type QuickKeyRowProps = Pick<ComponentPropsWithoutRef<'div'>,
  'children' | 'onTouchStartCapture' | 'onTouchMoveCapture' | 'onTouchCancel'>

// The hints share the scroll row's grid cell. Keeping this wrapper unpositioned
// lets the arrow popup keep using the enclosing terminal controls as its anchor.
export default function QuickKeyRow(props: QuickKeyRowProps) {
  const rowRef = useRef<HTMLDivElement>(null)
  const [showLeft, setShowLeft] = useState(false)
  const [showRight, setShowRight] = useState(false)

  useEffect(() => {
    const row = rowRef.current
    const first = row?.firstElementChild
    const last = row?.lastElementChild
    if (!row || !first || !last || typeof IntersectionObserver === 'undefined') return

    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === first) setShowLeft(entry.intersectionRatio < 1)
        if (entry.target === last) setShowRight(entry.intersectionRatio < 1)
      }
    }, { root: row, threshold: 1 })
    observer.observe(first)
    observer.observe(last)
    return () => observer.disconnect()
  }, [])

  return (
    <div className="grid min-w-0">
      <div {...props} ref={rowRef} className="terminal-quick-key-row col-start-1 row-start-1 grid min-w-0 grid-flow-col auto-cols-[48px] items-center gap-[4px] overflow-x-auto scrollbar-none" />
      {showLeft && (
        <div aria-hidden="true" className="terminal-quick-key-hint-left pointer-events-none col-start-1 row-start-1 z-10 flex items-center justify-self-start -ml-1 bg-gradient-to-r from-elevated from-55% to-transparent text-secondary">
          <ChevronRightIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} strokeWidth={2.5} className="rotate-180" />
        </div>
      )}
      {showRight && (
        <div aria-hidden="true" className="terminal-quick-key-hint-right pointer-events-none col-start-1 row-start-1 z-10 flex items-center justify-self-end -mr-1 bg-gradient-to-l from-elevated from-55% to-transparent text-secondary">
          <ChevronRightIcon width={ICON_SIZE.pill} height={ICON_SIZE.pill} strokeWidth={2.5} />
        </div>
      )}
    </div>
  )
}
