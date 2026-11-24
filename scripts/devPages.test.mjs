// scripts/devPages.test.mjs — plugins' dev pages under `npm run dev`: the dev server's path resolver
// and sprite step (scripts/vite-plugin-dev-pages.mjs, and the plugin on a real Vite server), and the
// main process's check of a page to open and its window's navigation (src/main/devPageRules.ts), and
// that a plugin's host has no openDevPage outside the dev server.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { devPagePath, devPages, regenerateSprites } from './vite-plugin-dev-pages.mjs'
import { buildGenerated } from './campsite-sprites.mjs'
import { writePng } from './campsite-sprites/png.mjs'
import { devPageUrl, isDevServerUrl } from '../src/main/devPageRules.ts'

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
