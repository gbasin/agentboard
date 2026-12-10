import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import TestRenderer, { act } from 'react-test-renderer'
import type { AgentSession, Session } from '@shared/types'
import SessionList from '../components/SessionList'
import { useSettingsStore } from '../stores/settingsStore'
import { useSessionStore } from '../stores/sessionStore'

const globalAny = globalThis as typeof globalThis & {
  setTimeout?: typeof setTimeout
  clearTimeout?: typeof clearTimeout
  setInterval?: typeof setInterval
  clearInterval?: typeof clearInterval
  window?: Window & typeof globalThis
  document?: Document
}

const originalSetTimeout = globalAny.setTimeout
const originalClearTimeout = globalAny.clearTimeout
const originalSetInterval = globalAny.setInterval
const originalClearInterval = globalAny.clearInterval
const originalWindow = globalAny.window
const originalDocument = globalAny.document

const baseSession: Session = {
  id: 'session-1',
  name: 'alpha',
  tmuxWindow: 'agentboard:1',
  projectPath: '/tmp/alpha',
  status: 'working',
  lastActivity: '2024-01-01T00:00:00.000Z',
  createdAt: '2024-01-01T00:00:00.000Z',
  source: 'managed',
}

function makeSession(overrides: Partial<Session>): Session {
  return { ...baseSession, ...overrides }
}

function makeAgentSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    sessionId: 'hibernating-1',
    logFilePath: '/tmp/hibernating-1.jsonl',
    projectPath: '/tmp/alpha',
    agentType: 'claude',
    displayName: 'alpha-hibernating',
    createdAt: '2024-01-01T00:00:00.000Z',
    lastActivityAt: '2024-01-01T00:00:00.000Z',
    isActive: false,
    isHibernating: true,
    ...overrides,
  }
}

// The window/document stubs live in beforeAll/afterAll, NOT beforeEach:
// rendering SessionList schedules async framer-motion frame callbacks that
// can fire between tests, and a per-test restore would put back
// originalWindow — which is undefined whenever no earlier test file in this
// process registered a DOM (order varies with readdir; Linux CI hits it) —
// crashing the frame callback on window.innerWidth between tests.
beforeAll(() => {
  globalAny.window = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
  } as unknown as Window & typeof globalThis

  globalAny.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Document
})

afterAll(async () => {
  // Drain pending framer-motion frame callbacks while the stub window is
  // still in place; only then hand the globals back.
  await new Promise((resolve) => originalSetTimeout?.(resolve, 64))
  globalAny.window = originalWindow
  globalAny.document = originalDocument
})

beforeEach(() => {
  useSettingsStore.setState({
    sessionSortMode: 'created',
    sessionSortDirection: 'desc',
    showProjectName: true,
    showLastUserMessage: true,
    showSessionIdPrefix: false,
    projectFilters: [],
    hostFilters: [],
  })

  useSessionStore.setState({
    exitingSessions: new Map(),
  })
})

afterEach(() => {
  globalAny.setTimeout = originalSetTimeout
  globalAny.clearTimeout = originalClearTimeout
  globalAny.setInterval = originalSetInterval
  globalAny.clearInterval = originalClearInterval
  useSettingsStore.setState({
    sessionSortMode: 'created',
    sessionSortDirection: 'desc',
    showProjectName: true,
    showLastUserMessage: true,
    showSessionIdPrefix: false,
    projectFilters: [],
    hostFilters: [],
  })
  useSessionStore.setState({
    exitingSessions: new Map(),
  })
})

describe('SessionList component', () => {
  test('orders sessions by status and selects on click', () => {
    useSettingsStore.setState({
      sessionSortMode: 'status',
      sessionSortDirection: 'desc',
    })

    const sessions = [
      makeSession({
        id: 'waiting-old',
        status: 'waiting',
        lastActivity: '2024-01-01T00:00:00.000Z',
      }),
      makeSession({
        id: 'unknown',
        status: 'unknown',
        lastActivity: '2024-01-05T00:00:00.000Z',
      }),
      makeSession({
        id: 'permission',
        status: 'permission',
        lastActivity: '2024-01-04T00:00:00.000Z',
      }),
      makeSession({
        id: 'working',
        status: 'working',
        lastActivity: '2024-01-02T00:00:00.000Z',
      }),
      makeSession({
        id: 'waiting-new',
        status: 'waiting',
        lastActivity: '2024-01-03T00:00:00.000Z',
      }),
    ]

    const selected: string[] = []

    const renderer = TestRenderer.create(
      <SessionList
        sessions={sessions}
        selectedSessionId={null}
        loading={false}
        error={null}
        onSelect={(sessionId) => selected.push(sessionId)}
        onRename={() => {}}
      />
    )

    const cards = renderer.root.findAllByProps({
      'data-testid': 'session-card',
    })

    expect(cards.map((card) => card.props['data-session-id'])).toEqual([
      'permission',
      'unknown',
      'waiting-new',
      'working',
      'waiting-old',
    ])

    act(() => {
      cards[0].props.onClick()
    })

    expect(selected).toEqual(['permission'])

    act(() => {
      renderer.unmount()
    })
  })

  test('keys from nested controls do not select the card', () => {
    const selected: string[] = []
    const renderer = TestRenderer.create(
      <SessionList
        sessions={[makeSession({ id: 'only' })]}
        selectedSessionId={null}
        loading={false}
        error={null}
        onSelect={(sessionId) => selected.push(sessionId)}
        onRename={() => {}}
      />
    )
    const card = renderer.root.findByProps({ 'data-testid': 'session-card' })
    const self = {}
    const nested = {}

    act(() => {
      // Bubbled from a PR chip / "+N" button inside the card.
      card.props.onKeyDown({ key: 'Enter', target: nested, currentTarget: self })
      card.props.onKeyDown({ key: ' ', target: nested, currentTarget: self })
    })
    expect(selected).toEqual([])

    act(() => {
      card.props.onKeyDown({ key: 'Enter', target: self, currentTarget: self })
    })
    expect(selected).toEqual(['only'])

    act(() => {
      renderer.unmount()
    })
  })

  test('shows context menu on long press and renames via menu', () => {
    globalAny.setTimeout = ((callback: () => void, delay?: number) => {
      if (delay === 500) {
        callback()
      }
      return 1 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalAny.clearTimeout = (() => {}) as typeof clearTimeout

    const renameCalls: Array<{ id: string; name: string }> = []

    const renderer = TestRenderer.create(
      <SessionList
        sessions={[baseSession]}
        selectedSessionId={null}
        loading={false}
        error={null}
        onSelect={() => {}}
        onRename={(sessionId, newName) => {
          renameCalls.push({ id: sessionId, name: newName })
        }}
      />
    )

    const card = renderer.root.findByProps({ 'data-testid': 'session-card' })

    // Simulate long press with touch event including coordinates
    act(() => {
      card.props.onTouchStart({ touches: [{ clientX: 100, clientY: 200 }] })
    })

    // Context menu should appear
    const contextMenu = renderer.root.findByProps({ role: 'menu' })
    expect(contextMenu).toBeTruthy()

    // Find and click the Rename button in context menu
    const renameButton = contextMenu.findAllByProps({ role: 'menuitem' })[0]
    act(() => {
      renameButton.props.onClick({ stopPropagation: () => {} })
    })

    // Now the input should appear for renaming
    const input = renderer.root.findByType('input')

    act(() => {
      input.props.onChange({ target: { value: '  Beta  ' } })
    })

    act(() => {
      input.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
    })

    expect(renameCalls).toEqual([{ id: 'session-1', name: 'Beta' }])

    act(() => {
      renderer.unmount()
    })
  })

  test('renders hibernating subsection and selects hibernating sessions', () => {
    const selectedHibernating: string[] = []
    const renameCalls: Array<{ id: string; name: string }> = []
    const hibernatingSession = makeAgentSession({ sessionId: 'hibernating-42' })

    const renderer = TestRenderer.create(
      <SessionList
        sessions={[baseSession]}
        hibernatingSessions={[hibernatingSession]}
        historySessions={[]}
        selectedSessionId={null}
        selectedHibernatingSessionId={hibernatingSession.sessionId}
        loading={false}
        error={null}
        onSelect={() => {}}
        onSelectHibernating={(sessionId) => selectedHibernating.push(sessionId)}
        onRename={(sessionId, newName) => {
          renameCalls.push({ id: sessionId, name: newName })
        }}
      />
    )

    const html = JSON.stringify(renderer.toJSON())
    expect(html).toContain('Hibernating')
    expect(html).toContain('alpha-hibernating')

    const hibernatingButton = renderer.root.findByProps({
      'data-testid': 'hibernating-session-card',
    })

    act(() => {
      hibernatingButton.props.onClick()
    })

    expect(selectedHibernating).toEqual([hibernatingSession.sessionId])

    act(() => {
      hibernatingButton.props.onContextMenu({
        preventDefault: () => {},
        stopPropagation: () => {},
        clientX: 10,
        clientY: 20,
      })
    })

    const contextMenu = renderer.root.findByProps({ role: 'menu' })
    const renameButton = contextMenu
      .findAllByProps({ role: 'menuitem' })
      .find((button) => {
        const children = Array.isArray(button.props.children)
          ? button.props.children
          : [button.props.children]
        return children.some((child) => child === 'Rename')
      })
    if (!renameButton) {
      throw new Error('Expected Hibernating rename button')
    }

    act(() => {
      renameButton.props.onClick({ stopPropagation: () => {} })
    })

    const input = renderer.root.findByType('input')
    act(() => {
      input.props.onChange({ target: { value: '  renamed-hibernate  ' } })
    })
    act(() => {
      input.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
    })

    expect(renameCalls).toEqual([
      { id: hibernatingSession.sessionId, name: 'renamed-hibernate' },
    ])

    act(() => {
      renderer.unmount()
    })
  })

  test('cancels rename on escape after opening via context menu', () => {
    globalAny.setTimeout = ((callback: () => void, delay?: number) => {
      if (delay === 500) {
        callback()
      }
      return 1 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalAny.clearTimeout = (() => {}) as typeof clearTimeout

    const renameCalls: Array<{ id: string; name: string }> = []

    const renderer = TestRenderer.create(
      <SessionList
        sessions={[baseSession]}
        selectedSessionId={null}
        loading={false}
        error={null}
        onSelect={() => {}}
        onRename={(sessionId, newName) => {
          renameCalls.push({ id: sessionId, name: newName })
        }}
      />
    )

    const card = renderer.root.findByProps({ 'data-testid': 'session-card' })

    // Simulate long press with touch event including coordinates
    act(() => {
      card.props.onTouchStart({ touches: [{ clientX: 100, clientY: 200 }] })
    })

    // Find and click the Rename button in context menu
    const contextMenu = renderer.root.findByProps({ role: 'menu' })
    const renameButton = contextMenu.findAllByProps({ role: 'menuitem' })[0]
    act(() => {
      renameButton.props.onClick({ stopPropagation: () => {} })
    })

    const input = renderer.root.findByType('input')

    act(() => {
      input.props.onChange({ target: { value: '  Gamma  ' } })
    })

    act(() => {
      input.props.onKeyDown({ key: 'Escape', preventDefault: () => {} })
    })

    expect(renameCalls).toEqual([])
    expect(() => renderer.root.findByType('input')).toThrow()

    act(() => {
      renderer.unmount()
    })
  })

  test('refresh interval registers and clears on unmount', () => {
    const intervals: Array<{ id: number; delay: number }> = []
    const cleared: number[] = []

    globalAny.setInterval = ((callback: () => void, delay?: number) => {
      const id = 42
      intervals.push({ id, delay: delay ?? 0 })
      return id as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    globalAny.clearInterval = ((id: number) => {
      cleared.push(id)
    }) as typeof clearInterval

    let renderer!: TestRenderer.ReactTestRenderer

    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={[baseSession]}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })

    expect(intervals).toEqual([{ id: 42, delay: 30000 }])

    act(() => {
      renderer.unmount()
    })

    expect(cleared).toEqual([42])
  })
})

describe('SessionList manual session groups', () => {
  const groupEntries = [
    { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
    { type: 'session', id: 's2' },
    { type: 'session', id: 's3' },
  ] as const

  type ManualOrder = ReturnType<typeof useSettingsStore.getState>['manualSessionOrder']

  function renderGrouped(entries: readonly unknown[] = groupEntries) {
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: entries as ManualOrder,
    })
    const sessions = [
      makeSession({ id: 's1', name: 'free' }),
      makeSession({ id: 's2', name: 'first' }),
      makeSession({ id: 's3', name: 'second' }),
    ]
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={sessions}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    return renderer
  }

  const rowIds = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root
      .findAllByProps({ 'data-testid': 'session-card' })
      .map((card) => card.props['data-session-id'])

  // The single DndContext relaying drag events to SessionList.
  const dndOf = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root.find(
      (n) => typeof n.props.onDragEnd === 'function' && typeof n.props.onDragStart === 'function'
    )

  afterEach(() => {
    useSettingsStore.setState({ manualSessionOrder: [] })
  })

  test('renders the ungrouped region then named collapsible groups', () => {
    const renderer = renderGrouped()
    const header = renderer.root.findByProps({ 'data-testid': 'session-group-header' })
    expect(header.props['data-group-id']).toBe('grp-1')

    // Rows keep their region order: the entry-backed ungrouped span is
    // empty, so the group renders on top; s1 is new to the order and trails.
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('the new-group button appears only in manual mode', () => {
    useSettingsStore.setState({ sessionSortMode: 'status' })
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={[makeSession({ id: 's1' })]}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    expect(renderer.root.findAllByProps({ title: 'New session group' })).toHaveLength(0)
    act(() => renderer.unmount())

    const manual = renderGrouped([])
    const createButton = manual.root.findByProps({ title: 'New session group' })
    act(() => createButton.props.onClick())
    const order = useSettingsStore.getState().manualSessionOrder
    expect(order).toHaveLength(1)
    expect(order[0]?.type).toBe('group')
    const group = order[0] as { type: 'group'; label: string; collapsed: boolean }
    expect(group.label).toBe('New group')
    expect(group.collapsed).toBe(false)
    act(() => manual.unmount())
  })

  test('clicking the header toggles collapse and hides the group rows', () => {
    const renderer = renderGrouped()
    const toggle = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-expanded'] === true
    )
    act(() => toggle.props.onClick())
    const order = useSettingsStore.getState().manualSessionOrder
    expect(order[0]).toEqual({ type: 'group', id: 'grp-1', label: 'Work', collapsed: true })
    // Collapsed: the rows no longer render.
    expect(rowIds(renderer)).toEqual(['s1'])
    act(() => renderer.unmount())
  })

  test('rename commits on Enter and writes the trimmed label', () => {
    const renderer = renderGrouped()
    act(() => {
      renderer.root.findByProps({ 'aria-label': 'Rename group Work' }).props.onClick()
    })
    const input = renderer.root.findByProps({ 'aria-label': 'Rename group Work' })
    expect(input.type).toBe('input')
    act(() => {
      input.props.onChange({ target: { value: '  Deep work ' } })
    })
    act(() => {
      input.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
    })
    const order = useSettingsStore.getState().manualSessionOrder
    expect(order[0]).toEqual({ type: 'group', id: 'grp-1', label: 'Deep work', collapsed: false })
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('rename escapes without writing', () => {
    const renderer = renderGrouped()
    act(() => {
      renderer.root.findByProps({ 'aria-label': 'Rename group Work' }).props.onClick()
    })
    const input = renderer.root.findByProps({ 'aria-label': 'Rename group Work' })
    act(() => {
      input.props.onChange({ target: { value: 'nope' } })
    })
    act(() => {
      input.props.onKeyDown({ key: 'Escape', preventDefault: () => {} })
    })
    const order = useSettingsStore.getState().manualSessionOrder
    expect(order[0]).toEqual({ type: 'group', id: 'grp-1', label: 'Work', collapsed: false })
    act(() => renderer.unmount())
  })

  test('delete takes a confirming second click and releases the members', () => {
    const renderer = renderGrouped()
    const deleteButton = () => renderer.root.findByProps({ 'aria-label': 'Delete group Work' })
    act(() => deleteButton().props.onClick())
    expect(useSettingsStore.getState().manualSessionOrder).toHaveLength(3)
    const confirm = renderer.root.findByProps({ 'aria-label': 'Confirm delete group Work' })
    act(() => confirm.props.onClick())
    const order = useSettingsStore.getState().manualSessionOrder
    expect(order).toEqual([
      { type: 'session', id: 's2' },
      { type: 'session', id: 's3' },
    ])
    // Members survived as ungrouped rows.
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('a drag from ungrouped onto a group row moves the session into the group', () => {
    const renderer = renderGrouped()
    const dnd = () =>
      renderer.root.find(
        (n) => typeof n.props.onDragEnd === 'function' && typeof n.props.onDragStart === 'function'
      )
    act(() => {
      dnd().props.onDragStart({ active: { id: 's1' } })
    })
    act(() => {
      dnd().props.onDragOver({ active: { id: 's1' }, over: { id: 's3' } })
    })
    act(() => {
      dnd().props.onDragEnd({ active: { id: 's1' }, over: { id: 's3' } })
    })
    // s1 is new to the order and renders below s3, so dragging up onto s3
    // takes the slot above it (the same move the flat list makes).
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
      { type: 'session', id: 's1' },
      { type: 'session', id: 's3' },
    ])
    // The rendered sequence must match the committed entries exactly — no
    // stale copy of s1 in its old chunk, no duplicates.
    const rows = rowIds(renderer)
    expect(rows).toEqual(['s2', 's1', 's3'])
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a drag onto a group header re-renders the exact entries sequence (live repro)', () => {
    // Live QA board shape: every visible session is entry-backed, the drag
    // moves the FIRST ungrouped row into the group, and the DOM previously
    // kept a half-exited duplicate of it in the old span forever.
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: [
        { type: 'session', id: 's2' },
        { type: 'session', id: 's3' },
        { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      ] as ManualOrder,
    })
    const sessions = [
      makeSession({ id: 's2', name: 'first' }),
      makeSession({ id: 's3', name: 'second' }),
    ]
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={sessions}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    expect(rowIds(renderer)).toEqual(['s2', 's3'])
    const dnd = () =>
      renderer.root.find(
        (n) => typeof n.props.onDragEnd === 'function' && typeof n.props.onDragStart === 'function'
      )
    act(() => {
      dnd().props.onDragStart({ active: { id: 's2' } })
    })
    act(() => {
      dnd().props.onDragEnd({
        active: { id: 's2' },
        over: { id: 'manual-group-header:grp-1' },
      })
    })
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'session', id: 's3' },
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
    ])
    const rows = rowIds(renderer)
    expect(rows).toEqual(['s3', 's2'])
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a drag onto a collapsed group header appends without expanding', () => {
    const renderer = renderGrouped([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: true },
      { type: 'session', id: 's2' },
    ])
    const dnd = () =>
      renderer.root.find(
        (n) => typeof n.props.onDragEnd === 'function' && typeof n.props.onDragStart === 'function'
      )
    act(() => {
      dnd().props.onDragStart({ active: { id: 's1' } })
    })
    act(() => {
      dnd().props.onDragEnd({
        active: { id: 's1' },
        over: { id: 'manual-group-header:grp-1' },
      })
    })
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: true },
      { type: 'session', id: 's2' },
      { type: 'session', id: 's1' },
    ])
    act(() => renderer.unmount())
  })

  test('an empty group renders a drop slot and a drag onto it appends', () => {
    const renderer = renderGrouped([{ type: 'group', id: 'grp-1', label: 'Work', collapsed: false }])
    expect(renderer.root.findAllByProps({ 'data-testid': 'group-drop-slot' })).toHaveLength(1)
    const dnd = () =>
      renderer.root.find(
        (n) => typeof n.props.onDragEnd === 'function' && typeof n.props.onDragStart === 'function'
      )
    act(() => {
      dnd().props.onDragStart({ active: { id: 's1' } })
    })
    act(() => {
      dnd().props.onDragEnd({
        active: { id: 's1' },
        over: { id: 'manual-group-empty:grp-1' },
      })
    })
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's1' },
    ])
    act(() => renderer.unmount())
  })

  test('sessions absent from the order render at the end of the sequence', () => {
    const renderer = renderGrouped([
      { type: 'session', id: 's2' },
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's3' },
    ])
    // s1 is new to the order: after every entry, at the very end.
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('dragging a header onto another header reorders groups with their members', () => {
    const renderer = renderGrouped([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: true },
      { type: 'session', id: 's3' },
    ])
    // useSortable's default attributes expose the sortable roledescription
    // for keyboard support, same as the session rows.
    const headers = renderer.root.findAllByProps({ 'data-testid': 'session-group-header' })
    expect(headers.map((node) => node.props['data-group-id'])).toEqual(['grp-1', 'grp-2'])
    expect(headers[0].props['aria-roledescription']).toBe('sortable')

    const dnd = dndOf(renderer)
    const headerDrag = { data: { current: { kind: 'group-header' } } }
    act(() => {
      dnd.props.onDragStart({ active: { id: 'manual-group-header:grp-2', ...headerDrag } })
    })
    act(() => {
      dnd.props.onDragEnd({
        active: { id: 'manual-group-header:grp-2', ...headerDrag },
        over: { id: 'manual-group-header:grp-1' },
      })
    })
    // grp-2's entry moved with its member block; the collapsed flag traveled.
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: true },
      { type: 'session', id: 's3' },
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
    ])
    act(() => renderer.unmount())
  })

  test('a header drag onto a session row places the block at that entries slot', () => {
    const renderer = renderGrouped([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      { type: 'session', id: 's3' },
    ])
    const dnd = dndOf(renderer)
    const headerDrag = { data: { current: { kind: 'group-header' } } }
    act(() => {
      dnd.props.onDragStart({ active: { id: 'manual-group-header:grp-1', ...headerDrag } })
    })
    // Dragging down past s3 inserts grp-1's block after it.
    act(() => {
      dnd.props.onDragEnd({
        active: { id: 'manual-group-header:grp-1', ...headerDrag },
        over: { id: 's3' },
      })
    })
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      { type: 'session', id: 's3' },
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
    ])
    act(() => renderer.unmount())
  })

  test('a header drag onto a session row absent from the order relocates the block', () => {
    // The live QA board's shape: the order holds only group entries, so
    // every visible session row is unknown to it and trails the headers.
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: [
        { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
        { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      ] as ManualOrder,
    })
    const sessions = [
      makeSession({ id: 'DMA-Spoofer:@7', name: 'spoofer' }),
      makeSession({ id: 'AC-RnD:@2', name: 'rnd' }),
    ]
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={sessions}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    const dnd = () =>
      renderer.root.find(
        (n) => typeof n.props.onDragEnd === 'function' && typeof n.props.onDragStart === 'function'
      )
    const headerDrag = { data: { current: { kind: 'group-header' } } }
    act(() => {
      dnd().props.onDragStart({ active: { id: 'manual-group-header:grp-1', ...headerDrag } })
    })
    // Both rows render after every entry, so the header sits above them and
    // the downward drag lands the block at the very end — directly above
    // the trailing rows, below grp-2.
    act(() => {
      dnd().props.onDragEnd({
        active: { id: 'manual-group-header:grp-1', ...headerDrag },
        over: { id: 'DMA-Spoofer:@7' },
      })
    })
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
    ])
    act(() => renderer.unmount())
  })

  test('a header drag onto the ungrouped slot moves the block to the top', () => {
    // No ungrouped sessions: the empty-span slot renders above the first header.
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: [
        { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
        { type: 'session', id: 's2' },
        { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
        { type: 'session', id: 's3' },
      ] as ManualOrder,
    })
    const sessions = [
      makeSession({ id: 's2', name: 'first' }),
      makeSession({ id: 's3', name: 'second' }),
    ]
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={sessions}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    expect(renderer.root.findAllByProps({ 'data-testid': 'ungrouped-drop-slot' })).toHaveLength(1)
    const dnd = dndOf(renderer)
    const headerDrag = { data: { current: { kind: 'group-header' } } }
    act(() => {
      dnd.props.onDragStart({ active: { id: 'manual-group-header:grp-2', ...headerDrag } })
    })
    act(() => {
      dnd.props.onDragEnd({
        active: { id: 'manual-group-header:grp-2', ...headerDrag },
        over: { id: 'manual-ungrouped-empty' },
      })
    })
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      { type: 'session', id: 's3' },
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
    ])
    act(() => renderer.unmount())
  })

  test('a group entry before every session renders the section above the rows', () => {
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: [
        { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
        { type: 'session', id: 's2' },
        { type: 'session', id: 's3' },
      ] as ManualOrder,
    })
    const sessions = [
      makeSession({ id: 's2', name: 'first' }),
      makeSession({ id: 's3', name: 'second' }),
    ]
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={sessions}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    const sequence = renderer.root
      .findAll(
        (node) =>
          node.props['data-testid'] === 'session-group-header' ||
          node.props['data-testid'] === 'session-card' ||
          node.props['data-testid'] === 'ungrouped-drop-slot'
      )
      .map((node) => node.props['data-testid'])
    // Empty ungrouped span first (drop slot), then the group section with
    // its members underneath.
    expect(sequence).toEqual([
      'ungrouped-drop-slot',
      'session-group-header',
      'session-card',
      'session-card',
    ])
    act(() => renderer.unmount())
  })

  test('a header drag between another group members interleaves the sections', () => {
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: [
        { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
        { type: 'session', id: 's2' },
        { type: 'session', id: 's3' },
        { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
        { type: 'session', id: 's4' },
      ] as ManualOrder,
    })
    const sessions = [
      makeSession({ id: 's2', name: 'first' }),
      makeSession({ id: 's3', name: 'second' }),
      makeSession({ id: 's4', name: 'third' }),
    ]
    let renderer!: TestRenderer.ReactTestRenderer
    act(() => {
      renderer = TestRenderer.create(
        <SessionList
          sessions={sessions}
          selectedSessionId={null}
          loading={false}
          error={null}
          onSelect={() => {}}
          onRename={() => {}}
        />
      )
    })
    const dnd = dndOf(renderer)
    const headerDrag = { data: { current: { kind: 'group-header' } } }
    act(() => {
      dnd.props.onDragStart({ active: { id: 'manual-group-header:grp-2', ...headerDrag } })
    })
    // Dragging up onto s3 inserts the grp-2 block above s3's entry: the
    // section lands between Work's members, and s3 joins Play (membership
    // follows position).
    act(() => {
      dnd.props.onDragEnd({
        active: { id: 'manual-group-header:grp-2', ...headerDrag },
        over: { id: 's3' },
      })
    })
    const order = useSettingsStore.getState().manualSessionOrder
    expect(order.map((entry) => entry.id)).toEqual(['grp-1', 's2', 'grp-2', 's4', 's3'])
    // The rendered sequence matches the committed entries right away — the
    // relocated rows leave their old chunks without exit ghosts.
    const sequence = renderer.root
      .findAll(
        (node) =>
          node.props['data-testid'] === 'session-group-header' ||
          node.props['data-testid'] === 'session-card'
      )
      .map((node) =>
        node.props['data-testid'] === 'session-group-header'
          ? `header:${node.props['data-group-id']}`
          : `row:${node.props['data-session-id']}`
      )
    expect(sequence).toEqual([
      'header:grp-1',
      'row:s2',
      'header:grp-2',
      'row:s4',
      'row:s3',
    ])
    const rows = sequence.filter((entry) => entry.startsWith('row:'))
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a session drag onto a header never reorders the groups', () => {
    const renderer = renderGrouped([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      { type: 'session', id: 's3' },
    ])
    const dnd = dndOf(renderer)
    act(() => {
      dnd.props.onDragStart({ active: { id: 's1' } })
    })
    act(() => {
      dnd.props.onDragEnd({
        active: { id: 's1' },
        over: { id: 'manual-group-header:grp-2' },
      })
    })
    // The session moved into grp-2 (append); the groups themselves kept
    // their order — the session path is untouched by header sorting.
    expect(useSettingsStore.getState().manualSessionOrder).toEqual([
      { type: 'group', id: 'grp-1', label: 'Work', collapsed: false },
      { type: 'session', id: 's2' },
      { type: 'group', id: 'grp-2', label: 'Play', collapsed: false },
      { type: 'session', id: 's3' },
      { type: 'session', id: 's1' },
    ])
    act(() => renderer.unmount())
  })
})
