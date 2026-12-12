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
  type ManualOrder = ReturnType<typeof useSettingsStore.getState>['manualSessionOrder']

  const v2 = (order: string[], groups: ManualOrder['groups'] = []): ManualOrder =>
    ({ version: 2, order, groups })
  const grp = (
    id: string,
    members: string[],
    label = 'Work',
    collapsed = false
  ) => ({ id, label, collapsed, members })

  function renderGrouped(orderState: ManualOrder = v2(['grp-1'], [grp('grp-1', ['s2', 's3'])])) {
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: orderState,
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

  /** Custom session set: some scenarios need every visible session to be
   * order-backed (or need a fourth session), with no trailing extras. */
  function renderWith(orderState: ManualOrder, sessions: Session[]) {
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: orderState,
    })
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

  function dragTo(
    renderer: TestRenderer.ReactTestRenderer,
    active: Record<string, unknown>,
    over: string
  ) {
    const dnd = dndOf(renderer)
    act(() => {
      dnd.props.onDragStart({ active })
    })
    act(() => {
      dnd.props.onDragEnd({ active, over: { id: over } })
    })
  }

  const headerDrag = (groupId: string) => ({
    id: `manual-group-header:${groupId}`,
    data: { current: { kind: 'group-header' } },
  })

  const sequenceOf = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root
      .findAll(
        (node) =>
          node.props['data-testid'] === 'session-group-header' ||
          node.props['data-testid'] === 'session-card' ||
          node.props['data-testid'] === 'ungrouped-drop-slot'
      )
      .map((node) =>
        node.props['data-testid'] === 'session-group-header'
          ? `header:${node.props['data-group-id']}`
          : node.props['data-testid'] === 'session-card'
            ? `row:${node.props['data-session-id']}`
            : 'ungrouped-slot'
      )

  afterEach(() => {
    useSettingsStore.setState({ manualSessionOrder: { version: 2, order: [], groups: [] } })
  })

  test('renders the group section with its members, trailing sessions last', () => {
    const renderer = renderGrouped()
    const header = renderer.root.findByProps({ 'data-testid': 'session-group-header' })
    expect(header.props['data-group-id']).toBe('grp-1')

    // Members render nested under their header; s1 is new to the state and
    // trails.
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('member rows draw a membership box; ungrouped and trailing rows stay outside', () => {
    const renderer = renderGrouped()
    const boxes = renderer.root.findAllByProps({ 'data-testid': 'session-group-box' })
    expect(boxes).toHaveLength(1)
    // The box bounds exactly the group's member rows, in member order.
    expect(
      boxes[0].findAllByProps({ 'data-testid': 'session-card' }).map((c) => c.props['data-session-id'])
    ).toEqual(['s2', 's3'])
    // s1 (no membership, trailing) renders outside the box.
    const allCards = renderer.root.findAllByProps({ 'data-testid': 'session-card' })
    expect(allCards).toHaveLength(3)
    act(() => renderer.unmount())

    // Collapsed groups have no member run and no box.
    const collapsed = renderGrouped(v2(['grp-1'], [grp('grp-1', ['s2', 's3'], 'Work', true)]))
    expect(collapsed.root.findAllByProps({ 'data-testid': 'session-group-box' })).toHaveLength(0)
    act(() => collapsed.unmount())

    // An expanded empty group's box bounds its drop slot.
    const empty = renderGrouped(v2(['grp-1'], [grp('grp-1', [])]))
    const emptyBoxes = empty.root.findAllByProps({ 'data-testid': 'session-group-box' })
    expect(emptyBoxes).toHaveLength(1)
    expect(emptyBoxes[0].findAllByProps({ 'data-testid': 'group-drop-slot' })).toHaveLength(1)
    act(() => empty.unmount())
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

    const manual = renderGrouped({ version: 2, order: [], groups: [] })
    const createButton = manual.root.findByProps({ title: 'New session group' })
    act(() => createButton.props.onClick())
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toHaveLength(1)
    expect(orderState.groups).toHaveLength(1)
    expect(orderState.order[0]).toBe(orderState.groups[0]?.id)
    expect(orderState.groups[0]).toMatchObject({ label: 'New group', collapsed: false, members: [] })
    act(() => manual.unmount())
  })

  test('clicking the header toggles collapse and hides the group rows', () => {
    const renderer = renderGrouped()
    const toggle = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-expanded'] === true
    )
    act(() => toggle.props.onClick())
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.groups[0]).toEqual({ id: 'grp-1', label: 'Work', collapsed: true, members: ['s2', 's3'] })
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
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.groups[0]).toEqual({ id: 'grp-1', label: 'Deep work', collapsed: false, members: ['s2', 's3'] })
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
    expect(useSettingsStore.getState().manualSessionOrder.groups[0]?.label).toBe('Work')
    act(() => renderer.unmount())
  })

  test('delete takes a confirming second click and releases the members', () => {
    const renderer = renderGrouped()
    const deleteButton = () => renderer.root.findByProps({ 'aria-label': 'Delete group Work' })
    act(() => deleteButton().props.onClick())
    expect(useSettingsStore.getState().manualSessionOrder.groups).toHaveLength(1)
    const confirm = renderer.root.findByProps({ 'aria-label': 'Confirm delete group Work' })
    act(() => confirm.props.onClick())
    const orderState = useSettingsStore.getState().manualSessionOrder
    // The group id left the order; its members joined as ungrouped keys.
    expect(orderState).toEqual(v2(['s2', 's3']))
    // Members survived as ungrouped rows.
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('a drag from ungrouped onto a group row moves the session into the group', () => {
    const renderer = renderGrouped()
    dragTo(renderer, { id: 's1' }, 's3')
    // s1 is new to the state and renders below s3, so dragging up onto s3
    // takes the slot above it. Membership is explicit: s1 joined, nothing
    // else moved.
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['grp-1'])
    expect(orderState.groups[0]?.members).toEqual(['s2', 's1', 's3'])
    // The rendered sequence must match the committed state exactly — no
    // stale copy of s1 in its old chunk, no duplicates.
    const rows = rowIds(renderer)
    expect(rows).toEqual(['s2', 's1', 's3'])
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a drag onto a group header joins the group and re-renders exactly (live repro)', () => {
    // Live QA board shape: every visible session is order-backed, the drag
    // moves the FIRST ungrouped row into the group, and the DOM previously
    // kept a half-exited duplicate of it in the old chunk forever.
    const renderer = renderWith(
      v2(['s2', 's3', 'grp-1'], [grp('grp-1', [])]),
      [makeSession({ id: 's2', name: 'first' }), makeSession({ id: 's3', name: 'second' })]
    )
    expect(rowIds(renderer)).toEqual(['s2', 's3'])
    dragTo(renderer, { id: 's2' }, 'manual-group-header:grp-1')
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['s3', 'grp-1'])
    expect(orderState.groups[0]?.members).toEqual(['s2'])
    const rows = rowIds(renderer)
    expect(rows).toEqual(['s3', 's2'])
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a drag onto a collapsed group header joins without expanding', () => {
    const renderer = renderGrouped(v2(['grp-1', 's2'], [grp('grp-1', [], 'Work', true)]))
    dragTo(renderer, { id: 's1' }, 'manual-group-header:grp-1')
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['grp-1', 's2'])
    expect(orderState.groups[0]).toMatchObject({ collapsed: true, members: ['s1'] })
    act(() => renderer.unmount())
  })

  test('an empty group renders a drop slot and a drag onto it joins', () => {
    const renderer = renderGrouped(v2(['grp-1'], [grp('grp-1', [])]))
    expect(renderer.root.findAllByProps({ 'data-testid': 'group-drop-slot' })).toHaveLength(1)
    dragTo(renderer, { id: 's1' }, 'manual-group-empty:grp-1')
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['grp-1'])
    expect(orderState.groups[0]?.members).toEqual(['s1'])
    act(() => renderer.unmount())
  })

  test('sessions absent from the order render at the end of the sequence', () => {
    const renderer = renderGrouped(v2(['s2', 'grp-1'], [grp('grp-1', ['s3'])]))
    // s1 is new to the state: after every entry, at the very end. s3 renders
    // nested under its group.
    expect(rowIds(renderer)).toEqual(['s2', 's3', 's1'])
    act(() => renderer.unmount())
  })

  test('dragging a header onto another header reorders display only', () => {
    const renderer = renderGrouped(
      v2(['grp-1', 'grp-2'], [
        grp('grp-1', ['s2']),
        { id: 'grp-2', label: 'Play', collapsed: true, members: ['s3'] },
      ])
    )
    // useSortable's default attributes expose the sortable roledescription
    // for keyboard support, same as the session rows.
    const headers = renderer.root.findAllByProps({ 'data-testid': 'session-group-header' })
    expect(headers.map((node) => node.props['data-group-id'])).toEqual(['grp-1', 'grp-2'])
    expect(headers[0].props['aria-roledescription']).toBe('sortable')

    dragTo(renderer, headerDrag('grp-2'), 'manual-group-header:grp-1')
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['grp-2', 'grp-1'])
    // Membership untouched: each group kept its own members and flags.
    expect(orderState.groups).toEqual([
      { id: 'grp-1', label: 'Work', collapsed: false, members: ['s2'] },
      { id: 'grp-2', label: 'Play', collapsed: true, members: ['s3'] },
    ])
    act(() => renderer.unmount())
  })

  test('a header drag onto a member row of another group never absorbs it', () => {
    // The core fix: repositioning a group used to absorb the sessions it
    // landed in front of. Now a member row anchors the block at its group's
    // id and membership stays put.
    const renderer = renderWith(
      v2(['grp-1', 'grp-2'], [grp('grp-1', ['s2']), { id: 'grp-2', label: 'Play', collapsed: false, members: ['s3'] }]),
      [makeSession({ id: 's2', name: 'first' }), makeSession({ id: 's3', name: 'second' })]
    )
    dragTo(renderer, headerDrag('grp-1'), 's3')
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['grp-2', 'grp-1'])
    expect(orderState.groups[0]?.members).toEqual(['s2'])
    expect(orderState.groups[1]?.members).toEqual(['s3'])
    const rows = rowIds(renderer)
    expect(rows).toEqual(['s3', 's2'])
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a header drag onto a row absent from the order relocates the block', () => {
    // The order holds only group ids, so every visible session row is
    // unknown to it and trails the headers.
    useSettingsStore.setState({
      sessionSortMode: 'manual',
      manualSessionOrder: v2(['grp-1', 'grp-2'], [grp('grp-1', []), { id: 'grp-2', label: 'Play', collapsed: false, members: [] }]),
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
    // Both rows render after every entry, so the header sits above them and
    // the downward drag lands the block at the very end — directly above
    // the trailing rows, below grp-2.
    dragTo(renderer, headerDrag('grp-1'), 'DMA-Spoofer:@7')
    expect(useSettingsStore.getState().manualSessionOrder.order).toEqual(['grp-2', 'grp-1'])
    act(() => renderer.unmount())
  })

  test('a header drag onto the ungrouped slot moves the block to the top', () => {
    // No ungrouped sessions: the empty-span slot renders above the first header.
    const renderer = renderGrouped(
      v2(['grp-1', 'grp-2'], [grp('grp-1', ['s2']), { id: 'grp-2', label: 'Play', collapsed: false, members: ['s3'] }])
    )
    expect(renderer.root.findAllByProps({ 'data-testid': 'ungrouped-drop-slot' })).toHaveLength(1)
    dragTo(renderer, headerDrag('grp-2'), 'manual-ungrouped-empty')
    expect(useSettingsStore.getState().manualSessionOrder.order).toEqual(['grp-2', 'grp-1'])
    act(() => renderer.unmount())
  })

  test('a group before every session renders the section above the rows', () => {
    const renderer = renderWith(
      v2(['grp-1'], [grp('grp-1', ['s2', 's3'])]),
      [makeSession({ id: 's2', name: 'first' }), makeSession({ id: 's3', name: 'second' })]
    )
    expect(sequenceOf(renderer)).toEqual([
      'ungrouped-slot',
      'header:grp-1',
      'row:s2',
      'row:s3',
    ])
    act(() => renderer.unmount())
  })

  test('a header drag between another group members repositions without absorbing', () => {
    // The owner's bug, at the interleave position: dragging grp-2 up between
    // grp-1's members used to pull those members into grp-2. Membership is
    // now explicit, so the sections swap and nobody changes groups.
    const renderer = renderWith(
      v2(['grp-1', 'grp-2'], [grp('grp-1', ['s2', 's3']), { id: 'grp-2', label: 'Play', collapsed: false, members: ['s4'] }]),
      [
        makeSession({ id: 's2', name: 'first' }),
        makeSession({ id: 's3', name: 'second' }),
        makeSession({ id: 's4', name: 'third' }),
      ]
    )
    dragTo(renderer, headerDrag('grp-2'), 's3')
    const orderState = useSettingsStore.getState().manualSessionOrder
    expect(orderState.order).toEqual(['grp-2', 'grp-1'])
    // The sections swapped; membership did not move.
    expect(orderState.groups[0]).toEqual({ id: 'grp-1', label: 'Work', collapsed: false, members: ['s2', 's3'] })
    expect(orderState.groups[1]).toEqual({ id: 'grp-2', label: 'Play', collapsed: false, members: ['s4'] })
    // The rendered sequence matches the committed state right away — the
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
      'header:grp-2',
      'row:s4',
      'header:grp-1',
      'row:s2',
      'row:s3',
    ])
    const rows = sequence.filter((entry) => entry.startsWith('row:'))
    expect(new Set(rows).size).toBe(rows.length)
    act(() => renderer.unmount())
  })

  test('a session drag onto a header never reorders the groups', () => {
    const renderer = renderGrouped(
      v2(['grp-1', 'grp-2'], [grp('grp-1', ['s2']), { id: 'grp-2', label: 'Play', collapsed: false, members: ['s3'] }])
    )
    dragTo(renderer, { id: 's1' }, 'manual-group-header:grp-2')
    const orderState = useSettingsStore.getState().manualSessionOrder
    // The session joined grp-2 (append); the groups kept their order —
    // the session path is untouched by header sorting.
    expect(orderState.order).toEqual(['grp-1', 'grp-2'])
    expect(orderState.groups[1]?.members).toEqual(['s3', 's1'])
    act(() => renderer.unmount())
  })

  test('repositioning a group above 27 ungrouped sessions absorbs nothing', () => {
    // The owner's exact scenario, end to end: a long ungrouped board, one
    // group at the bottom. Dragging the header above all sessions must
    // reposition only the group; then a single drop joins exactly one
    // session; dragging it back out returns it below the group, ungrouped.
    const keys = Array.from({ length: 27 }, (_, i) => `w${i + 1}`)
    const sessions = keys.map((id) => makeSession({ id, name: id }))
    const initial = v2([...keys, 'grp-1'], [grp('grp-1', [])])
    useSettingsStore.setState({ sessionSortMode: 'manual', manualSessionOrder: initial })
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

    // 1. Header sits below every session row; drag it up onto the top row.
    expect(rowIds(renderer)).toEqual(keys)
    dragTo(renderer, headerDrag('grp-1'), 'w1')
    expect(useSettingsStore.getState().manualSessionOrder.order).toEqual(['grp-1', ...keys])
    expect(useSettingsStore.getState().manualSessionOrder.groups[0]?.members).toEqual([])
    // Group renders at the top; all 27 sessions remain ungrouped, in order.
    const afterMove = rowIds(renderer)
    expect(afterMove).toEqual(keys)
    expect(new Set(afterMove).size).toBe(afterMove.length)
    expect(sequenceOf(renderer)[0]).toBe('ungrouped-slot')
    expect(sequenceOf(renderer)[1]).toBe('header:grp-1')

    // 2. Drop ONE session onto the group header: only it joins.
    dragTo(renderer, { id: 'w14' }, 'manual-group-header:grp-1')
    const joined = useSettingsStore.getState().manualSessionOrder
    expect(joined.groups[0]?.members).toEqual(['w14'])
    expect(joined.order).toEqual(['grp-1', ...keys.filter((key) => key !== 'w14')])
    const afterJoin = rowIds(renderer)
    expect(afterJoin).toEqual(['w14', ...keys.filter((key) => key !== 'w14')])
    expect(new Set(afterJoin).size).toBe(afterJoin.length)

    // 3. Drag it back out via the ungrouped top slot: it returns below the
    // group, ungrouped.
    dragTo(renderer, { id: 'w14' }, 'manual-ungrouped-empty')
    const out = useSettingsStore.getState().manualSessionOrder
    expect(out.groups[0]?.members).toEqual([])
    expect(out.order).toEqual(['grp-1', 'w14', ...keys.filter((key) => key !== 'w14')])
    const afterOut = rowIds(renderer)
    expect(afterOut).toEqual(['w14', ...keys.filter((key) => key !== 'w14')])
    expect(new Set(afterOut).size).toBe(afterOut.length)
    act(() => renderer.unmount())
  })

  test('non-manual sort modes keep the flat list and the groups intact', () => {
    // Groups persist while a status sort is displayed; switching back to
    // manual brings the sections back unchanged.
    const renderer = renderGrouped(
      v2(['grp-1'], [grp('grp-1', ['s2'])])
    )
    act(() => {
      useSettingsStore.setState({ sessionSortMode: 'status' })
    })
    // Status mode renders the flat list (no group headers).
    expect(renderer.root.findAllByProps({ 'data-testid': 'session-group-header' })).toHaveLength(0)
    expect(rowIds(renderer).length).toBe(3)
    expect(useSettingsStore.getState().manualSessionOrder.groups).toHaveLength(1)
    act(() => renderer.unmount())
  })
})
