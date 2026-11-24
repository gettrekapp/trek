// scripts/devPages.test.mjs — plugins' dev pages under `npm run dev`: the dev server's path resolver
// and sprite step (scripts/vite-plugin-dev-pages.mjs, and the plugin on a real Vite server), and the
// main process's check of a page to open and its window's navigation (src/main/devPageRules.ts),
// that a plugin's host has no openDevPage outside the dev server, and the campsite's test scene's URL
// state and harness query (plugins/campsite/dev/sceneState.ts; the page itself:
// scripts/campsite-scene-check.mjs, which needs Chrome).
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { devPagePath, devPages, regenerateSprites, spriteWatcher } from './vite-plugin-dev-pages.mjs'
import { buildGenerated } from './campsite-sprites.mjs'
import { writePng } from './campsite-sprites/png.mjs'
import { appWindowFor, devPageUrl, isDevServerUrl } from '../src/main/devPageRules.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEV = join(root, 'plugins/campsite/dev')
const quiet = { log: () => {}, error: () => {} }

test('devPagePath: a plugin dev folder file resolves, its query dropped', () => {
  assert.equal(devPagePath(root, '/__plugin-dev/campsite/index.html'), join(DEV, 'index.html'))
  assert.equal(devPagePath(root, '/__plugin-dev/campsite/index.html?scenario=few&at=x'), join(DEV, 'index.html'))
  assert.equal(devPagePath(root, '/__plugin-dev/campsite/harness.tsx'), join(DEV, 'harness.tsx'))
})

test('devPagePath: traversal, odd names, unknown plugins and missing files give null', () => {
  for (const url of [
    '/__plugin-dev/../x',
    '/__plugin-dev/campsite/../../package.json',
    '/__plugin-dev/campsite/../manifest.ts',
    '/__plugin-dev/campsite/%2e%2e/%2e%2e/package.json',
    '/__plugin-dev/campsite/./index.html',
    '/__plugin-dev/campsite//index.html',
    '/__plugin-dev/campsite/',
    '/__plugin-dev/campsite',
    '/__plugin-dev/nope/index.html',
    '/__plugin-dev/Campsite/index.html',
    '/__plugin-dev/campsite/missing.html',
    '/__plugin-dev/campsite/a\\b.html',
    '/elsewhere/campsite/index.html',
    '',
    undefined
  ])
    assert.equal(devPagePath(root, url), null, String(url))
})

/** A temp copy of the campsite's sprites, and a build that writes into the temp folder */
function tempSprites(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-dev-sprites-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sprites = join(dir, 'sprites')
  cpSync(join(root, 'plugins/campsite/sprites'), sprites, { recursive: true })
  const out = join(dir, 'out')
  // buildGenerated's paths are the repo's generated files: the same texts, written under out/
  const build = () => buildGenerated(sprites).map(([file, text]) => [join(out, file.split(/[\\/]/).pop()), text])
  return { sprites, out, build }
}

test('regenerateSprites: a good folder writes its generated files, then nothing when unchanged', async (t) => {
  const { out, build } = tempSprites(t)
  mkdirSync(out)
  const first = await regenerateSprites(root, quiet, { builds: { campsite: build } })
  assert.equal(first.error, undefined)
  assert.deepEqual(first.wrote.map((f) => f.split(/[\\/]/).pop()).sort(), ['spriteMeta.gen.ts', 'sprites.gen.ts'])
  assert.ok(readFileSync(join(out, 'sprites.gen.ts'), 'utf8').includes('export const SHEETS'))
  assert.equal(first.files.length, 2)
  const again = await regenerateSprites(root, quiet, { builds: { campsite: build } })
  assert.deepEqual(again.wrote, [])
})

test('regenerateSprites: a PNG of the wrong size is an error naming it, and nothing is written', async (t) => {
  const { sprites, out, build } = tempSprites(t)
  mkdirSync(out)
  const meta = JSON.parse(readFileSync(join(sprites, 'sprites.json'), 'utf8'))
  const name = Object.keys(meta.sheets)[0]
  writePng(join(sprites, `${name}.png`), 3, 3, new Uint8Array(3 * 3 * 4))
  const result = await regenerateSprites(root, quiet, { builds: { campsite: build } })
  assert.ok(result.error instanceof Error)
  assert.match(result.error.message, new RegExp(`${name}\\.png`))
  assert.equal(result.wrote, undefined)
  assert.equal(existsSync(join(out, 'sprites.gen.ts')), false)
  assert.equal(existsSync(join(out, 'spriteMeta.gen.ts')), false)
})

test('regenerateSprites: the real generator imports and its repo files are up to date (nothing written)', async () => {
  // The default build is scripts/campsite-sprites.mjs's buildGenerated, on the repo's sprites; the
  // checked-in generated files match them (npm run campsite:sprites -- --check), so nothing changes.
  const result = await regenerateSprites(root, quiet, { write: () => assert.fail('nothing to write') })
  assert.equal(result.error, undefined)
  assert.deepEqual(result.wrote, [])
  assert.equal(result.files.length, 2)
})

/** GET a raw path (not normalized, unlike fetch) */
function get(port, path) {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false, headers: { accept: 'text/html', connection: 'close' } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => done({ status: res.statusCode, type: res.headers['content-type'] ?? '', body }))
    })
    req.on('error', fail)
    req.end()
  })
}

test('devPages on a Vite server: serves a dev page with its module script at /@fs, and nothing outside dev/', async (t) => {
  const server = await createServer({
    configFile: false,
    root: join(root, 'src/renderer'),
    logLevel: 'silent',
    plugins: [devPages({ root })],
    // No dependency scan: it outlives a quick test (the module below is served all the same)
    optimizeDeps: { noDiscovery: true, include: [] },
    // No file watcher: Vite's watches the files it serves from outside its root (the dev page's),
    // and one added as the server closes keeps the test's process alive
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  })
  t.after(() => server.close())
  await server.listen()
  const { port } = server.httpServer.address()

  const page = await get(port, '/__plugin-dev/campsite/index.html?scenario=few')
  assert.equal(page.status, 200)
  assert.match(page.type, /text\/html/)
  const src = `/@fs${join(DEV, 'harness.tsx').split(/[\\/]/).join('/').replace(/^\/?/, '/')}`
  assert.ok(page.body.includes(`src="${src}"`), page.body)
  assert.ok(page.body.includes('/@vite/client'), 'went through transformIndexHtml')
  // The module it references is served (the repo root is in server.fs.allow)
  const mod = await get(port, src)
  assert.equal(mod.status, 200, mod.body.slice(0, 300))

  for (const path of ['/__plugin-dev/campsite/../../package.json', '/__plugin-dev/campsite/%2e%2e/%2e%2e/package.json', '/__plugin-dev/nope/index.html']) {
    const res = await get(port, path)
    assert.ok(!res.body.includes('"electron-vite"'), `${path} served the repo's package.json`)
    assert.ok(!(res.status === 200 && res.body.includes('Campsite harness')), `${path} served a dev page`)
  }
  // Anything under the prefix that isn't a page is a 404, never the app's index.html (the SPA fallback)
  for (const path of ['/__plugin-dev/campsite/missing.html', '/__plugin-dev/campsite/harness.tsx', '/__plugin-dev/campsite/', '/__plugin-dev/nope/index.html', '/__plugin-dev/', '/__plugin-dev/campsite/../../package.json']) {
    const res = await get(port, path)
    assert.equal(res.status, 404, path)
    assert.ok(!res.body.includes('<div id="root">') && !res.body.includes('/@vite/client'), `${path} served the app's page`)
  }
})

/** Timers the test runs by hand: `tick()` fires the pending one */
function fakeTimers() {
  let next = 1
  const pending = new Map()
  return {
    setTimer: (fn, ms) => {
      const id = next++
      pending.set(id, { fn, ms })
      return id
    },
    clearTimer: (id) => pending.delete(id),
    get count() {
      return pending.size
    },
    async tick() {
      const all = [...pending.entries()]
      pending.clear()
      for (const [, { fn }] of all) fn()
      // Let the run's promise chain settle
      for (let i = 0; i < 10; i++) await Promise.resolve()
    }
  }
}

/** A watcher on a fake folder, with a regenerate that answers from `results` in turn */
function watcherWith(results) {
  const timers = fakeTimers()
  const sent = []
  const invalidated = []
  const runs = { n: 0 }
  const folder = resolve('/tmp/fake-plugin/sprites')
  const watcher = spriteWatcher({
    folders: [folder],
    regenerate: async () => results[Math.min(runs.n++, results.length - 1)],
    send: (p) => sent.push(p),
    invalidate: (files) => invalidated.push(...files),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: quiet
  })
  return { watcher, timers, sent, invalidated, runs, png: join(folder, 'a.png') }
}
const GEN = resolve('/tmp/fake-plugin/shared/sprites.gen.ts')
const META_GEN = resolve('/tmp/fake-plugin/shared/spriteMeta.gen.ts')
const good = (wrote = []) => ({ wrote, files: [GEN, META_GEN] })
const bad = { error: new Error('animals/fox.png is 3×3, not 16×12') }
const types = (sent) => sent.map((p) => p.type)

test('spriteWatcher: two changes within the delay run once; a change outside the folders runs nothing', async () => {
  const { watcher, timers, runs, png } = watcherWith([good()])
  watcher.changed(png)
  watcher.changed(png)
  assert.equal(timers.count, 1, 'the second change replaced the first timer')
  await timers.tick()
  assert.equal(runs.n, 1)
  watcher.changed(resolve('/tmp/fake-plugin/shared/sprites.gen.ts'))
  watcher.changed(resolve('/tmp/elsewhere/a.png'))
  assert.equal(timers.count, 0)
})

test('spriteWatcher: an error sends the overlay, re-sent to a window that connects, until a good run reloads', async () => {
  const { watcher, timers, sent, png } = watcherWith([bad, good()])
  watcher.changed(png)
  await timers.tick()
  assert.deepEqual(types(sent), ['error'])
  assert.match(sent[0].err.message, /^Sprites: animals\/fox\.png/)
  assert.equal(watcher.failed, true)
  // A window reloaded (Cmd+R) while still broken: the overlay again, to that window
  const toSocket = []
  watcher.connected((p) => toSocket.push(p))
  assert.deepEqual(toSocket, [sent[0]])
  // The fix undid the change: nothing written, but a reload clears the overlay
  watcher.changed(png)
  await timers.tick()
  assert.deepEqual(types(sent), ['error', 'full-reload'])
  assert.equal(watcher.failed, false)
  watcher.connected((p) => toSocket.push(p))
  assert.equal(toSocket.length, 1, 'nothing re-sent once fixed')
})

test('spriteWatcher: a good run with writes invalidates them and reloads exactly once; with none, nothing', async () => {
  const { watcher, timers, sent, invalidated, png } = watcherWith([good([GEN, META_GEN]), good()])
  watcher.changed(png)
  await timers.tick()
  assert.deepEqual(types(sent), ['full-reload'])
  assert.deepEqual(invalidated, [GEN, META_GEN])
  assert.ok(watcher.generated.has(GEN) && watcher.generated.has(META_GEN), 'handleHotUpdate drops their updates')
  watcher.changed(png)
  await timers.tick()
  assert.deepEqual(types(sent), ['full-reload'], 'an unchanged run reloads nothing')
})

test('spriteWatcher: start() runs once (stale files fixed at start); a change during a run runs again after it', async () => {
  const timers = fakeTimers()
  let release
  const gate = new Promise((r) => (release = r))
  let n = 0
  const sent = []
  const watcher = spriteWatcher({
    folders: [resolve('/tmp/fake-plugin/sprites')],
    regenerate: async () => {
      n++
      if (n === 1) await gate
      return good(n === 1 ? [GEN] : [])
    },
    send: (p) => sent.push(p),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: quiet
  })
  watcher.start()
  await timers.tick()
  assert.equal(n, 1)
  void watcher.run()
  assert.equal(n, 1, 'waits for the run going')
  release()
  await watcher.run()
  assert.equal(n, 2)
  assert.deepEqual(types(sent), ['full-reload'])
  watcher.changed(resolve('/tmp/fake-plugin/sprites/x.png'))
  watcher.dispose()
  assert.equal(timers.count, 0, 'dispose clears the timer')
})

test('appWindowFor: the focused window unless a dev page, else the first app window', () => {
  const isDev = (w) => w.startsWith('dev')
  assert.equal(appWindowFor('a', ['a', 'b'], isDev), 'a')
  assert.equal(appWindowFor(null, ['a', 'b'], isDev), 'a', 'no dev window: focused ?? all[0], as before')
  assert.equal(appWindowFor('dev1', ['dev1', 'b'], isDev), 'b')
  assert.equal(appWindowFor(null, ['dev1', 'b'], isDev), 'b')
  assert.equal(appWindowFor('dev1', ['dev1'], isDev), undefined)
  assert.equal(appWindowFor(null, [], isDev), undefined)
})
test('devPageUrl: only from the dev server, and only simple names', () => {
  assert.equal(devPageUrl(null, 'campsite', 'scene'), null)
  assert.equal(devPageUrl('', 'campsite', 'scene'), null)
  for (const [id, page] of [
    ['campsite', '../x'],
    ['campsite', 'Scene'],
    ['campsite', 'a/b'],
    ['campsite', 'scene.html'],
    ['../x', 'scene'],
    ['Campsite', 'scene'],
    ['', 'scene'],
    ['campsite', ''],
    [1, 'scene'],
    ['campsite', null],
    [{}, []]
  ])
    assert.equal(devPageUrl('http://localhost:5173', id, page), null, `${String(id)} ${String(page)}`)
  assert.equal(devPageUrl('http://localhost:5173', 'campsite', 'scene'), 'http://localhost:5173/__plugin-dev/campsite/scene.html')
  assert.equal(devPageUrl('http://localhost:5173/', 'campsite', 'scene'), 'http://localhost:5173/__plugin-dev/campsite/scene.html')
})

test("isDevServerUrl: a dev page's window stays on the dev server's origin", () => {
  const dev = 'http://localhost:5173'
  assert.equal(isDevServerUrl('http://localhost:5173/__plugin-dev/campsite/scene.html?tab=gallery', dev), true)
  assert.equal(isDevServerUrl('http://localhost:5173/', dev), true)
  for (const url of ['http://localhost:5174/', 'https://localhost:5173/', 'http://127.0.0.1:5173/', 'https://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url'])
    assert.equal(isDevServerUrl(url, dev), false, url)
  assert.equal(isDevServerUrl('file:///x', 'file:///x'), false, 'a dev URL that is not http(s)')
  assert.equal(isDevServerUrl('http://localhost:5173/', 'nonsense'), false)
})

test('host.openDevPage: undefined outside the dev server (node has no import.meta.env)', async () => {
  const { createClientHost } = await import('../src/renderer/src/plugins/host.ts')
  const backend = { plugins: { projectId: 'p1', request: async () => ({}), onEvent: () => () => {}, onConnected: () => () => {}, welcome: () => undefined } }
  const host = createClientHost({ id: 'campsite', version: '1.0.0', name: 'Campsite', description: '' }, backend, {
    appSettings: { get: async () => ({ plugins: {} }), update: async () => ({ plugins: {} }), onChanged: () => () => {} },
    terminalLabel: (t) => t,
    currentBackend: () => backend
  })
  assert.equal(host.openDevPage, undefined)
})

test('sceneState: a state round-trips through its query, and the default is an empty query', async () => {
  const { DEFAULT_SCENE, sceneFromQuery, sceneToQuery } = await import('../plugins/campsite/dev/sceneState.ts')
  assert.equal(sceneToQuery(DEFAULT_SCENE), '')
  assert.deepEqual(sceneFromQuery(''), DEFAULT_SCENE)
  const states = [
    { ...DEFAULT_SCENE, tab: 'gallery', zoom: 9 },
    { ...DEFAULT_SCENE, scenario: 'grouped', time: 'night', month: 1, seasons: 'south', weather: 'rain', built: false, tower: 2, trails: false, geared: true, dog: false, notes: 'many', tool: 'delegate', animal: 'deer', dir: 'right', freeze: true, width: 900 },
    { ...DEFAULT_SCENE, scenario: 'empty', time: 'dawn', month: 7, seasons: 'off', weather: 'fog', notes: 'read', tool: 'think', width: 360, zoom: 2 },
    { ...DEFAULT_SCENE, tool: 'other', animal: 'stag' }
  ]
  for (const s of states) assert.deepEqual(sceneFromQuery(sceneToQuery(s)), s)
  assert.deepEqual(sceneFromQuery(`?${sceneToQuery(states[1])}`), states[1], 'a leading ? is fine')
})

test('sceneState: garbage gives the defaults, and the width and zoom are clamped', async () => {
  const { DEFAULT_SCENE, sceneFromQuery } = await import('../plugins/campsite/dev/sceneState.ts')
  const junk = 'tab=x&scenario=lots&time=noon&month=13&seasons=east&weather=snow&built=maybe&tower=3&trails=2&geared=yes&dog=&notes=all&tool=fly&animal=dragon&dir=up&freeze=y&width=abc&zoom=-'
  assert.deepEqual(sceneFromQuery(junk), DEFAULT_SCENE)
  assert.equal(sceneFromQuery('month=0').month, DEFAULT_SCENE.month)
  assert.equal(sceneFromQuery('month=2.5').month, DEFAULT_SCENE.month)
  assert.equal(sceneFromQuery('width=10').width, 360)
  assert.equal(sceneFromQuery('width=99999').width, 2400)
  assert.equal(sceneFromQuery('zoom=1').zoom, 2)
  assert.equal(sceneFromQuery('zoom=40').zoom, 12)
  assert.equal(sceneFromQuery('animal=fox').animal, 'fox')
  assert.equal(sceneFromQuery('tool=other').tool, 'other')
})

test("sceneState: the animals are wildlife.ts's species that have a sheet, in the field guide's order", async () => {
  const { ANIMALS } = await import('../plugins/campsite/dev/sceneState.ts')
  const { SPECIES } = await import('../plugins/campsite/shared/wildlife.ts')
  const { META } = await import('../plugins/campsite/shared/spriteMeta.gen.ts')
  const withSheet = SPECIES.map((s) => s.id).filter((id) => `animals/${id}` in META.sheets)
  assert.deepEqual(ANIMALS, withSheet)
  assert.ok(ANIMALS.length > 0 && ANIMALS.includes('deer'))
  // Every animal sheet is a species (none dropped by the intersection)
  const sheets = Object.keys(META.sheets).filter((n) => n.startsWith('animals/')).map((n) => n.slice('animals/'.length))
  assert.deepEqual([...ANIMALS].sort(), sheets.sort())
})

test("sceneState: the harness's query for the Scene tab's iframe", async () => {
  const { DEFAULT_SCENE, harnessQuery } = await import('../plugins/campsite/dev/sceneState.ts')
  assert.equal(harnessQuery(DEFAULT_SCENE), 'scenario=few&built=out&trails=all')
  assert.equal(harnessQuery({ ...DEFAULT_SCENE, time: 'night', month: 1, weather: 'rain' }), 'scenario=few&built=out&trails=all&at=2026-01-15T22:00&seasons=north&weather=rain')
  assert.equal(
    harnessQuery({ ...DEFAULT_SCENE, scenario: 'exited', dog: false, built: false, tower: 2, trails: false, geared: true, notes: 'some', tool: 'mcp', animal: 'hawk', dir: 'right', freeze: true, time: 'dawn', month: 10, seasons: 'off', weather: 'fog' }),
    'scenario=exited&dog=0&tower=2&crew=geared&notes=some&tool=mcp&animal=hawk&dir=right&freeze=1&at=2026-10-15T06:30&seasons=off&weather=fog'
  )
  // Always dusk: no clock, so the seasons are left out (the harness ignores them without ?at), the weather kept
  assert.equal(harnessQuery({ ...DEFAULT_SCENE, seasons: 'south', weather: 'fog', tab: 'gallery', zoom: 3, width: 700 }), 'scenario=few&built=out&trails=all&weather=fog')
  assert.equal(harnessQuery({ ...DEFAULT_SCENE, time: 'day', month: 4 }), 'scenario=few&built=out&trails=all&at=2026-04-15T12:00&seasons=north')
  assert.equal(harnessQuery({ ...DEFAULT_SCENE, time: 'evening' }), 'scenario=few&built=out&trails=all&at=2026-11-15T18:00&seasons=north')
})
