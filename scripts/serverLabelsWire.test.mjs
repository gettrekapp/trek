// scripts/serverLabelsWire.test.mjs — server labels (L) on the wire: the welcome's labels and capability,
// server.labels / server.setTags / server.detectLabels, and server.labelsChanged to every connection,
// on a real server on a loopback port.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeDirWhenFree } from './testPlatform.mjs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken } from '../server/src/tokens.ts'

const WAIT_MS = 10_000

/** A server with a token on a port the OS picks, `options` added to its start options; nothing outside its temp folder is touched. */
async function server(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-labels-wire-'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((c) => { token = addToken(c, 'test') })
  const files = new ProjectStore(join(dir, 'projects'))
  const trek = startServer(
    store,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll()), store: files },
    { sweepStaleMoves: false, workers: false, ...options }
  )
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.close()
    await trek.shutdown('test over')
    trek.httpServer.closeAllConnections()
    trek.sessions.terminals.forceKillAll()
    store.close()
    files.close()
    await removeDirWhenFree(dir)
  })
  await new Promise((done, reject) => {
    trek.httpServer.once('error', reject)
    trek.httpServer.listen(0, '127.0.0.1', done)
  })
  const url = `ws://127.0.0.1:${trek.httpServer.address().port}`
  const connect = async () => {
    const ws = new WebSocket(url)
    sockets.push(ws)
    const frames = []
    const waiters = new Set()
    ws.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)))
      for (const wake of waiters) wake()
    })
    const frame = (pred, what, from = 0) =>
      new Promise((done, reject) => {
        const look = () => {
          const found = frames.slice(from).find(pred)
          if (!found) return
          clearTimeout(timer)
          waiters.delete(look)
          done(found)
        }
        const timer = setTimeout(() => {
          waiters.delete(look)
          reject(new Error(`no ${what} within ${WAIT_MS} ms; received ${JSON.stringify(frames)}`))
        }, WAIT_MS)
        waiters.add(look)
        look()
      })
    await new Promise((done, reject) => {
      ws.addEventListener('open', done)
      ws.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)))
    })
    let nextId = 1
    const request = async (method, params = {}) => {
      const id = nextId++
      ws.send(JSON.stringify({ type: 'req', id, method, params }))
      return frame((f) => f.type === 'res' && f.id === id, `answer to ${method}`)
    }
    ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token }))
    const welcome = await frame((f) => f.type === 'welcome', 'welcome')
    const events = (name) => frames.filter((f) => f.type === 'event' && f.event === name)
    const event = (name, pred = () => true) => frame((f) => f.type === 'event' && f.event === name && pred(f.payload), name)
    return { welcome, request, events, event }
  }
  return { connect }
}

/** Frames arrive in order, so a connection that is answered has been sent everything before the answer. */
const settle = async (...connections) => {
  for (const c of connections) assert.deepEqual((await c.request('sys.ping', { t: 1 })).result, { t: 1 })
}

test('welcome carries labels and the serverLabels capability; the methods answer; changes go to every connection', async (t) => {
  let release
  const gate = new Promise((done) => { release = done })
  const s = await server(t, { detectLabels: async () => { await gate; return ['testos', 'arm64'] } })
  const a = await s.connect()
  const b = await s.connect()
  assert.ok(a.welcome.capabilities.includes('serverLabels'))
  assert.deepEqual(a.welcome.labels, { detected: [], custom: [] }, 'before the first pass ends')

  release()
  for (const c of [a, b]) {
    const changed = await c.event('server.labelsChanged')
    assert.deepEqual(changed.payload, { labels: { detected: ['testos', 'arm64'], custom: [] } })
  }
  assert.deepEqual((await a.request('server.labels')).result, { detected: ['testos', 'arm64'], custom: [] })

  const set = await a.request('server.setTags', { tags: ['GPU'] })
  assert.deepEqual(set, { type: 'res', id: set.id, ok: true, result: { detected: ['testos', 'arm64'], custom: ['gpu'] } })
  const heard = await b.event('server.labelsChanged', (p) => p.labels.custom.length > 0)
  assert.deepEqual(heard.payload, { labels: { detected: ['testos', 'arm64'], custom: ['gpu'] } })

  const bad = await a.request('server.setTags', { tags: ['bad tag'] })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'BAD_REQUEST')
  assert.equal((await a.request('server.setTags', 'nope')).error.code, 'BAD_REQUEST')

  await settle(a, b)
  const before = [a.events('server.labelsChanged').length, b.events('server.labelsChanged').length]
  assert.deepEqual((await a.request('server.detectLabels')).result, { detected: ['testos', 'arm64'], custom: ['gpu'] })
  await settle(a, b)
  assert.deepEqual([a.events('server.labelsChanged').length, b.events('server.labelsChanged').length], before, 'an unchanged pass sends no event')

  const late = await s.connect()
  assert.deepEqual(late.welcome.labels, { detected: ['testos', 'arm64'], custom: ['gpu'] })
})

test('without detectLabels no probes run: detected stays [] and tags still work', async (t) => {
  const s = await server(t)
  const a = await s.connect()
  assert.deepEqual(a.welcome.labels, { detected: [], custom: [] })
  assert.deepEqual((await a.request('server.detectLabels')).result, { detected: [], custom: [] })
  assert.deepEqual((await a.request('server.setTags', { tags: ['ci'] })).result, { detected: [], custom: ['ci'] })
})
