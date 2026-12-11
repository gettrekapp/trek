// scripts/appSettings.test.mjs — the app-wide settings file and its patches, field by field, and
// the plugins' per-app preferences (plugin system phase 1), with 0.2.x's voiceActive moved into them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_APP_SETTINGS, MAX_ALLOWED_SERVERS, MAX_PLUGIN_PREFS, MAX_THEME_CHOICES, parseAppSettings } from '../src/shared/appSettings.ts'

const DEFAULTS = { showNotifications: true, stopLocalServerOnQuit: false, plugins: {}, update: {}, themes: {}, allowedPlugins: {} }

test('notifications are on and stopping Local on quit is off by default; a missing, corrupt or mistyped file reads as the defaults', () => {
  assert.deepEqual(DEFAULT_APP_SETTINGS, DEFAULTS)
  for (const raw of [undefined, null, 'x', 1, [], {}, { showNotifications: 'no', stopLocalServerOnQuit: 1, voiceActive: 0, plugins: [] }]) {
    assert.deepEqual(parseAppSettings(raw), DEFAULTS, JSON.stringify(raw))
  }
  assert.deepEqual(parseAppSettings({ showNotifications: false, other: 1 }), { ...DEFAULTS, showNotifications: false }, 'unknown keys are dropped')
})

test('a patch changes only the fields it carries, over the current settings', () => {
  const current = { showNotifications: false, stopLocalServerOnQuit: true, plugins: { voice: { active: true } }, update: {}, themes: {}, allowedPlugins: {} }
  assert.deepEqual(parseAppSettings({}, current), current)
  assert.deepEqual(parseAppSettings({ showNotifications: true }, current), { ...current, showNotifications: true })
  assert.deepEqual(parseAppSettings({ stopLocalServerOnQuit: false }, current), { ...current, stopLocalServerOnQuit: false })
  assert.deepEqual(parseAppSettings({ showNotifications: 0 }, current), current)
})

test("plugin preferences merge per plugin and key; null removes a key, and a plugin left with none", () => {
  const current = { ...DEFAULTS, plugins: { voice: { active: true, volume: 3 }, other: { x: 'a' } } }
  assert.deepEqual(parseAppSettings({ plugins: { voice: { active: false } } }, current).plugins, { voice: { active: false, volume: 3 }, other: { x: 'a' } })
  assert.deepEqual(parseAppSettings({ plugins: { voice: { volume: null } } }, current).plugins, { voice: { active: true }, other: { x: 'a' } })
  assert.deepEqual(parseAppSettings({ plugins: { other: { x: null } } }, current).plugins, { voice: { active: true, volume: 3 } })
  // Not plugin ids, not objects, values of other kinds: ignored.
  const ignored = { Bad: { a: 1 }, voice: { obj: {}, arr: [], nan: Number.NaN, inf: Infinity, ninf: -Infinity, long: 'x'.repeat(257), ['k'.repeat(257)]: 1 }, other: 'x', ['__proto__']: { a: 1 } }
  assert.deepEqual(parseAppSettings({ plugins: ignored }, current).plugins, current.plugins)
  // At most MAX_PLUGIN_PREFS keys per plugin; changing an existing one still works when full.
  const full = Object.fromEntries(Array.from({ length: MAX_PLUGIN_PREFS }, (_, i) => [`k${i}`, i]))
  const many = parseAppSettings({ plugins: { p: { ...full, extra: 1 } } }).plugins.p
  assert.equal(Object.keys(many).length, MAX_PLUGIN_PREFS)
  assert.equal(parseAppSettings({ plugins: { p: { k0: 'changed' } } }, { ...DEFAULTS, plugins: { p: full } }).plugins.p.k0, 'changed')
  // A key 256 characters long is kept.
  assert.equal(parseAppSettings({ plugins: { p: { ['k'.repeat(256)]: 1 } } }).plugins.p['k'.repeat(256)], 1)
  // A patch's removals apply before its additions: at the cap, a new key and a removed one keep the new key, in either order.
  const atCap = { ...DEFAULTS, plugins: { p: full } }
  for (const patch of [{ k32: 1, k0: null }, { k0: null, k32: 1 }]) {
    const after = parseAppSettings({ plugins: { p: patch } }, atCap).plugins.p
    assert.equal(after.k32, 1, JSON.stringify(patch))
    assert.equal('k0' in after, false)
    assert.equal(Object.keys(after).length, MAX_PLUGIN_PREFS)
  }
})

test("0.2.x's voiceActive becomes the voice plugin's active, in a file or a patch, unless it has its own", () => {
  assert.deepEqual(parseAppSettings({ showNotifications: true, voiceActive: false }), { ...DEFAULTS, plugins: { voice: { active: false } } })
  assert.deepEqual(parseAppSettings({ voiceActive: false }, { ...DEFAULTS, plugins: { voice: { active: true } } }).plugins, { voice: { active: false } })
  assert.deepEqual(parseAppSettings({ voiceActive: false, plugins: { voice: { active: true } } }).plugins, { voice: { active: true } })
  assert.deepEqual(parseAppSettings({ voiceActive: false, plugins: { voice: { volume: 3 } } }).plugins, { voice: { volume: 3, active: false } }, 'a voice plugin without its own active takes it')
  assert.equal('voiceActive' in parseAppSettings({ voiceActive: true }), false, 'not kept: the next write drops it')
})

test('the update preferences: a skipped version and the last check time, each kept only when well formed', () => {
  assert.deepEqual(parseAppSettings({ update: { skippedVersion: '0.4.1', lastCheckAt: 1000 } }).update, { skippedVersion: '0.4.1', lastCheckAt: 1000 })
  for (const update of [null, 'x', [], { skippedVersion: 5 }, { skippedVersion: 'latest' }, { skippedVersion: 'v0.4.1' }, { lastCheckAt: '1' }, { lastCheckAt: -1 }, { lastCheckAt: Infinity }]) {
    assert.deepEqual(parseAppSettings({ update }).update, {}, JSON.stringify(update))
  }
  assert.deepEqual(parseAppSettings({ update: { skippedVersion: '1.0.0-rc.1' } }).update, { skippedVersion: '1.0.0-rc.1' })
})

test('an update patch changes only the keys it carries; null removes one', () => {
  const current = { ...DEFAULTS, update: { skippedVersion: '0.4.1', lastCheckAt: 1000 } }
  assert.deepEqual(parseAppSettings({}, current).update, current.update)
  assert.deepEqual(parseAppSettings({ update: { lastCheckAt: 2000 } }, current).update, { skippedVersion: '0.4.1', lastCheckAt: 2000 })
  assert.deepEqual(parseAppSettings({ update: { skippedVersion: null } }, current).update, { lastCheckAt: 1000 })
  assert.deepEqual(parseAppSettings({ update: { skippedVersion: 'bad' } }, current).update, current.update)
  assert.deepEqual(parseAppSettings({ showNotifications: false }, current).update, current.update)
})

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

test('theme choices merge per key; null removes one; a bad key, id or hash is ignored', () => {
  const current = { ...DEFAULTS, themes: { 'local:p1': { id: 'nord', sha256: SHA_A }, 'local:p2': { id: 'gruv', sha256: SHA_B } } }
  assert.deepEqual(parseAppSettings({}, current).themes, current.themes)
  assert.deepEqual(parseAppSettings({ themes: { 'local:p1': { id: 'gruv', sha256: SHA_B, extra: 1 } } }, current).themes, {
    'local:p2': { id: 'gruv', sha256: SHA_B },
    'local:p1': { id: 'gruv', sha256: SHA_B }
  })
  assert.deepEqual(parseAppSettings({ themes: { 'local:p1': null } }, current).themes, { 'local:p2': { id: 'gruv', sha256: SHA_B } })
  for (const bad of [{ id: 'Nord', sha256: SHA_A }, { id: 'nord', sha256: 'abc' }, { id: 'nord', sha256: SHA_A.toUpperCase() }, { id: 'nord' }, 'nord', 1, []]) {
    assert.deepEqual(parseAppSettings({ themes: { 'local:p1': bad } }, current).themes, current.themes, JSON.stringify(bad))
  }
  assert.deepEqual(parseAppSettings({ themes: { '': { id: 'nord', sha256: SHA_A }, ['k'.repeat(257)]: { id: 'nord', sha256: SHA_A } } }, current).themes, current.themes)
  assert.deepEqual(parseAppSettings({ themes: [] }, current).themes, current.themes)
  assert.deepEqual(parseAppSettings({ themes: { 'web:p': { id: 'nord', sha256: SHA_A } } }).themes, { 'web:p': { id: 'nord', sha256: SHA_A } }, 'a stored file reads the same way')
})

test('theme choices are capped: the oldest go first, and a key set again counts as new', () => {
  const full = {}
  for (let i = 0; i < MAX_THEME_CHOICES; i++) full[`s:p${i}`] = { id: 'nord', sha256: SHA_A }
  const again = parseAppSettings({ themes: { 's:p0': { id: 'gruv', sha256: SHA_B } } }, { ...DEFAULTS, themes: full }).themes
  assert.equal(Object.keys(again).length, MAX_THEME_CHOICES)
  assert.equal(Object.keys(again).at(-1), 's:p0')
  const more = parseAppSettings({ themes: { 's:new': { id: 'nord', sha256: SHA_A } } }, { ...DEFAULTS, themes: again }).themes
  assert.equal(Object.keys(more).length, MAX_THEME_CHOICES)
  assert.equal('s:p1' in more, false, 'the oldest was dropped')
  assert.deepEqual(more['s:p0'], { id: 'gruv', sha256: SHA_B })
  assert.deepEqual(more['s:new'], { id: 'nord', sha256: SHA_A })
})

test('a theme choice under an own __proto__ key changes nothing and pollutes nothing', () => {
  const current = { ...DEFAULTS, themes: { 'local:p1': { id: 'nord', sha256: SHA_A } } }
  const themes = JSON.parse(`{"__proto__": {"id": "gruv", "sha256": "${SHA_B}", "polluted": true}}`)
  assert.ok(Object.hasOwn(themes, '__proto__'), 'an own key, as JSON.parse makes it')
  for (const patch of [{ themes }, JSON.parse(`{"themes": {"__proto__": null}}`)]) {
    for (const result of [parseAppSettings(patch, current).themes, parseAppSettings({ themes: { ...current.themes, ...patch.themes } }).themes]) {
      assert.deepEqual(result, current.themes)
      assert.deepEqual(Object.keys(result), ['local:p1'])
      assert.equal(Object.getPrototypeOf(result), Object.prototype, "the result's prototype is Object's own")
      assert.equal(Object.hasOwn(result, '__proto__'), false)
      assert.equal(result.id, undefined)
    }
  }
  assert.equal({}.polluted, undefined)
  assert.equal({}.id, undefined)
  assert.equal({}.sha256, undefined)
})

test('a stored file with more theme choices than the cap reads as its last ones', () => {
  const stored = {}
  for (let i = 0; i < MAX_THEME_CHOICES + 7; i++) stored[`s:p${i}`] = { id: 'nord', sha256: SHA_A }
  const read = parseAppSettings({ themes: stored }).themes
  assert.equal(Object.keys(read).length, MAX_THEME_CHOICES)
  assert.deepEqual(Object.keys(read), Object.keys(stored).slice(-MAX_THEME_CHOICES))
  assert.equal(Object.keys(read)[0], 's:p7')
  assert.equal(Object.keys(read).at(-1), `s:p${MAX_THEME_CHOICES + 6}`)
})

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

test('allowedPlugins: allowed client hashes per server entry and plugin; null removes a plugin, or a whole server', () => {
  let s = parseAppSettings({ allowedPlugins: { 'local': { prapps: HASH_A } } })
  assert.deepEqual(s.allowedPlugins, { local: { prapps: HASH_A } })
  s = parseAppSettings({ allowedPlugins: { local: { other: HASH_B } } }, s)
  assert.deepEqual(s.allowedPlugins, { local: { prapps: HASH_A, other: HASH_B } }, 'merged per plugin')
  s = parseAppSettings({ allowedPlugins: { local: { prapps: null } } }, s)
  assert.deepEqual(s.allowedPlugins, { local: { other: HASH_B } })
  s = parseAppSettings({ allowedPlugins: { local: null } }, s)
  assert.deepEqual(s.allowedPlugins, {})
})

test('allowedPlugins: ids that are not plugin ids, hashes that are not sha256 hex and bad server keys are ignored', () => {
  const s = parseAppSettings({ allowedPlugins: { local: { 'Bad Id': HASH_A, ok: 'nothex', fine: HASH_A }, '': { x: HASH_A }, __proto__: { y: HASH_A }, nope: 'x' } })
  assert.deepEqual(s.allowedPlugins, { local: { fine: HASH_A } })
})

test('allowedPlugins: past the cap of servers, the oldest set go first', () => {
  let s = parseAppSettings({})
  for (let i = 0; i <= MAX_ALLOWED_SERVERS; i++) s = parseAppSettings({ allowedPlugins: { [`s${i}`]: { p: HASH_A } } }, s)
  assert.equal(Object.keys(s.allowedPlugins).length, MAX_ALLOWED_SERVERS)
  assert.equal(Object.hasOwn(s.allowedPlugins, 's0'), false)
})
