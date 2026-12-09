import { describe, expect, test } from 'bun:test'
import {
  MANUAL_ORDER_MAX_ENTRIES,
  SYNCED_SETTINGS_KEYS,
  isSyncedSettingsKey,
  isValidSyncedSetting,
  migrateManualSessionOrder,
  type ManualSessionOrderEntry,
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
  const validEntries = [
    { type: 'session', id: 'session:@2' },
    { type: 'group', id: 'group-1', label: 'Work', collapsed: false },
    { type: 'session', id: 'abc123' },
    { type: 'group', id: 'group-2', label: 'Play', collapsed: true },
  ]

  test('is a synced key', () => {
    expect(SYNCED_SETTINGS_KEYS).toContain('manualSessionOrder')
    expect(isSyncedSettingsKey('manualSessionOrder')).toBe(true)
  })

  test('accepts the tagged entry shape', () => {
    expect(isValidSyncedSetting('manualSessionOrder', validEntries)).toBe(true)
    expect(isValidSyncedSetting('manualSessionOrder', [])).toBe(true)
  })

  test('accepts the legacy plain string shape for backwards tolerance', () => {
    expect(isValidSyncedSetting('manualSessionOrder', ['session:@2', 'abc123'])).toBe(true)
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

  test('caps the entry count like the legacy string cap', () => {
    const many = Array.from({ length: MANUAL_ORDER_MAX_ENTRIES + 1 }, (_, i) => ({ type: 'session', id: `s${i}` }))
    expect(isValidSyncedSetting('manualSessionOrder', many)).toBe(false)
    expect(isValidSyncedSetting('manualSessionOrder', many.slice(0, MANUAL_ORDER_MAX_ENTRIES))).toBe(true)
    const manyStrings = Array.from({ length: MANUAL_ORDER_MAX_ENTRIES + 1 }, (_, i) => `s${i}`)
    expect(isValidSyncedSetting('manualSessionOrder', manyStrings)).toBe(false)
  })
})

describe('migrateManualSessionOrder', () => {
  test('converts the legacy string array to session entries in order', () => {
    expect(migrateManualSessionOrder(['session:@7', 'abc123'])).toEqual([
      { type: 'session', id: 'session:@7' },
      { type: 'session', id: 'abc123' },
    ])
  })

  test('passes an already-migrated array through unchanged', () => {
    const entries: ManualSessionOrderEntry[] = [
      { type: 'session', id: 'a' },
      { type: 'group', id: 'group-1', label: 'Work', collapsed: true },
    ]
    expect(migrateManualSessionOrder(entries)).toBe(entries)
  })

  test('drops garbage instead of inventing entries', () => {
    expect(migrateManualSessionOrder('session:@7')).toEqual([])
    expect(migrateManualSessionOrder(null)).toEqual([])
    expect(migrateManualSessionOrder(undefined)).toEqual([])
    expect(migrateManualSessionOrder(['a', 42])).toEqual([])
    expect(migrateManualSessionOrder([{ type: 'session' }])).toEqual([])
    expect(migrateManualSessionOrder([])).toEqual([])
  })

  test('round-trips: migrated output revalidates and re-migrates to itself', () => {
    const migrated = migrateManualSessionOrder(['session:@7', 'abc123'])
    expect(isValidSyncedSetting('manualSessionOrder', migrated)).toBe(true)
    expect(migrateManualSessionOrder(migrated)).toEqual(migrated)
  })

  test('drops empty-string keys from legacy arrays', () => {
    expect(migrateManualSessionOrder(['', 'session:@7'])).toEqual([])
    expect(migrateManualSessionOrder(['a'.repeat(513)])).toEqual([])
  })
})
