import { describe, expect, test } from 'bun:test'
import {
  MANUAL_ORDER_MAX_ENTRIES,
  MANUAL_ORDER_MAX_GROUPS,
  SYNCED_SETTINGS_KEYS,
  isSyncedSettingsKey,
  isValidSyncedSetting,
  migrateManualSessionOrder,
  type ManualSessionOrder,
  type SyncedSettingsKey,
} from '../syncedSettings'

describe('synced sidebarAnchor', () => {
  test('is a synced key', () => {
    expect(SYNCED_SETTINGS_KEYS).toContain('sidebarAnchor')
    expect(isSyncedSettingsKey('sidebarAnchor')).toBe(true)
  })

  test('accepts only top or bottom', () => {
    expect(isValidSyncedSetting('sidebarAnchor', 'top')).toBe(true)
    expect(isValidSyncedSetting('sidebarAnchor', 'bottom')).toBe(true)
    for (const value of ['middle', '', null, undefined, 1, true, ['top']]) {
      expect(isValidSyncedSetting('sidebarAnchor', value)).toBe(false)
    }
  })
})

describe('synced theme', () => {
  test('accepts dark, light and system only', () => {
    expect(isValidSyncedSetting('theme', 'dark')).toBe(true)
    expect(isValidSyncedSetting('theme', 'light')).toBe(true)
    expect(isValidSyncedSetting('theme', 'system')).toBe(true)
    for (const value of ['auto', '', null, undefined, 0, true]) {
      expect(isValidSyncedSetting('theme', value)).toBe(false)
    }
  })
})

describe('synced boolean prefs', () => {
  const keys: SyncedSettingsKey[] = [
    'showProjectName',
    'showLastUserMessage',
    'showSessionIdPrefix',
    'soundOnPermission',
    'soundOnIdle',
  ]

  test.each(keys)('%s is a synced key accepting only booleans', (raw) => {
    const key = raw as SyncedSettingsKey
    expect(SYNCED_SETTINGS_KEYS).toContain(key)
    expect(isSyncedSettingsKey(key)).toBe(true)
    expect(isValidSyncedSetting(key, true)).toBe(true)
    expect(isValidSyncedSetting(key, false)).toBe(true)
    for (const value of ['true', 1, 0, null, undefined, {}]) {
      expect(isValidSyncedSetting(key, value)).toBe(false)
    }
  })
})

describe('synced manualSessionOrder', () => {
  const validV2: ManualSessionOrder = {
    version: 2,
    order: ['session:@2', 'group-1', 'abc123'],
    groups: [
      { id: 'group-1', label: 'Work', collapsed: false, members: ['abc123'] },
    ],
  }

  test('is a synced key', () => {
    expect(SYNCED_SETTINGS_KEYS).toContain('manualSessionOrder')
    expect(isSyncedSettingsKey('manualSessionOrder')).toBe(true)
  })

  test('accepts the v2 object shape', () => {
    expect(isValidSyncedSetting('manualSessionOrder', validV2)).toBe(true)
    expect(isValidSyncedSetting('manualSessionOrder', { version: 2, order: [], groups: [] })).toBe(true)
  })

  test('accepts the legacy shapes for backwards tolerance', () => {
    expect(isValidSyncedSetting('manualSessionOrder', ['session:@2', 'abc123'])).toBe(true)
    expect(isValidSyncedSetting('manualSessionOrder', [
      { type: 'session', id: 'session:@2' },
      { type: 'group', id: 'group-1', label: 'Work', collapsed: false },
    ])).toBe(true)
    expect(isValidSyncedSetting('manualSessionOrder', [])).toBe(true)
  })

  test('rejects malformed entries and garbage', () => {
    expect(isValidSyncedSetting('manualSessionOrder', [{ type: 'bogus', id: 'x' }])).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', [{ type: 'session' }])).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', [{ type: 'session', id: '' }])).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', [
      { type: 'group', id: 'g', label: '  ', collapsed: false },
    ])).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', [
      { type: 'group', id: 'g', label: 'ok', collapsed: 'yes' },
    ])).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', ['a', 42])).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', 'session:@2')).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', null)).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', undefined)).toBe(false)
  })

  test('rejects broken v2 structure', () => {
    expect(isValidSyncedSetting('manualSessionOrder', { ...validV2, version: 3 })).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', { ...validV2, version: 2, order: 'nope' })).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', { version: 2, order: [], groups: 'nope' })).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', {
      version: 2,
      order: [],
      groups: [{ id: 'g', label: '', collapsed: false, members: [] }],
    })).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', {
      version: 2,
      order: [],
      groups: [{ id: 'g', label: 'ok', collapsed: false, members: 'nope' }],
    })).toBe(false)
  })

  test('caps entries and groups', () => {
    const many = Array.from({ length: MANUAL_ORDER_MAX_ENTRIES + 1 }, (_, i) => `s${i}`)
    expect(isValidSyncedSetting('manualSessionOrder', {
      version: 2,
      order: many,
      groups: [],
    })).toBe(false)
    const manyGroups = Array.from({ length: MANUAL_ORDER_MAX_GROUPS + 1 }, (_, i) => ({
      id: `g${i}`,
      label: `g${i}`,
      collapsed: false,
      members: [],
    }))
    expect(isValidSyncedSetting('manualSessionOrder', {
      version: 2,
      order: [],
      groups: manyGroups,
    })).toBe(false)
    const manyStrings = Array.from({ length: MANUAL_ORDER_MAX_ENTRIES + 1 }, (_, i) => `s${i}`)
    expect(isValidSyncedSetting('manualSessionOrder', manyStrings)).toBe(false)
  })
})

describe('migrateManualSessionOrder', () => {
  test('converts the legacy string array to an ungrouped v2 order', () => {
    expect(migrateManualSessionOrder(['session:@7', 'abc123'])).toEqual({
      version: 2,
      order: ['session:@7', 'abc123'],
      groups: [],
    })
  })

  test('a legacy string array with one invalid key keeps the rest', () => {
    expect(migrateManualSessionOrder(['', 'session:@7', 'x'.repeat(600)])).toEqual({
      version: 2,
      order: ['session:@7'],
      groups: [],
    })
  })

  test('converts the tagged positional array: contiguous blocks become member lists', () => {
    const legacy = [
      { type: 'session', id: 'a' },
      { type: 'group', id: 'group-1', label: 'Work', collapsed: true },
      { type: 'session', id: 'b' },
      { type: 'session', id: 'c' },
      { type: 'group', id: 'group-2', label: 'Play', collapsed: false },
      { type: 'session', id: 'd' },
    ]
    expect(migrateManualSessionOrder(legacy)).toEqual({
      version: 2,
      // Display order preserved: group ids at their entry positions, the
      // ungrouped 'a' keeps its slot; members moved into their groups.
      order: ['a', 'group-1', 'group-2'],
      groups: [
        { id: 'group-1', label: 'Work', collapsed: true, members: ['b', 'c'] },
        { id: 'group-2', label: 'Play', collapsed: false, members: ['d'] },
      ],
    })
  })

  test('a tagged array with no groups converts to a plain ungrouped order', () => {
    expect(migrateManualSessionOrder([{ type: 'session', id: 'a' }, { type: 'session', id: 'b' }]))
      .toEqual({ version: 2, order: ['a', 'b'], groups: [] })
  })

  test('passes an already-migrated v2 value through unchanged (same reference)', () => {
    const v2: ManualSessionOrder = {
      version: 2,
      order: ['a', 'group-1'],
      groups: [{ id: 'group-1', label: 'Work', collapsed: true, members: ['b'] }],
    }
    expect(migrateManualSessionOrder(v2)).toBe(v2)
  })

  test('repairs a v2 value that breaks the membership invariants', () => {
    const broken: ManualSessionOrder = {
      version: 2,
      // 'b' is claimed twice and also sits in order; 'group-2' is missing
      // from order.
      order: ['a', 'b', 'group-1'],
      groups: [
        { id: 'group-1', label: 'Work', collapsed: false, members: ['b', 'c'] },
        { id: 'group-2', label: 'Play', collapsed: false, members: ['d'] },
      ],
    }
    expect(migrateManualSessionOrder(broken)).toEqual({
      version: 2,
      order: ['a', 'group-1', 'group-2'],
      groups: [
        { id: 'group-1', label: 'Work', collapsed: false, members: ['b', 'c'] },
        { id: 'group-2', label: 'Play', collapsed: false, members: ['d'] },
      ],
    })
  })

  test('drops garbage instead of inventing state', () => {
    expect(migrateManualSessionOrder('session:@7')).toEqual({ version: 2, order: [], groups: [] })
    expect(migrateManualSessionOrder(null)).toEqual({ version: 2, order: [], groups: [] })
    expect(migrateManualSessionOrder(undefined)).toEqual({ version: 2, order: [], groups: [] })
    expect(migrateManualSessionOrder(['a', 42])).toEqual({ version: 2, order: [], groups: [] })
    expect(migrateManualSessionOrder([{ type: 'session' }])).toEqual({ version: 2, order: [], groups: [] })
    expect(migrateManualSessionOrder({ version: 'two', order: [], groups: [] })).toEqual({
      version: 2,
      order: [],
      groups: [],
    })
    expect(migrateManualSessionOrder([])).toEqual({ version: 2, order: [], groups: [] })
  })

  test('round-trips: migrated output revalidates and re-migrates to itself', () => {
    const migrated = migrateManualSessionOrder(['session:@7', 'abc123'])
    expect(isValidSyncedSetting('manualSessionOrder', migrated)).toBe(true)
    expect(migrateManualSessionOrder(migrated)).toEqual(migrated)
    const fromLegacy = migrateManualSessionOrder([
      { type: 'group', id: 'g1', label: 'Work', collapsed: false },
      { type: 'session', id: 'a' },
    ])
    expect(isValidSyncedSetting('manualSessionOrder', fromLegacy)).toBe(true)
    expect(migrateManualSessionOrder(fromLegacy)).toEqual(fromLegacy)
  })

  test('drops empty-string and oversized keys from legacy arrays', () => {
    expect(migrateManualSessionOrder(['', 'session:@7'])).toEqual({
      version: 2,
      order: ['session:@7'],
      groups: [],
    })
    expect(migrateManualSessionOrder(['a'.repeat(513)])).toEqual({ version: 2, order: [], groups: [] })
  })
})
