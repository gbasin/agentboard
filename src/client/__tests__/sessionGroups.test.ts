import { describe, expect, test } from 'bun:test'
import type { Session } from '@shared/types'
import {
  assignSessionsToRegions,
  buildManualRegions,
  buildManualSequence,
  createManualGroup,
  deleteManualGroup,
  flatManualSessionOrder,
  generateGroupId,
  groupEmptyDropId,
  groupHeaderDropId,
  isManualDropTargetId,
  moveGroup,
  moveGroupToEntry,
  moveManualSession,
  pruneManualSessionOrder,
  renameManualGroup,
  resolveManualDrop,
  toggleManualGroupCollapsed,
  UNGROUPED_EMPTY_DROP_ID,
} from '../components/sessionGroups'

const s = (id: string) => ({ type: 'session', id }) as const
const g = (id: string, label = id, collapsed = false) =>
  ({ type: 'group', id, label, collapsed }) as const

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

describe('buildManualRegions', () => {
  test('assigns sessions to the group entry most recently preceding them', () => {
    const regions = buildManualRegions([s('a'), g('g1', 'Work'), s('b'), s('c'), g('g2', 'Play', true), s('d')])
    expect(regions.ungroupedIds).toEqual(['a'])
    expect(regions.groups).toEqual([
      { id: 'g1', label: 'Work', collapsed: false, sessionIds: ['b', 'c'] },
      { id: 'g2', label: 'Play', collapsed: true, sessionIds: ['d'] },
    ])
  })

  test('handles a group-free order and empty groups', () => {
    expect(buildManualRegions([s('a'), s('b')])).toEqual({
      ungroupedIds: ['a', 'b'],
      groups: [],
    })
    expect(buildManualRegions([g('g1'), g('g2')])).toEqual({
      ungroupedIds: [],
      groups: [
        { id: 'g1', label: 'g1', collapsed: false, sessionIds: [] },
        { id: 'g2', label: 'g2', collapsed: false, sessionIds: [] },
      ],
    })
  })
})

describe('flatManualSessionOrder', () => {
  test('ungrouped first, then each group in order', () => {
    expect(flatManualSessionOrder([s('a'), g('g1'), s('b'), g('g2'), s('c')]))
      .toEqual(['a', 'b', 'c'])
  })

  test('a group-free order is unchanged', () => {
    expect(flatManualSessionOrder([s('b'), s('a')])).toEqual(['b', 'a'])
  })
})

describe('assignSessionsToRegions', () => {
  test('distributes ordered sessions and appends unknowns to ungrouped', () => {
    const regions = buildManualRegions([s('a'), g('g1', 'Work'), s('b')])
    const make = (id: string) => ({ ...baseSession, id })
    // Input order mirrors what sortSessions produced: known keys by entry
    // order, sessions new to the order array after them.
    const assigned = assignSessionsToRegions(
      [make('a'), make('b'), make('x'), make('y')],
      (session) => session.id,
      regions
    )
    expect(assigned.ungrouped.map((session) => session.id)).toEqual(['a', 'x', 'y'])
    expect(assigned.groups).toHaveLength(1)
    expect(assigned.groups[0]?.label).toBe('Work')
    expect(assigned.groups[0]?.sessions.map((session) => session.id)).toEqual(['b'])
  })
})

describe('buildManualSequence', () => {
  const getKey = (session: { id: string }) => session.id
  const make = (id: string) => ({ ...baseSession, id })

  test('renders groups at their entries position, interleaved between sessions', () => {
    // g2's entry sits between g1's members and its own, so the Play section
    // lands between Work's rows. The ungrouped span is empty, so its drop
    // slot leads the sequence.
    const entries = [g('g1', 'Work'), s('b'), s('c'), g('g2', 'Play'), s('d'), s('e')]
    const assigned = assignSessionsToRegions(
      [make('b'), make('c'), make('d'), make('e')],
      getKey,
      buildManualRegions(entries)
    )
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'ungrouped-slot' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 2 },
      { kind: 'session', session: make('b') },
      { kind: 'session', session: make('c') },
      { kind: 'group-header', groupId: 'g2', label: 'Play', collapsed: false, sessionCount: 2 },
      { kind: 'session', session: make('d') },
      { kind: 'session', session: make('e') },
    ])
  })

  test('sessions before the first group entry render above it', () => {
    const entries = [s('a'), g('g1', 'Work'), s('b')]
    const assigned = assignSessionsToRegions(
      [make('a'), make('b')],
      getKey,
      buildManualRegions(entries)
    )
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'session', session: make('a') },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 1 },
      { kind: 'session', session: make('b') },
    ])
  })

  test('sessions new to the order render after every entry, at the very end', () => {
    const entries = [g('g1', 'Work'), s('b')]
    const assigned = assignSessionsToRegions(
      [make('b'), make('x')],
      getKey,
      buildManualRegions(entries)
    )
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'ungrouped-slot' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 1 },
      { kind: 'session', session: make('b') },
      { kind: 'session', session: make('x'), trailing: true },
    ])
  })

  test('entry-backed ungrouped rows keep the top; only unknown sessions trail', () => {
    const entries = [s('a'), g('g1', 'Work'), s('b')]
    const assigned = assignSessionsToRegions(
      [make('a'), make('b'), make('x')],
      getKey,
      buildManualRegions(entries)
    )
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'session', session: make('a') },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 1 },
      { kind: 'session', session: make('b') },
      { kind: 'session', session: make('x'), trailing: true },
    ])
  })

  test('collapsed groups skip their member rows but keep the count', () => {
    const entries = [s('a'), g('g1', 'Work', true), s('b'), g('g2', 'Play'), s('c')]
    const assigned = assignSessionsToRegions(
      [make('a'), make('b'), make('c')],
      getKey,
      buildManualRegions(entries)
    )
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'session', session: make('a') },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: true, sessionCount: 1 },
      { kind: 'group-header', groupId: 'g2', label: 'Play', collapsed: false, sessionCount: 1 },
      { kind: 'session', session: make('c') },
    ])
  })

  test('an empty ungrouped span and an expanded empty group show their slots', () => {
    const entries = [g('g1', 'Work'), s('b'), g('g2', 'Play')]
    const assigned = assignSessionsToRegions([make('b')], getKey, buildManualRegions(entries))
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'ungrouped-slot' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 1 },
      { kind: 'session', session: make('b') },
      { kind: 'group-header', groupId: 'g2', label: 'Play', collapsed: false, sessionCount: 0 },
      { kind: 'group-slot', groupId: 'g2' },
    ])
  })

  test('a group whose visible members are all filtered out shows its slot', () => {
    const entries = [g('g1', 'Work'), s('b')]
    const assigned = assignSessionsToRegions([], getKey, buildManualRegions(entries))
    expect(buildManualSequence(entries, assigned, getKey)).toEqual([
      { kind: 'ungrouped-slot' },
      { kind: 'group-header', groupId: 'g1', label: 'Work', collapsed: false, sessionCount: 0 },
      { kind: 'group-slot', groupId: 'g1' },
    ])
  })
})

describe('moveGroupToEntry', () => {
  test('places a group at the very top of the list', () => {
    const entries = [s('a'), g('g1'), s('b'), g('g2'), s('c')]
    const next = moveGroupToEntry(entries, 'g2', { anchorKey: null, placeAfter: false })
    expect(next).toEqual([g('g2'), s('c'), s('a'), g('g1'), s('b')])
    // Membership follows position: 'a' sat before g1's entry and now sits
    // inside g2's block, so the ungrouped span is gone.
    const regions = buildManualRegions(next)
    expect(regions.ungroupedIds).toEqual([])
    expect(regions.groups.map((group) => group.sessionIds)).toEqual([['c', 'a'], ['b']])
  })

  test('places a group above a session entry; the entries it lands in front of follow position', () => {
    const entries = [s('a'), s('b'), g('g1'), s('c'), g('g2'), s('d')]
    const next = moveGroupToEntry(entries, 'g2', { anchorKey: 'b', placeAfter: false })
    expect(next).toEqual([s('a'), g('g2'), s('d'), s('b'), g('g1'), s('c')])
    // 'b' now sits between g2's entry and g1's, so it is g2's member.
    const regions = buildManualRegions(next)
    expect(regions.ungroupedIds).toEqual(['a'])
    expect(regions.groups.map((group) => group.sessionIds)).toEqual([['d', 'b'], ['c']])
  })

  test('places a group below a session entry, between another group members', () => {
    const entries = [g('g1'), s('a'), s('b'), g('g2'), s('c')]
    const next = moveGroupToEntry(entries, 'g2', { anchorKey: 'a', placeAfter: true })
    expect(next).toEqual([g('g1'), s('a'), g('g2'), s('c'), s('b')])
    expect(buildManualRegions(next).groups.map((group) => group.sessionIds)).toEqual([
      ['a'],
      ['c', 'b'],
    ])
  })

  test('a member-key anchor is a no-op returning the same reference', () => {
    const entries = [g('g1'), s('a'), s('b')]
    expect(moveGroupToEntry(entries, 'g1', { anchorKey: 'a', placeAfter: false })).toBe(entries)
    expect(moveGroupToEntry(entries, 'g1', { anchorKey: 'b', placeAfter: true })).toBe(entries)
  })

  test('an anchor key with no entry anchors at the ends of the list', () => {
    // Rows new to the order render after every entry: above the anchor is
    // the very top, below it the very end.
    const entries = [g('g1'), s('a'), g('g2'), s('b')]
    expect(moveGroupToEntry(entries, 'g2', { anchorKey: 'brand-new', placeAfter: false }))
      .toEqual([g('g2'), s('b'), g('g1'), s('a')])
    // Dragging downward past an unknown row pushes the block to the end.
    expect(moveGroupToEntry(entries, 'g1', { anchorKey: 'brand-new', placeAfter: true }))
      .toEqual([g('g2'), s('b'), g('g1'), s('a')])
    // The last block dropping below the unknown rows stays put.
    expect(moveGroupToEntry(entries, 'g2', { anchorKey: 'brand-new', placeAfter: true }))
      .toEqual([g('g1'), s('a'), g('g2'), s('b')])
  })

  test('unknown group id returns the same reference', () => {
    const entries = [g('g1'), s('a')]
    expect(moveGroupToEntry(entries, 'nope', { anchorKey: null, placeAfter: false })).toBe(entries)
    expect(moveGroupToEntry(entries, 'nope', { anchorKey: 'a', placeAfter: true })).toBe(entries)
  })

  test('collapse state and labels travel with the moved block', () => {
    const entries = [s('a'), g('g1', 'Work', true), s('b'), s('c')]
    const next = moveGroupToEntry(entries, 'g1', { anchorKey: null, placeAfter: false })
    expect(next).toEqual([g('g1', 'Work', true), s('b'), s('c'), s('a')])
    expect(next[0]).toBe(entries[1])
  })
})

describe('moveManualSession', () => {
  test('reorders within a group (drag down lands after the target)', () => {
    const entries = [g('g1'), s('a'), s('b'), s('c')]
    const next = moveManualSession(entries, { activeId: 'a', targetGroupId: 'g1', overSessionId: 'c' })
    expect(next).toEqual([g('g1'), s('b'), s('c'), s('a')])
  })

  test('reorders within a group (drag up takes the target slot)', () => {
    const entries = [g('g1'), s('a'), s('b'), s('c')]
    const next = moveManualSession(entries, { activeId: 'c', targetGroupId: 'g1', overSessionId: 'a' })
    expect(next).toEqual([g('g1'), s('c'), s('a'), s('b')])
  })

  test('reorders within the ungrouped region like the flat list', () => {
    const entries = [s('a'), s('b'), s('c')]
    const next = moveManualSession(entries, { activeId: 'a', targetGroupId: null, overSessionId: 'c' })
    expect(next).toEqual([s('b'), s('c'), s('a')])
  })

  test('moves a session between groups and preserves the other group', () => {
    const entries = [g('g1', 'Work'), s('a'), s('b'), g('g2', 'Play'), s('c'), s('d')]
    const next = moveManualSession(entries, {
      activeId: 'a',
      targetGroupId: 'g2',
      overSessionId: 'd',
      placeAfter: true,
    })
    expect(next).toEqual([g('g1', 'Work'), s('b'), g('g2', 'Play'), s('c'), s('d'), s('a')])
  })

  test('crossing upward takes the slot above the target', () => {
    const entries = [g('g1', 'Work'), s('a'), s('b'), g('g2', 'Play'), s('c'), s('d')]
    const next = moveManualSession(entries, {
      activeId: 'd',
      targetGroupId: 'g1',
      overSessionId: 'a',
    })
    expect(next).toEqual([g('g1', 'Work'), s('d'), s('a'), s('b'), g('g2', 'Play'), s('c')])
  })

  test('moves a session from a group into ungrouped, before the first group', () => {
    const entries = [s('a'), g('g1', 'Work'), s('b'), s('c')]
    const next = moveManualSession(entries, { activeId: 'b', targetGroupId: null, overSessionId: 'a' })
    // Ungrouped members render before the first group entry.
    expect(next).toEqual([s('b'), s('a'), g('g1', 'Work'), s('c')])
  })

  test('appends when dropping on a header or empty-region slot', () => {
    const entries = [g('g1'), s('a'), s('b')]
    expect(
      moveManualSession(entries, { activeId: 'a', targetGroupId: 'g1', overSessionId: null })
    ).toEqual([g('g1'), s('b'), s('a')])
    // Ungrouped members regenerate before the first group entry.
    expect(
      moveManualSession(entries, { activeId: 'a', targetGroupId: null, overSessionId: null })
    ).toEqual([s('a'), g('g1'), s('b')])
  })

  test('inserts a session unknown to the order array into a group', () => {
    const entries = [g('g1'), s('a')]
    const next = moveManualSession(entries, { activeId: 'new-9', targetGroupId: 'g1', overSessionId: 'a' })
    // Brand-new sessions render last, so the drop takes the slot above the target.
    expect(next).toEqual([g('g1'), s('new-9'), s('a')])
  })

  test('appends a session unknown to the order array to ungrouped', () => {
    const entries = [g('g1'), s('a')]
    const next = moveManualSession(entries, { activeId: 'new-9', targetGroupId: null, overSessionId: null })
    expect(next).toEqual([s('new-9'), g('g1'), s('a')])
  })

  test('moves a session into an empty group', () => {
    const entries = [s('a'), s('b'), g('g1'), g('g2')]
    const next = moveManualSession(entries, { activeId: 'a', targetGroupId: 'g2', overSessionId: null })
    expect(next).toEqual([s('b'), g('g1'), g('g2'), s('a')])
  })

  test('returns the same entries when the over row lives in another region', () => {
    const entries = [g('g1'), s('a'), g('g2'), s('b')]
    expect(
      moveManualSession(entries, { activeId: 'a', targetGroupId: 'g2', overSessionId: 'impossible' })
    ).toBe(entries)
  })

  test('keeps collapsed state and labels through moves', () => {
    const entries = [g('g1', 'Work', true), s('a'), s('b')]
    const next = moveManualSession(entries, { activeId: 'b', targetGroupId: 'g1', overSessionId: 'a' })
    expect(next[0]).toEqual(g('g1', 'Work', true))
  })

  test('dropping between a group header and its first member joins the group', () => {
    const entries = [s('x'), g('g1'), s('a'), s('b')]
    const next = moveManualSession(entries, { activeId: 'x', targetGroupId: 'g1', overSessionId: 'a' })
    expect(next).toEqual([g('g1'), s('x'), s('a'), s('b')])
    // The ungrouped span is now empty; x renders under g1's header.
    expect(buildManualRegions(next).ungroupedIds).toEqual([])
    expect(buildManualRegions(next).groups[0]?.sessionIds).toEqual(['x', 'a', 'b'])
  })

  test('dropping after the last member of a group stays in that group', () => {
    const entries = [g('g1'), s('a'), s('b'), g('g2'), s('c')]
    const next = moveManualSession(entries, {
      activeId: 'c',
      targetGroupId: 'g1',
      overSessionId: 'b',
      placeAfter: true,
    })
    expect(next).toEqual([g('g1'), s('a'), s('b'), s('c'), g('g2')])
    // c's entry sits before g2's entry, so it is g1's member positionally —
    // the drop never leaks into the following group.
    expect(buildManualRegions(next).groups.map((group) => group.sessionIds)).toEqual([
      ['a', 'b', 'c'],
      [],
    ])
  })

  test('dropping above the first session with no group before it lands ungrouped at the top', () => {
    const entries = [s('a'), s('b'), g('g1'), s('c')]
    const next = moveManualSession(entries, { activeId: 'c', targetGroupId: null, overSessionId: 'a' })
    expect(next).toEqual([s('c'), s('a'), s('b'), g('g1')])
    expect(buildManualRegions(next).ungroupedIds).toEqual(['c', 'a', 'b'])
  })
})

describe('moveGroup', () => {
  test('relocates the group entry together with its member block', () => {
    const entries = [s('a'), g('g1', 'Work'), s('b'), s('c'), g('g2', 'Play'), s('d')]
    const next = moveGroup(entries, 'g2', { targetGroupId: 'g1', placeAfter: false })
    expect(next).toEqual([s('a'), g('g2', 'Play'), s('d'), g('g1', 'Work'), s('b'), s('c')])
    // Positional membership follows the blocks: d belongs to g2, b/c to g1,
    // and the region-free 'a' stays ungrouped.
    const regions = buildManualRegions(next)
    expect(regions.ungroupedIds).toEqual(['a'])
    expect(regions.groups.map((group) => group.sessionIds)).toEqual([['d'], ['b', 'c']])
  })

  test('untouched entries keep their identity, so collapse state travels', () => {
    const entries = [g('g1', 'Work', true), s('a'), g('g2', 'Play'), s('b')]
    const next = moveGroup(entries, 'g1', { targetGroupId: 'g2', placeAfter: true })
    expect(next).toEqual([g('g2', 'Play'), s('b'), g('g1', 'Work', true), s('a')])
    expect(next[2]).toBe(entries[0])
    expect(next[3]).toBe(entries[1])
  })

  test('moves downward after the target across non-adjacent groups', () => {
    const entries = [g('g1'), s('a'), g('g2'), s('b'), s('b2'), g('g3'), s('c')]
    const next = moveGroup(entries, 'g1', { targetGroupId: 'g3', placeAfter: true })
    expect(next).toEqual([g('g2'), s('b'), s('b2'), g('g3'), s('c'), g('g1'), s('a')])
    expect(buildManualRegions(next).groups.map((group) => group.id)).toEqual(['g2', 'g3', 'g1'])
  })

  test('adjacent swap works in both directions', () => {
    const entries = [g('g1'), s('a'), g('g2'), s('b')]
    expect(moveGroup(entries, 'g2', { targetGroupId: 'g1', placeAfter: false }))
      .toEqual([g('g2'), s('b'), g('g1'), s('a')])
    expect(moveGroup(entries, 'g1', { targetGroupId: 'g2', placeAfter: true }))
      .toEqual([g('g2'), s('b'), g('g1'), s('a')])
  })

  test('first group moves to last and last to first', () => {
    const entries = [g('g1'), s('a'), g('g2'), s('b'), g('g3'), s('c')]
    expect(moveGroup(entries, 'g1', { targetGroupId: 'g3', placeAfter: true }))
      .toEqual([g('g2'), s('b'), g('g3'), s('c'), g('g1'), s('a')])
    expect(moveGroup(entries, 'g3', { targetGroupId: 'g1', placeAfter: false }))
      .toEqual([g('g3'), s('c'), g('g1'), s('a'), g('g2'), s('b')])
  })

  test('ungrouped entries are never absorbed or orphaned at the boundary', () => {
    const entries = [s('x'), s('y'), g('g1'), s('a'), g('g2'), s('b')]
    // Moving the last group to the front leaves x/y region-free.
    const toFront = moveGroup(entries, 'g2', { targetGroupId: 'g1', placeAfter: false })
    expect(toFront).toEqual([s('x'), s('y'), g('g2'), s('b'), g('g1'), s('a')])
    expect(buildManualRegions(toFront).ungroupedIds).toEqual(['x', 'y'])
    // Moving that group back down leaves them region-free too.
    const back = moveGroup(toFront, 'g2', { targetGroupId: 'g1', placeAfter: true })
    expect(back).toEqual([s('x'), s('y'), g('g1'), s('a'), g('g2'), s('b')])
    expect(buildManualRegions(back).ungroupedIds).toEqual(['x', 'y'])
  })

  test('a single group is a no-op returning the same reference', () => {
    const entries = [s('a'), g('g1'), s('b')]
    expect(moveGroup(entries, 'g1', { targetGroupId: 'g1', placeAfter: true })).toBe(entries)
    expect(moveGroup(entries, 'g1', { targetGroupId: 'g1', placeAfter: false })).toBe(entries)
  })

  test('unknown group or target ids return the same reference', () => {
    const entries = [g('g1'), s('a'), g('g2'), s('b')]
    expect(moveGroup(entries, 'nope', { targetGroupId: 'g2', placeAfter: true })).toBe(entries)
    expect(moveGroup(entries, 'g1', { targetGroupId: 'nope', placeAfter: false })).toBe(entries)
  })

  test('empty groups move as their own one-entry block', () => {
    const entries = [g('g1'), s('a'), g('g2'), g('g3'), s('c')]
    expect(moveGroup(entries, 'g3', { targetGroupId: 'g1', placeAfter: false }))
      .toEqual([g('g3'), s('c'), g('g1'), s('a'), g('g2')])
    expect(moveGroup(entries, 'g2', { targetGroupId: 'g3', placeAfter: true }))
      .toEqual([g('g1'), s('a'), g('g3'), s('c'), g('g2')])
  })
})

describe('group operations', () => {
  test('createManualGroup appends an expanded group with a trimmed label', () => {
    const next = createManualGroup([s('a')], '  Work  ')
    expect(next).toEqual([s('a'), { type: 'group', id: expect.any(String), label: 'Work', collapsed: false }])
    expect(next[1]?.type === 'group' && next[1].id).toMatch(/^group-/)
  })

  test('createManualGroup enforces the group cap', () => {
    const many = Array.from({ length: 50 }, (_, i) => g(`g${i}`))
    expect(createManualGroup(many, 'One more')).toBe(many)
  })

  test('renameManualGroup trims and ignores empty labels', () => {
    const entries = [g('g1', 'Work'), s('a')]
    expect(renameManualGroup(entries, 'g1', '  Deep work ')).toEqual([g('g1', 'Deep work'), s('a')])
    expect(renameManualGroup(entries, 'g1', '   ')).toBe(entries)
    expect(renameManualGroup(entries, 'missing', 'X')).toEqual(entries)
  })

  test('toggleManualGroupCollapsed flips only the target group', () => {
    const entries = [g('g1', 'Work', false), g('g2', 'Play', true)]
    const next = toggleManualGroupCollapsed(entries, 'g1')
    expect(next[0]).toEqual(g('g1', 'Work', true))
    expect(next[1]).toEqual(g('g2', 'Play', true))
    expect(toggleManualGroupCollapsed(entries, 'missing')).toEqual(entries)
  })

  test('deleteManualGroup releases its members to ungrouped in place', () => {
    const entries = [s('a'), g('g1', 'Work'), s('b'), s('c'), g('g2', 'Play')]
    const next = deleteManualGroup(entries, 'g1')
    expect(next).toEqual([s('a'), s('b'), s('c'), g('g2', 'Play')])
    expect(buildManualRegions(next).ungroupedIds).toEqual(['a', 'b', 'c'])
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

describe('pruneManualSessionOrder', () => {
  test('drops stale session entries and keeps groups', () => {
    const entries = [s('a'), g('g1'), s('gone'), s('b')]
    const next = pruneManualSessionOrder(entries, new Set(['a', 'b']))
    expect(next).toEqual([s('a'), g('g1'), s('b')])
  })

  test('keeps empty groups and drops duplicate session entries', () => {
    const entries = [g('g1'), s('a'), s('a')]
    expect(pruneManualSessionOrder(entries, new Set(['a']))).toEqual([g('g1'), s('a')])
  })

  test('returns the same reference when nothing is stale', () => {
    const entries = [s('a'), g('g1')]
    expect(pruneManualSessionOrder(entries, new Set(['a']))).toBe(entries)
  })
})

describe('resolveManualDrop and drop ids', () => {
  const regions = buildManualRegions([s('a'), g('g1'), s('b')])

  test('session rows resolve to their region with the row as target', () => {
    expect(resolveManualDrop(regions, 'a')).toEqual({ targetGroupId: null, overSessionId: 'a' })
    expect(resolveManualDrop(regions, 'b')).toEqual({ targetGroupId: 'g1', overSessionId: 'b' })
  })

  test('headers and empty slots mean append-to-region', () => {
    expect(resolveManualDrop(regions, groupHeaderDropId('g1')))
      .toEqual({ targetGroupId: 'g1', overSessionId: null })
    expect(resolveManualDrop(regions, groupEmptyDropId('g1')))
      .toEqual({ targetGroupId: 'g1', overSessionId: null })
    expect(resolveManualDrop(regions, UNGROUPED_EMPTY_DROP_ID))
      .toEqual({ targetGroupId: null, overSessionId: null })
  })

  test('unknown ids resolve to null', () => {
    expect(resolveManualDrop(regions, 'nowhere')).toBeNull()
  })

  test('drop ids are distinguishable from session ids', () => {
    expect(isManualDropTargetId(groupHeaderDropId('g1'))).toBe(true)
    expect(isManualDropTargetId(groupEmptyDropId('g1'))).toBe(true)
    expect(isManualDropTargetId(UNGROUPED_EMPTY_DROP_ID)).toBe(true)
    expect(isManualDropTargetId('a')).toBe(false)
    expect(isManualDropTargetId('session:@2')).toBe(false)
  })
})
