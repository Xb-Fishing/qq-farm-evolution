// Run with: node --experimental-strip-types --test web/test/theme-mode.test.mjs
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Uses the repository’s built-in Node test runner.
import { test } from 'node:test'

// --- Minimal DOM / browser mocks, installed before calling theme helpers ---
const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.has(key) ? storage.get(key) : null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
  clear: () => storage.clear(),
}

const listeners = new Set()
let systemDark = false
const media = {
  get matches() { return systemDark },
  addEventListener: (_type, fn) => listeners.add(fn),
  removeEventListener: (_type, fn) => listeners.delete(fn),
}
globalThis.window = {
  matchMedia: query => query === '(prefers-color-scheme: dark)' ? media : { matches: false },
}

const classes = new Set()
const props = new Map()
globalThis.document = {
  documentElement: {
    style: {
      setProperty: (k, v) => props.set(k, v),
      set colorScheme(v) { props.set('color-scheme', v) },
      get colorScheme() { return props.get('color-scheme') },
    },
    classList: {
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
  },
}

function setSystemDark(value) {
  systemDark = value
  for (const fn of [...listeners]) fn()
}

const theme = await import('../src/utils/theme.ts')

test('manual mode is the default and never reads the system scheme', () => {
  storage.clear()
  setSystemDark(true)
  assert.equal(theme.readSavedThemeMode(), 'manual')
  assert.equal(theme.resolveInitialTheme(), 'light-blue')
  assert.equal(theme.applyThemeToDocument('light-green'), 'light-green')
  assert.equal(props.get('color-scheme'), 'light')
  assert.equal(classes.has('dark'), false)
})

test('auto mode resolves the paired dark/light palette from the system scheme', () => {
  storage.clear()
  theme.saveTheme('light-green')
  theme.saveThemeMode('auto')
  setSystemDark(false)
  assert.equal(theme.resolveInitialTheme(), 'light-green')
  setSystemDark(true)
  assert.equal(theme.resolveInitialTheme(), 'dark-teal')
  assert.equal(theme.systemPrefersDark(), true)
})

test('auto mode tracks live system changes and restores cleanly', () => {
  storage.clear()
  theme.saveTheme('light-blue')
  theme.saveThemeMode('auto')
  const seen = []
  const stop = theme.watchSystemTheme(() => seen.push(theme.systemPrefersDark()))
  setSystemDark(true)
  setSystemDark(false)
  assert.deepEqual(seen, [true, false])
  stop()
  setSystemDark(true)
  assert.deepEqual(seen, [true, false], 'listener removed after stop()')
})

test('applyThemeToDocument syncs color-scheme and dark class for both palettes', () => {
  theme.applyThemeToDocument('dark-purple')
  assert.equal(props.get('color-scheme'), 'dark')
  assert.equal(classes.has('dark'), true)
  theme.applyThemeToDocument('light-pink')
  assert.equal(props.get('color-scheme'), 'light')
  assert.equal(classes.has('dark'), false)
})

test('theme pair persistence validates light/dark roles and drives auto first frame', () => {
  storage.clear()
  assert.equal(theme.readSavedThemePair(), null)
  theme.saveThemePair({ light: 'light-pink', dark: 'dark-purple' })
  assert.deepEqual(theme.readSavedThemePair(), { light: 'light-pink', dark: 'dark-purple' })
  theme.saveThemeMode('auto')
  theme.saveTheme('light-blue')
  setSystemDark(false)
  assert.equal(theme.resolveInitialTheme(), 'light-pink')
  setSystemDark(true)
  assert.equal(theme.resolveInitialTheme(), 'dark-purple')

  // Reject corrupted / swapped pairs.
  storage.set(theme.THEME_LIGHT_KEY, 'dark-purple')
  assert.equal(theme.readSavedThemePair(), null)
  storage.set(theme.THEME_LIGHT_KEY, 'light-pink')
  storage.set(theme.THEME_DARK_KEY, 'light-blue')
  assert.equal(theme.readSavedThemePair(), null)
})
