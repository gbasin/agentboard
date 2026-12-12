import { describe, expect, test } from 'bun:test'
import type { Session } from '@shared/types'
import {
  addSessionToGroup,
  buildSequence,
  createGroup,
  deleteGroup,
  emptyManualSessionOrder,
  flatManualSessionOrder,
  generateGroupId,
  groupEmptyDropId,
  groupHeaderDropId,
  groupOf,
  isManualDropTargetId,
  MAX_GROUPS,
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
} from '../components/sessionGroups'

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

const make = (id: string) => ({ ...baseSession, id })
const getKey = (session: Session) => session.id

const state = (
  order: string[],
  groups: ManualSessionOrder['groups'] = []
): ManualSessionOrder => ({ version: 2, order, groups })

const group = (
  id: string,
  members: string[] = [],
  label = id,
  collapsed = false
) => ({ id, label, collapsed, members })

describe('buildSequence', () => {
  test('renders a group at its order position with members nested beneath', () => {
    const st = state(['g1', 'x'], [group('g1', ['b', 'c'], 'Work')])
    expect(buildSequence(st, [make('x'), make('b'), make('c')], getKey)).toEqual([
      { kind: 'ungrouped-slot' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 2 },
      { kind: 'session', session: make('b'), chunk: groupHeaderDropId('g1') },
      { kind: 'session', session: make('c'), chunk: groupHeaderDropId('g1') },
      { kind: 'session', session: make('x'), chunk: 'ungrouped:1' },
    ])
  })

  test('ungrouped rows render at their own order positions, interleaved', () => {
    const st = state(['a', 'g1', 'b', 'g2', 'c'], [group('g1', ['m1'], 'Work'), group('g2', ['m2'], 'Play')])
    const items = buildSequence(
      st,
      [make('a'), make('b'), make('c'), make('m1'), make('m2')],
      getKey
    )
    expect(items.map((item) => (item.kind === 'session' ? getKey(item.session) : item.kind))).toEqual([
      'a',
      'group-header',
      'm1',
      'b',
      'group-header',
      'm2',
      'c',
    ])
  })

  test('sessions new to the state render after every entry, at the very end', () => {
    const st = state(['g1'], [group('g1', ['b'], 'Work')])
    const items = buildSequence(st, [make('b'), make('x')], getKey)
    expect(items.at(-1)).toEqual({ kind: 'session', session: make('x'), trailing: true, chunk: 'trailing' })
  })

  test('a trailing session is one neither in order nor a member', () => {
    const st = state(['a'], [group('g1', ['b'])])
    const items = buildSequence(st, [make('a'), make('b'), make('x'), make('y')], getKey)
    const trailing = items.filter((item) => item.kind === 'session' && item.trailing)
    expect(trailing.map((item) => item.kind === 'session' && getKey(item.session))).toEqual(['x', 'y'])
  })

  test('collapsed groups skip their member rows but keep the count', () => {
    const st = state(['a', 'g1', 'g2'], [group('g1', ['b'], 'Work', true), group('g2', ['c'], 'Play')])
    expect(buildSequence(st, [make('a'), make('b'), make('c')], getKey)).toEqual([
      { kind: 'session', session: make('a'), chunk: 'ungrouped:1' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: true, sessionCount: 1 },
      { kind: 'group-header', groupId: 'g2', label: 'Play', collapsed: false, sessionCount: 1 },
      { kind: 'session', session: make('c'), chunk: groupHeaderDropId('g2') },
    ])
  })

  test('an expanded empty group and a group whose members are all filtered out show their slot', () => {
    const st = state(['g1', 'g2'], [group('g1', ['b'], 'Work'), group('g2', [], 'Play')])
    expect(buildSequence(st, [], getKey)).toEqual([
      { kind: 'ungrouped-slot' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 0 },
      { kind: 'group-slot', groupId: 'g1' },
      { kind: 'group-header', groupId: 'g2', label: 'Play', collapsed: false, sessionCount: 0 },
      { kind: 'group-slot', groupId: 'g2' },
    ])
  })

  test('the ungrouped slot leads only when no visible ungrouped row does', () => {
    // A leading ungrouped row suppresses the slot.
    const led = state(['a', 'g1'], [group('g1', ['b'])])
    expect(buildSequence(led, [make('a'), make('b')], getKey)[0]).toEqual({
      kind: 'session',
      session: make('a'),
      chunk: 'ungrouped:1',
    })
    // A leading ungrouped key whose session is filtered out keeps the slot.
    const filtered = state(['a', 'g1'], [group('g1', ['b'])])
    expect(buildSequence(filtered, [make('b')], getKey)[0]).toEqual({ kind: 'ungrouped-slot' })
  })

  test('ungrouped runs between headers get distinct chunk ids', () => {
    const st = state(['a', 'g1', 'b', 'g2', 'c'], [group('g1'), group('g2')])
    const items = buildSequence(st, [make('a'), make('b'), make('c')], getKey)
    const chunks = items
      .filter((item) => item.kind === 'session')
      .map((item) => (item.kind === 'session' ? item.chunk : ''))
    expect(chunks).toEqual(['ungrouped:1', 'ungrouped:2', 'ungrouped:3'])
  })
})

describe('flatManualSessionOrder', () => {
  test('expands each group members in place, in order sequence', () => {
    const st = state(['a', 'g1', 'b', 'g2'], [group('g1', ['m1', 'm2']), group('g2', ['m3'])])
    expect(flatManualSessionOrder(st)).toEqual(['a', 'm1', 'm2', 'b', 'm3'])
  })

  test('a group-free order is unchanged', () => {
    expect(flatManualSessionOrder(state(['b', 'a']))).toEqual(['b', 'a'])
  })

  test('groups missing from order still contribute their members', () => {
    const st = state(['a'], [group('g1', ['m1'])])
    expect(flatManualSessionOrder(st)).toEqual(['a', 'm1'])
  })
})

describe('groupOf', () => {
  test('finds the owning group or null', () => {
    const st = state(['a'], [group('g1', ['b']), group('g2', ['c'])])
    expect(groupOf(st, 'b')?.id).toBe('g1')
    expect(groupOf(st, 'c')?.id).toBe('g2')
    expect(groupOf(st, 'a')).toBeNull()
  })
})

describe('moveHeaderToIndex', () => {
  test('moves a group id to the very top', () => {
    expect(moveHeaderToIndex(['a', 'g1', 'b', 'g2'], 'g2', null, false))
      .toEqual(['g2', 'a', 'g1', 'b'])
  })

  test('anchors above or below a session key', () => {
    expect(moveHeaderToIndex(['a', 'g1', 'b', 'g2'], 'g2', 'a', false))
      .toEqual(['g2', 'a', 'g1', 'b'])
    expect(moveHeaderToIndex(['a', 'g1', 'b', 'g2'], 'g2', 'a', true))
      .toEqual(['a', 'g2', 'g1', 'b'])
  })

  test('anchors above or below another group id', () => {
    expect(moveHeaderToIndex(['g1', 'a', 'g2', 'b'], 'g2', 'g1', false))
      .toEqual(['g2', 'g1', 'a', 'b'])
    expect(moveHeaderToIndex(['g1', 'a', 'g2', 'b'], 'g1', 'g2', true))
      .toEqual(['a', 'g2', 'g1', 'b'])
  })

  test('an anchor absent from order anchors at the trailing end', () => {
    // A trailing anchor renders after every order entry, so either direction
    // lands the group at the end of `order` — right above the trailing run.
    expect(moveHeaderToIndex(['g1', 'a'], 'g1', 'brand-new', false)).toEqual(['a', 'g1'])
    expect(moveHeaderToIndex(['g1', 'a'], 'g1', 'brand-new', true)).toEqual(['a', 'g1'])
  })

  test('no-ops return the same reference', () => {
    const order = ['g1', 'a', 'g2']
    expect(moveHeaderToIndex(order, 'g1', 'g1', true)).toBe(order)
    expect(moveHeaderToIndex(order, 'nope', 'a', false)).toBe(order)
    // Already at the top: a null anchor reinserts at the same index.
    expect(moveHeaderToIndex(order, 'g1', null, false)).toBe(order)
    // Already at the end: an unknown anchor appending reinserts at the end.
    expect(moveHeaderToIndex(order, 'g2', 'brand-new', true)).toBe(order)
  })

  test('membership is untouched — only the order array moves', () => {
    const st = state(['a', 'g1', 'b'], [group('g1', ['m1', 'm2'])])
    const next = moveHeaderToIndex(st.order, 'g1', null, false)
    expect(next).toEqual(['g1', 'a', 'b'])
    // The group's members are unchanged; the state carries the new order.
    const moved = { ...st, order: next }
    expect(moved.groups[0]?.members).toEqual(['m1', 'm2'])
  })
})

describe('addSessionToGroup', () => {
  test('a session from order joins and leaves its order slot', () => {
    const st = state(['a', 'g1', 'b'], [group('g1', [])])
    const next = addSessionToGroup(st, 'a', 'g1')
    expect(next.order).toEqual(['g1', 'b'])
    expect(next.groups[0]?.members).toEqual(['a'])
  })

  test('a trailing session joins without touching order', () => {
    const st = state(['g1'], [group('g1', ['m1'])])
    const next = addSessionToGroup(st, 'brand-new', 'g1')
    expect(next.order).toEqual(['g1'])
    expect(next.groups[0]?.members).toEqual(['m1', 'brand-new'])
  })

  test('a session from another group moves across', () => {
    const st = state(['g1', 'g2'], [group('g1', ['a', 'b']), group('g2', ['c'])])
    const next = addSessionToGroup(st, 'a', 'g2')
    expect(next.groups[0]?.members).toEqual(['b'])
    expect(next.groups[1]?.members).toEqual(['c', 'a'])
  })

  test('an anchor places the session at the target member slot', () => {
    const st = state(['g1'], [group('g1', ['a', 'b'])])
    // Dragging down past 'a' lands after it.
    expect(addSessionToGroup(st, 'x', 'g1', { targetMemberKey: 'a', placeAfter: true }).groups[0]?.members)
      .toEqual(['a', 'x', 'b'])
    // Dragging up onto 'b' takes its slot.
    expect(addSessionToGroup(st, 'x', 'g1', { targetMemberKey: 'b', placeAfter: false }).groups[0]?.members)
      .toEqual(['a', 'x', 'b'])
  })

  test('unknown group returns the same reference', () => {
    const st = state(['a'], [group('g1')])
    expect(addSessionToGroup(st, 'a', 'nope')).toBe(st)
  })

  test('rejoining its own group at the same slot is a no-op', () => {
    const st = state(['g1', 'a'], [group('g1', ['a'])])
    expect(addSessionToGroup(st, 'a', 'g1')).toBe(st)
  })
})

describe('removeSessionFromGroup', () => {
  test('leaves membership and lands just below the group in order', () => {
    const st = state(['g1', 'a', 'b'], [group('g1', ['x', 'y'])])
    const next = removeSessionFromGroup(st, 'x')
    expect(next.order).toEqual(['g1', 'x', 'a', 'b'])
    expect(next.groups[0]?.members).toEqual(['y'])
  })

  test('a group id missing from order appends the key at the end', () => {
    const st = state(['a'], [group('g1', ['x'])])
    expect(removeSessionFromGroup(st, 'x').order).toEqual(['a', 'x'])
  })

  test('an ungrouped session is a no-op', () => {
    const st = state(['a'], [group('g1', ['x'])])
    expect(removeSessionFromGroup(st, 'a')).toBe(st)
  })
})

describe('moveSessionWithinGroup', () => {
  test('drag down lands after the target', () => {
    const st = state(['g1'], [group('g1', ['a', 'b', 'c'])])
    expect(moveSessionWithinGroup(st, 'a', 'c', true).groups[0]?.members).toEqual(['b', 'c', 'a'])
  })

  test('drag up takes the target slot', () => {
    const st = state(['g1'], [group('g1', ['a', 'b', 'c'])])
    expect(moveSessionWithinGroup(st, 'c', 'a', false).groups[0]?.members).toEqual(['c', 'a', 'b'])
  })

  test('no-ops return the same reference', () => {
    const st = state(['g1', 'g2'], [group('g1', ['a', 'b']), group('g2', ['c'])])
    expect(moveSessionWithinGroup(st, 'a', 'a', true)).toBe(st)
    expect(moveSessionWithinGroup(st, 'a', 'nope', true)).toBe(st)
    expect(moveSessionWithinGroup(st, 'c', 'a', true)).toBe(st)
    expect(moveSessionWithinGroup(st, 'x', 'a', true)).toBe(st)
  })
})

describe('moveUngroupedSession', () => {
  test('reorders among ungrouped rows like the flat list', () => {
    const st = state(['a', 'b', 'c'])
    expect(moveUngroupedSession(st, 'a', 'c', true).order).toEqual(['b', 'c', 'a'])
    expect(moveUngroupedSession(st, 'c', 'a', false).order).toEqual(['c', 'a', 'b'])
  })

  test('a null target moves the session to the very front', () => {
    const st = state(['g1', 'a', 'b'], [group('g1')])
    expect(moveUngroupedSession(st, 'b', null, false).order).toEqual(['b', 'g1', 'a'])
  })

  test('a session still in a group leaves it and takes the target slot', () => {
    const st = state(['g1', 'a', 'b'], [group('g1', ['x'])])
    const next = moveUngroupedSession(st, 'x', 'a', true)
    expect(next.groups[0]?.members).toEqual([])
    expect(next.order).toEqual(['g1', 'a', 'x', 'b'])
  })

  test('a session with no order entry is inserted', () => {
    const st = state(['g1', 'a'], [group('g1')])
    expect(moveUngroupedSession(st, 'new-9', 'a', false).order).toEqual(['g1', 'new-9', 'a'])
  })

  test('an anchor absent from order anchors at the trailing end', () => {
    // A trailing anchor renders after every order entry, so either direction
    // joins at the end of `order` — right above the trailing run.
    const st = state(['g1', 'a'], [group('g1')])
    expect(moveUngroupedSession(st, 'new-9', 'brand-new', true).order).toEqual(['g1', 'a', 'new-9'])
    expect(moveUngroupedSession(st, 'new-9', 'brand-new', false).order).toEqual(['g1', 'a', 'new-9'])
  })

  test('moving to the same slot is a no-op', () => {
    const st = state(['a', 'b'])
    expect(moveUngroupedSession(st, 'a', 'b', false)).toBe(st)
    expect(moveUngroupedSession(st, 'b', 'a', true)).toBe(st)
  })
})

describe('group operations', () => {
  test('createGroup appends an expanded empty group to the order end', () => {
    const next = createGroup(state(['a']), '  Work  ')
    expect(next.order).toHaveLength(2)
    expect(next.groups).toHaveLength(1)
    expect(next.groups[0]).toMatchObject({ label: 'Work', collapsed: false, members: [] })
    expect(next.order[1]).toBe(next.groups[0]?.id)
  })

  test('createGroup enforces the group cap', () => {
    const many = state([], Array.from({ length: MAX_GROUPS }, (_, i) => group(`g${i}`)))
    expect(createGroup(many, 'One more')).toBe(many)
  })

  test('createGroup refuses a blank label (it could never pass the sync validator)', () => {
    const st = state(['a'])
    expect(createGroup(st, '   ')).toBe(st)
  })

  test('renameGroup trims and ignores empty labels', () => {
    const st = state(['g1'], [group('g1', [], 'Work')])
    expect(renameGroup(st, 'g1', '  Deep work ')).toMatchObject({ groups: [group('g1', [], 'Deep work')] })
    expect(renameGroup(st, 'g1', '   ')).toBe(st)
    expect(renameGroup(st, 'nope', 'X')).toBe(st)
    expect(renameGroup(st, 'g1', 'Work')).toBe(st)
  })

  test('toggleGroupCollapsed flips only the target group', () => {
    const st = state(['g1', 'g2'], [group('g1', [], 'Work', false), group('g2', [], 'Play', true)])
    const next = toggleGroupCollapsed(st, 'g1')
    expect(next.groups[0]?.collapsed).toBe(true)
    expect(next.groups[1]).toBe(st.groups[1])
    expect(toggleGroupCollapsed(st, 'missing')).toBe(st)
  })

  test('deleteGroup releases its members as ungrouped keys at the order end', () => {
    const st = state(['g1', 'a', 'g2'], [group('g1', ['x', 'y'], 'Work'), group('g2', ['z'])])
    const next = deleteGroup(st, 'g1')
    expect(next.order).toEqual(['a', 'g2', 'x', 'y'])
    expect(next.groups).toEqual([group('g2', ['z'])])
    expect(deleteGroup(st, 'nope')).toBe(st)
  })

  test('generateGroupId avoids collisions', () => {
    const originalRandom = Math.random
    const originalNow = Date.now
    Math.random = () => 0.123456
    Date.now = () => 1700000000000
    try {
      const first = generateGroupId(new Set())
      const second = generateGroupId(new Set([first]))
      expect(first).toMatch(/^group-1700000000000-/)
      expect(second).not.toBe(first)
    } finally {
      Math.random = originalRandom
      Date.now = originalNow
    }
  })
})

describe('prune', () => {
  test('drops stale order keys and members, keeps groups', () => {
    const st = state(['a', 'g1', 'gone', 'b'], [group('g1', ['x', 'y'])])
    const next = prune(st, new Set(['a', 'b', 'y']))
    expect(next.order).toEqual(['a', 'g1', 'b'])
    expect(next.groups[0]?.members).toEqual(['y'])
  })

  test('re-enforces the invariants: member keys never sit in order, no double claims', () => {
    const st = state(['g1', 'x', 'a'], [group('g1', ['x']), group('g2', ['x'])])
    const next = prune(st, new Set(['x', 'a']))
    expect(next.order).toEqual(['g1', 'a'])
    expect(next.groups[0]?.members).toEqual(['x'])
    expect(next.groups[1]?.members).toEqual([])
  })

  test('returns the same reference when nothing is stale', () => {
    const st = state(['a', 'g1'], [group('g1', ['x'])])
    expect(prune(st, new Set(['a', 'x']))).toBe(st)
  })
})

describe('rekeyManualSessionOrder', () => {
  test('rewrites id-form keys to the current order key in order and members', () => {
    // A session grouped before its agent conversation id was detected: its
    // key drifted from 's2' to 'ag-1' and the stored forms must follow.
    const st = state(['s2', 'g1', 'a'], [group('g1', ['s2'], 'Work')])
    const next = rekeyManualSessionOrder(st, new Map([['s2', 'ag-1']]))
    expect(next.order).toEqual(['ag-1', 'g1', 'a'])
    expect(next.groups[0]?.members).toEqual(['ag-1'])
  })

  test('leaves untouched keys alone and is a no-op without matches', () => {
    const st = state(['a', 'g1'], [group('g1', ['x'])])
    expect(rekeyManualSessionOrder(st, new Map([['s2', 'ag-1']]))).toBe(st)
  })

  test('re-mapped duplicates are left for prune to dedupe', () => {
    // The rekey may produce a key that sits in `order` AND in a group's
    // members; the membership invariant wins — the order slot drops.
    const st = state(['ag-1', 'g1'], [group('g1', ['s2'])])
    const next = rekeyManualSessionOrder(st, new Map([['s2', 'ag-1']]))
    expect(next.order).toEqual(['ag-1', 'g1'])
    expect(prune(next, new Set(['ag-1']))).toEqual({
      version: 2,
      order: ['g1'],
      groups: [group('g1', ['ag-1'])],
    })
  })
})

describe('resolveManualDrop and drop ids', () => {
  const st = state(['a', 'g1', 'b'], [group('g1', ['x'])])

  test('ungrouped rows and member rows resolve with their owning group', () => {
    expect(resolveManualDrop(st, 'a')).toEqual({ kind: 'row', groupId: null, targetKey: 'a' })
    expect(resolveManualDrop(st, 'x')).toEqual({ kind: 'row', groupId: 'g1', targetKey: 'x' })
    // An unknown key (a trailing session) resolves as an ungrouped row.
    expect(resolveManualDrop(st, 'brand-new')).toEqual({ kind: 'row', groupId: null, targetKey: 'brand-new' })
  })

  test('headers and empty slots resolve to their group', () => {
    expect(resolveManualDrop(st, groupHeaderDropId('g1')))
      .toEqual({ kind: 'header', groupId: 'g1', targetKey: 'g1' })
    expect(resolveManualDrop(st, groupEmptyDropId('g1')))
      .toEqual({ kind: 'group-slot', groupId: 'g1', targetKey: null })
    expect(resolveManualDrop(st, UNGROUPED_EMPTY_DROP_ID))
      .toEqual({ kind: 'ungrouped-slot', groupId: null, targetKey: null })
  })

  test('drop ids are distinguishable from session ids', () => {
    expect(isManualDropTargetId(groupHeaderDropId('g1'))).toBe(true)
    expect(isManualDropTargetId(groupEmptyDropId('g1'))).toBe(true)
    expect(isManualDropTargetId(UNGROUPED_EMPTY_DROP_ID)).toBe(true)
    expect(isManualDropTargetId('a')).toBe(false)
    expect(isManualDropTargetId('session:@2')).toBe(false)
  })

  test('emptyManualSessionOrder is a fresh v2 value', () => {
    expect(emptyManualSessionOrder()).toEqual({ version: 2, order: [], groups: [] })
  })
})
