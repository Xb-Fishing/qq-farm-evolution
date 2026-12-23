// Run with: node --experimental-strip-types --test web/test/theme-store.test.mjs
// Bundles the Pinia store with esbuild so @/ aliases resolve, then exercises the
// real store logic against minimal DOM/browser mocks.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
// eslint-disable-next-line test/no-import-node-test -- Uses the repository’s built-in Node test runner.
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'

const testDir = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(testDir, '..')
const require = createRequire(import.meta.url)
const { build } = createRequire(require.resolve('vite'))('esbuild')
const bundlePath = join(testDir, `.theme-store-${process.pid}.mjs`)

await build({
  entryPoints: [join(webDir, 'src/stores/app.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  alias: { '@': join(webDir, 'src') },
  external: ['pinia', 'vue'],
  outfile: bundlePath,
  logLevel: 'silent',
  plugins: [{
    name: 'stub-api',
    setup(api) {
      api.onResolve({ filter: /^@\/api$/ }, () => ({ path: 'stub-api', namespace: 'stub' }))
      api.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export default { get: () => Promise.resolve({ data: {} }) }',
        loader: 'js',
      }))
    },
  }],
})

after(() => rmSync(bundlePath, { force: true }))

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

const { useAppStore } = await import(pathToFileURL(bundlePath).href)

function freshStore() {
  storage.clear()
  listeners.clear()
  systemDark = false
  setActivePinia(createPinia())
  return useAppStore()
}

test('picking a palette in auto mode keeps follow-system enabled and remembers the pair', () => {
  const store = freshStore()
  store.setThemeMode('auto')
  assert.equal(store.themeMode, 'auto')
  assert.equal(store.currentTheme, 'light-blue')

  // Pick a light palette while the system is light.
  store.applyTheme('light-pink')
  assert.equal(store.themeMode, 'auto', 'follow-system stays enabled after manual palette pick')
  assert.equal(storage.get('ui_theme_mode'), 'auto')
  assert.equal(store.currentTheme, 'light-pink')
  assert.equal(storage.get('ui_theme_light'), 'light-pink')
  assert.equal(storage.get('ui_theme_dark'), 'dark-blue')
  assert.equal(listeners.size, 1, 'system theme listener is still active')

  // Pick a dark palette while the system is light: updates the dark slot, stays auto.
  store.applyTheme('dark-purple')
  assert.equal(store.themeMode, 'auto')
  assert.equal(storage.get('ui_theme_mode'), 'auto')
  assert.equal(storage.get('ui_theme_dark'), 'dark-purple')
  assert.equal(storage.get('ui_theme_light'), 'light-pink')
  assert.equal(listeners.size, 1)

  // System switching to dark applies the remembered dark palette.
  setSystemDark(true)
  assert.equal(store.currentTheme, 'dark-purple')
  assert.equal(store.themeMode, 'auto')

  // System switching back to light applies the remembered light palette.
  setSystemDark(false)
  assert.equal(store.currentTheme, 'light-pink')
  assert.equal(store.themeMode, 'auto')
})

test('explicit manual mode still stops following the system', () => {
  const store = freshStore()
  store.setThemeMode('auto')
  store.setThemeMode('manual')
  assert.equal(store.themeMode, 'manual')
  assert.equal(storage.get('ui_theme_mode'), 'manual')
  assert.equal(listeners.size, 0)

  store.applyTheme('light-green')
  assert.equal(store.themeMode, 'manual')
  assert.equal(store.currentTheme, 'light-green')
  setSystemDark(true)
  assert.equal(store.currentTheme, 'light-green', 'system changes do not affect manual mode')
})

test('auto mode survives a reload with the remembered pair', () => {
  const first = freshStore()
  first.setThemeMode('auto')
  first.applyTheme('light-pink')
  first.applyTheme('dark-purple')
  assert.equal(storage.get('ui_theme_mode'), 'auto')

  // Re-create the store without clearing storage (simulates page reload).
  setActivePinia(createPinia())
  const reloaded = useAppStore()
  assert.equal(reloaded.themeMode, 'auto')
  assert.equal(reloaded.currentTheme, 'light-pink')
  setSystemDark(true)
  assert.equal(reloaded.currentTheme, 'dark-purple')
})
