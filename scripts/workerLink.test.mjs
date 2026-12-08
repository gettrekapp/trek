// scripts/workerLink.test.mjs — home's link to one worker: bind, mirror, load poll, drops and rebinds.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ClientError } from '../src/shared/client/connection.ts'
import { LOAD_POLL_MS, WorkerLink } from '../server/src/workers/link.ts'
import { fakeTimers } from './clientFakes.mjs'

const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

/** A stand-in for ServerConnection: records requests, answers them on demand, emits like the real one. */
function fakeConn(clock, url, token) {
  const listeners = { status: new Set(), welcome: new Set(), event: new Set() }
  const conn = {
    url,
    token,
    status: 'disconnected',
    welcome: null,
    timers: clock.timers,
    connects: 0,
    closed: false,
    /** Every request: {method, params, done, resolve, reject} */
    calls: [],
    on(kind, fn) {
      listeners[kind].add(fn)
      return () => listeners[kind].delete(fn)
    },
    connect() {
      conn.connects++
      conn.setStatus('connecting')
    },
    close() {
      conn.closed = true
      conn.failPending()
      conn.setStatus('closed')
    },
    request(method, params) {
      const call = { method, params, done: false }
      conn.calls.push(call)
      if (conn.status !== 'connected') {
        call.done = true
        return Promise.reject(new ClientError('NOT_CONNECTED', 'not connected to the server'))
      }
      return new Promise((resolve, reject) => {
        call.resolve = (v) => {
          call.done = true
          resolve(v)
        }
        call.reject = (e) => {
          call.done = true
          reject(e)
        }
      })
    },
    requestWithRev(method, params) {
      return conn.request(method, params).then((result) => ({ result }))
    },
    setStatus(status, message = '') {
      conn.status = status
      for (const fn of [...listeners.status]) fn({ status, message })
    },
    failPending() {
      for (const c of conn.calls) if (!c.done) c.reject(new ClientError('NOT_CONNECTED', 'the connection dropped'))
    },
    /** As the real connection: 'connected' first, then the welcome. */
    emitWelcome(w) {
      conn.welcome = w
      conn.setStatus('connected')
      for (const fn of [...listeners.welcome]) fn(w)
    },
    emitStatus(status, message = '') {
      if (status !== 'connected') conn.failPending()
      conn.setStatus(status, message)
    },
    emitEvent(event, payload) {
      for (const fn of [...listeners.event]) fn({ event, payload })
    },
    of(method) {
      return conn.calls.filter((c) => c.method === method)
    },
    /** The last unanswered call of `method` */
    open(method) {
      const c = conn.calls.filter((x) => x.method === method && !x.done).at(-1)
      assert.ok(c, `no pending ${method}`)
      return c
    }
  }
  return conn
}

const WELCOME = { serverId: 'W', serverName: 'Box', daemonVersion: '1.0.0', capabilities: ['worker'] }
const HOME_PROJECT = {
  name: 'Home',
  repositories: [
    { id: 'hr', name: 'r', path: '/h/r', branchData: {}, worktrees: [] },
    { id: 'hr2', name: 'other', path: '/h/other', branchData: {}, worktrees: [] }
  ]
}
const workerSnapshot = (id, name = 'Home · worker') => ({ id, name, settings: {}, globalSessions: [], repositories: [], workerOf: { serverId: 'H', projectId: 'hp' } })
const LOAD = { runningAgents: 2, loadavg1: 1.5, cpus: 8 }

function setup({ token = 'tk', homeServerId = 'H' } = {}) {
  const clock = fakeTimers()
  let conn = null
  let changes = 0
  const entry = { id: 'k1', url: 'ws://box:7777/', name: 'box:7777', accepting: true }
  const link = new WorkerLink(entry, 1, token, {
    homeServerId,
    homeProjectId: 'hp',
    homeProject: () => HOME_PROJECT,
    originOf: async (repo) => (repo.id === 'hr' ? 'github.com/o/r' : null),
    connect: (url, tk) => (conn = fakeConn(clock, url, tk)),
    onChange: () => changes++
  })
  return { clock, conn, link, entry, changes: () => changes }
}

/** Welcome → bind answered with `projectId` → subscribe answered → first load answered. */
async function bindUp(conn, projectId = 'wp', { load = LOAD, snapshot = workerSnapshot(projectId) } = {}) {
  conn.emitWelcome(WELCOME)
  await tick()
  conn.open('worker.bind').resolve({ projectId, repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  conn.open('sub.subscribe').resolve({ snapshot, rev: 0 })
  await tick()
  if (load) conn.open('server.load').resolve(load)
  await tick()
}

test('connects, binds, subscribes and reports connected with the worker’s project', async () => {
  const { conn, link, entry, changes } = setup()
  assert.equal(conn.connects, 1)
  assert.equal(conn.url, 'ws://box:7777/')
  assert.equal(conn.token, 'tk')
  assert.equal(link.view().status.state, 'connecting')
  assert.equal(link.view().offline, true)

  conn.emitWelcome(WELCOME)
  await tick()
  const bind = conn.open('worker.bind')
  assert.deepEqual(bind.params, {
    homeServerId: 'H',
    homeProjectId: 'hp',
    homeProjectName: 'Home',
    repos: [
      { repoId: 'hr', origin: 'github.com/o/r' },
      { repoId: 'hr2', origin: null }
    ]
  })
  assert.equal(conn.of('sub.subscribe').length, 0, 'nothing subscribed before the bind answers')
  bind.resolve({ projectId: 'wp', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()

  assert.equal(link.boundProjectId, 'wp')
  assert.equal(conn.of('sub.subscribe').length, 1)
  assert.deepEqual(conn.open('sub.subscribe').params, { topic: 'project:wp' })
  let v = link.view()
  assert.equal(v.status.state, 'connected')
  assert.deepEqual(v.status.unmatchedRepoIds, ['hr2'])
  assert.equal(v.offline, false)
  assert.equal(v.project, null, 'no snapshot yet')
  assert.deepEqual(v.repoMap, { hr: 'wr' })
  assert.equal(v.name, 'Box', 'the welcome’s server name')
  assert.equal(entry.name, 'Box')
  assert.equal(v.workerId, 'k1')
  assert.equal(v.index, 1)

  const before = changes()
  conn.open('sub.subscribe').resolve({ snapshot: workerSnapshot('wp'), rev: 0 })
  await tick()
  assert.ok(changes() > before, 'a snapshot fires onChange')
  assert.deepEqual(link.view().project, workerSnapshot('wp'))

  // Patches flow through the real mirror.
  conn.emitEvent('state.patch', { topic: 'project:wp', rev: 1, ops: [{ op: 'replace', path: '/name', value: 'Renamed' }] })
  assert.equal(link.view().project.name, 'Renamed')
  assert.equal(link.view().status.state, 'connected')
})

test('a welcome without the worker capability is incompatible; the home server itself is incompatible', async () => {
  const a = setup()
  a.conn.emitWelcome({ ...WELCOME, capabilities: [] })
  await tick()
  assert.equal(a.link.view().status.state, 'incompatible')
  assert.match(a.link.view().status.message, /too old/)
  assert.equal(a.conn.of('worker.bind').length, 0)

  const b = setup()
  b.conn.emitWelcome({ ...WELCOME, serverId: 'H' })
  await tick()
  assert.equal(b.link.view().status.state, 'incompatible')
  assert.equal(b.link.view().status.message, 'this is the home server')
  assert.equal(b.conn.of('worker.bind').length, 0)

  const c = setup()
  c.conn.emitStatus('incompatible', 'This server is too old for this Trek: upgrade the server')
  assert.deepEqual(c.link.view().status, { state: 'incompatible', message: 'This server is too old for this Trek: upgrade the server' })
})

test('an empty token is needs-auth and never connects', async () => {
  const { conn, link, clock } = setup({ token: '' })
  assert.equal(conn.connects, 0)
  assert.deepEqual(link.view().status, { state: 'needs-auth', message: 'no token stored for this worker' })
  assert.equal(link.view().offline, true)
  clock.advance(10 * LOAD_POLL_MS)
  await tick()
  assert.equal(conn.calls.length, 0)
})

test('needs-auth status maps to needs-auth; a drop marks offline and keeps the last project', async () => {
  const a = setup()
  a.conn.emitStatus('needs-auth', 'The server rejected the access token')
  assert.deepEqual(a.link.view().status, { state: 'needs-auth', message: 'The server rejected the access token' })

  const { conn, link, clock, changes } = setup()
  await bindUp(conn)
  assert.equal(link.view().status.state, 'connected')
  const loads = conn.of('server.load').length
  const before = changes()
  conn.emitStatus('disconnected', 'socket closed')
  assert.ok(changes() > before)
  const v = link.view()
  assert.equal(v.status.state, 'offline')
  assert.equal(v.status.message, 'socket closed')
  assert.equal(v.offline, true)
  assert.deepEqual(v.project, workerSnapshot('wp'), 'rows kept')
  assert.deepEqual(v.repoMap, { hr: 'wr' })
  clock.advance(3 * LOAD_POLL_MS)
  await tick()
  assert.equal(conn.of('server.load').length, loads, 'the load poll stopped')

  // The connection's own reconnect attempt does not change the offline state.
  conn.emitStatus('connecting')
  assert.equal(link.view().status.state, 'offline')
})

test('a reconnect rebinds with one sub.subscribe per welcome', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  assert.equal(conn.of('sub.subscribe').length, 1)
  conn.emitStatus('disconnected', 'socket closed')

  // Same worker project: the mirror resubscribes it, the link does not subscribe again.
  conn.emitWelcome(WELCOME)
  await tick()
  assert.equal(conn.of('worker.bind').length, 2)
  conn.open('worker.bind').resolve({ projectId: 'wp', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  assert.equal(conn.of('sub.subscribe').length, 2, 'one subscribe for this welcome')
  assert.equal(conn.of('sub.unsubscribe').length, 0)
  assert.equal(link.view().status.state, 'connected')
  assert.equal(link.view().offline, false)
  assert.deepEqual(link.view().project, workerSnapshot('wp'), 'the old rows until the new snapshot')
  conn.open('sub.subscribe').resolve({ snapshot: workerSnapshot('wp', 'After restart'), rev: 0 })
  await tick()
  assert.equal(link.view().project.name, 'After restart')
  assert.equal(conn.of('server.load').filter((c) => !c.done).length, 1, 'the load poll restarted')
})

test('a reconnect whose bind names a new worker project moves the subscription', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  conn.emitStatus('disconnected', 'socket closed')
  conn.emitWelcome(WELCOME)
  await tick()
  conn.open('worker.bind').resolve({ projectId: 'wp2', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  assert.equal(link.boundProjectId, 'wp2')
  assert.deepEqual(conn.of('sub.unsubscribe').map((c) => c.params), [{ topic: 'project:wp' }])
  assert.deepEqual(conn.of('sub.subscribe').at(-1).params, { topic: 'project:wp2' })
  conn.open('sub.subscribe').resolve({ snapshot: workerSnapshot('wp2'), rev: 0 })
  await tick()
  assert.equal(link.view().project.id, 'wp2')
  // A late answer for the old topic changes nothing.
  conn.emitEvent('state.patch', { topic: 'project:wp', rev: 1, ops: [{ op: 'replace', path: '/name', value: 'old' }] })
  assert.equal(link.view().project.id, 'wp2')
})

test('polls server.load every 15 s while connected', async () => {
  const { conn, link, clock } = setup()
  await bindUp(conn, 'wp', { load: null })
  assert.equal(conn.of('server.load').length, 1, 'polled once on connect')
  assert.deepEqual(conn.open('server.load').params, {})
  conn.open('server.load').resolve(LOAD)
  await tick()
  assert.deepEqual(link.view().status.load, LOAD)
  assert.deepEqual(link.view().status.unmatchedRepoIds, ['hr2'], 'the load keeps the rest of the status')

  clock.advance(LOAD_POLL_MS - 1)
  assert.equal(conn.of('server.load').length, 1)
  clock.advance(1)
  assert.equal(conn.of('server.load').length, 2)
  const next = { runningAgents: 0, loadavg1: null, cpus: 4 }
  conn.open('server.load').resolve(next)
  await tick()
  assert.deepEqual(link.view().status.load, next)

  // A failed poll keeps the last value and the poll going.
  clock.advance(LOAD_POLL_MS)
  conn.open('server.load').reject(new ClientError('TIMEOUT', 'server.load timed out'))
  await tick()
  assert.deepEqual(link.view().status.load, next)
  assert.equal(link.view().status.state, 'connected')
  clock.advance(LOAD_POLL_MS)
  assert.equal(conn.of('server.load').length, 4)
})

test('topic.ended on the worker project rebinds', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  // Another topic ending is not ours.
  conn.emitEvent('topic.ended', { topic: 'project:other', reason: 'deleted' })
  await tick()
  assert.equal(conn.of('worker.bind').length, 1)

  conn.emitEvent('topic.ended', { topic: 'project:wp', reason: 'deleted' })
  await tick()
  assert.equal(conn.of('worker.bind').length, 2)
  assert.equal(link.view().project, null, 'the ended project’s rows go')
  assert.deepEqual(conn.of('sub.unsubscribe').map((c) => c.params), [{ topic: 'project:wp' }])
  conn.open('worker.bind').resolve({ projectId: 'wp3', repos: [{ homeRepoId: 'hr', repoId: 'wr3' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  assert.equal(link.boundProjectId, 'wp3')
  assert.deepEqual(conn.of('sub.subscribe').at(-1).params, { topic: 'project:wp3' })
  assert.deepEqual(link.view().repoMap, { hr: 'wr3' })
  conn.open('sub.subscribe').resolve({ snapshot: workerSnapshot('wp3'), rev: 0 })
  await tick()
  assert.equal(link.view().project.id, 'wp3')
  assert.equal(link.view().status.state, 'connected')
})

test('topic.ended then a bind to the same id subscribes again', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  conn.emitEvent('topic.ended', { topic: 'project:wp', reason: 'deleted' })
  await tick()
  conn.open('worker.bind').resolve({ projectId: 'wp', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  assert.equal(conn.of('sub.subscribe').length, 2)
  conn.open('sub.subscribe').resolve({ snapshot: workerSnapshot('wp', 'Recreated'), rev: 0 })
  await tick()
  assert.equal(link.view().project.name, 'Recreated')
})

test('a worker.bind failure is offline with its message and retries on the next welcome only', async () => {
  const { conn, link, clock } = setup()
  conn.emitWelcome(WELCOME)
  await tick()
  conn.open('worker.bind').reject(new ClientError('INTERNAL', 'bind exploded'))
  await tick()
  assert.deepEqual(link.view().status, { state: 'offline', message: 'bind exploded' })
  assert.equal(link.view().offline, true)
  clock.advance(10 * LOAD_POLL_MS)
  await tick()
  assert.equal(conn.of('worker.bind').length, 1, 'no retry loop')
  assert.equal(conn.of('server.load').length, 0, 'no load poll while unbound')
  assert.equal(conn.of('sub.subscribe').length, 0)

  conn.emitStatus('disconnected', 'socket closed')
  conn.emitWelcome(WELCOME)
  await tick()
  assert.equal(conn.of('worker.bind').length, 2)
  conn.open('worker.bind').resolve({ projectId: 'wp', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  assert.equal(link.view().status.state, 'connected')
  assert.equal(conn.of('sub.subscribe').length, 1)
})

test('a drop while the bind is in flight stays offline', async () => {
  const { conn, link } = setup()
  conn.emitWelcome(WELCOME)
  await tick()
  conn.emitStatus('disconnected', 'socket closed')
  await tick()
  assert.deepEqual(link.view().status, { state: 'offline', message: 'socket closed' })
  assert.equal(conn.of('sub.subscribe').length, 0)
})

test('close stops the poll and closes the connection; later events change nothing', async () => {
  const { conn, link, clock, changes } = setup()
  await bindUp(conn)
  const loads = conn.of('server.load').length
  link.close()
  assert.equal(conn.closed, true)
  const after = changes()
  clock.advance(3 * LOAD_POLL_MS)
  conn.emitStatus('disconnected', 'late')
  conn.emitWelcome(WELCOME)
  await tick()
  assert.equal(conn.of('server.load').length, loads)
  assert.equal(conn.of('worker.bind').length, 1)
  assert.equal(changes(), after)
})
