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
    statusMessage: '',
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
    setToken(t) {
      conn.token = t
      conn.reconnect()
    },
    reconnect() {
      if (conn.closed) return
      conn.failPending()
      conn.connects++
      conn.setStatus('connecting')
    },
    /** Set to simulate a reply that arrives after a drop (the real connection fails them) */
    keepPendingOnDrop: false,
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
      // As the real connection: an identical status + message is not emitted again.
      if (conn.status === status && conn.statusMessage === message) return
      conn.status = status
      conn.statusMessage = message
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
      if (status !== 'connected' && !conn.keepPendingOnDrop) conn.failPending()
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

function setup({ token = 'tk', homeServerId = 'H', originOf, homeProject = () => HOME_PROJECT, homeTools, onToolCall } = {}) {
  const clock = fakeTimers()
  let conn = null
  let changes = 0
  const names = []
  const entry = { id: 'k1', url: 'ws://box:7777/', name: 'box:7777', accepting: true }
  const link = new WorkerLink(entry, 1, token, {
    homeServerId,
    homeProjectId: 'hp',
    homeProject,
    originOf: originOf ?? (async (repo) => (repo.id === 'hr' ? 'github.com/o/r' : null)),
    connect: (url, tk) => (conn = fakeConn(clock, url, tk)),
    onChange: () => changes++,
    onName: (n) => names.push(n),
    ...(homeTools ? { homeTools } : {}),
    ...(onToolCall ? { onToolCall } : {})
  })
  return { clock, conn, link, entry, names, changes: () => changes }
}

/** originOf answers held until `release(i)`: each call waits on its own promise. */
function deferredOrigins() {
  const waits = []
  return {
    waits,
    originOf: (repo) =>
      new Promise((resolve) => waits.push({ repo, resolve: () => resolve(repo.id === 'hr' ? 'github.com/o/r' : null) })),
    /** Resolves every origin asked for in call batch `from..to` */
    release(from = 0, to = waits.length) {
      for (const w of waits.slice(from, to)) w.resolve()
    }
  }
}

/** Welcome → bind answered with `projectId` → subscribe answered → first load answered. */
async function bindUp(conn, projectId = 'wp', { load = LOAD, snapshot = workerSnapshot(projectId), welcome = WELCOME } = {}) {
  conn.emitWelcome(welcome)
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
  assert.equal(entry.name, 'box:7777', 'the entry is not mutated')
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

const BOUND = { projectId: 'wp', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] }

test('a worker.bind failure on a live connection is offline and retries with back-off', async () => {
  const { conn, link, clock } = setup()
  conn.emitWelcome(WELCOME)
  await tick()
  conn.open('worker.bind').reject(new ClientError('INTERNAL', 'bind exploded'))
  await tick()
  assert.deepEqual(link.view().status, { state: 'offline', message: 'bind exploded', labels: { detected: [], custom: [] }, labelsReadOnly: true })
  assert.equal(link.view().offline, true)
  assert.equal(conn.of('server.load').length, 0, 'no load poll while unbound')
  clock.advance(4999)
  await tick()
  assert.equal(conn.of('worker.bind').length, 1, 'no tight loop')
  clock.advance(1)
  await tick()
  assert.equal(conn.of('worker.bind').length, 2, 'retried at 5 s')
  conn.open('worker.bind').reject(new ClientError('INTERNAL', 'bind exploded'))
  await tick()
  clock.advance(9999)
  await tick()
  assert.equal(conn.of('worker.bind').length, 2)
  clock.advance(1)
  await tick()
  assert.equal(conn.of('worker.bind').length, 3, 'then at 10 s')
  conn.open('worker.bind').resolve(BOUND)
  await tick()
  assert.equal(link.view().status.state, 'connected')
  assert.equal(conn.of('sub.subscribe').length, 1)
  clock.advance(120_000)
  await tick()
  assert.equal(conn.of('worker.bind').length, 3, 'no retry once bound')
})

test('the bind back-off doubles up to 60 s', async () => {
  const { conn, clock } = setup()
  conn.emitWelcome(WELCOME)
  await tick()
  const gaps = []
  let last = 0
  let now = 0
  for (let i = 0; i < 6; i++) {
    conn.open('worker.bind').reject(new ClientError('INTERNAL', 'no'))
    await tick()
    const before = conn.of('worker.bind').length
    while (conn.of('worker.bind').length === before && now - last <= 120_000) {
      clock.advance(1000)
      now += 1000
      await tick()
    }
    gaps.push(now - last)
    last = now
  }
  assert.deepEqual(gaps, [5000, 10_000, 20_000, 40_000, 60_000, 60_000])
})

test('close and a drop cancel the bind retry; the next welcome binds', async () => {
  const a = setup()
  a.conn.emitWelcome(WELCOME)
  await tick()
  a.conn.open('worker.bind').reject(new ClientError('INTERNAL', 'no'))
  await tick()
  a.link.close()
  a.clock.advance(120_000)
  await tick()
  assert.equal(a.conn.of('worker.bind').length, 1)

  const b = setup()
  b.conn.emitWelcome(WELCOME)
  await tick()
  b.conn.open('worker.bind').reject(new ClientError('INTERNAL', 'no'))
  await tick()
  b.conn.emitStatus('disconnected', 'socket closed')
  b.clock.advance(120_000)
  await tick()
  assert.equal(b.conn.of('worker.bind').length, 1, 'no retry while down')
  b.conn.emitWelcome(WELCOME)
  await tick()
  b.conn.open('worker.bind').resolve(BOUND)
  await tick()
  assert.equal(b.link.view().status.state, 'connected')
})

test('the welcome’s server name: an empty one keeps the name, a new one calls onName once', async () => {
  const { conn, link, names, entry } = setup()
  assert.equal(link.view().name, 'box:7777')
  conn.emitWelcome({ ...WELCOME, serverName: '' })
  await tick()
  assert.equal(link.view().name, 'box:7777')
  assert.deepEqual(names, [])
  conn.emitStatus('disconnected', 'x')
  conn.emitWelcome(WELCOME)
  await tick()
  assert.equal(link.view().name, 'Box')
  assert.deepEqual(names, ['Box'])
  conn.emitStatus('disconnected', 'y')
  conn.emitWelcome(WELCOME)
  await tick()
  assert.deepEqual(names, ['Box'], 'unchanged name: no call')
  assert.equal(entry.name, 'box:7777')
})

test('setToken after an empty-token start connects and binds', async () => {
  const { conn, link } = setup({ token: '' })
  assert.equal(conn.connects, 0)
  link.setToken('fresh')
  assert.equal(conn.token, 'fresh')
  assert.equal(conn.connects, 1)
  assert.deepEqual(link.view().status, { state: 'connecting' })
  await bindUp(conn)
  assert.equal(link.view().status.state, 'connected')
  assert.equal(link.view().project.id, 'wp')
})

test('setToken on a live link stops the poll and goes back to connecting; after close it does nothing', async () => {
  const { conn, link, clock } = setup()
  await bindUp(conn)
  const loads = conn.of('server.load').length
  link.setToken('again')
  assert.deepEqual(link.view().status, { state: 'connecting', labels: { detected: [], custom: [] }, labelsReadOnly: true })
  clock.advance(3 * LOAD_POLL_MS)
  await tick()
  assert.equal(conn.of('server.load').length, loads)
  link.close()
  link.setToken('ignored')
  assert.equal(conn.token, 'again')
})

test('identical loads and repeated offline messages do not fire onChange', async () => {
  const { conn, link, clock, changes } = setup()
  await bindUp(conn)
  const before = changes()
  clock.advance(LOAD_POLL_MS)
  conn.open('server.load').resolve({ ...LOAD })
  await tick()
  assert.equal(changes(), before, 'same load')
  clock.advance(LOAD_POLL_MS)
  conn.open('server.load').resolve({ ...LOAD, runningAgents: 3 })
  await tick()
  assert.equal(changes(), before + 1)
  assert.equal(link.view().status.load.runningAgents, 3)

  conn.emitStatus('disconnected', 'gone')
  const offline = changes()
  conn.emitStatus('error', 'gone')
  assert.equal(changes(), offline, 'already offline with that message')
  conn.emitStatus('disconnected', 'other')
  assert.equal(changes(), offline + 1)
})

test('an incompatible welcome unsubscribes the mirrored topic and keeps the rows; an upgraded worker recovers', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  conn.emitStatus('disconnected', 'x')
  conn.emitWelcome({ ...WELCOME, capabilities: [] })
  await tick()
  assert.equal(link.view().status.state, 'incompatible')
  assert.deepEqual(conn.of('sub.unsubscribe').map((c) => c.params), [{ topic: 'project:wp' }])
  assert.deepEqual(link.view().project, workerSnapshot('wp'), 'rows kept as they were')
  conn.emitEvent('state.patch', { topic: 'project:wp', rev: 1, ops: [{ op: 'replace', path: '/name', value: 'nope' }] })
  assert.equal(link.view().project.name, 'Home · worker')

  conn.emitStatus('disconnected', 'y')
  conn.emitWelcome(WELCOME)
  await tick()
  const subs = conn.of('sub.subscribe').length
  conn.open('worker.bind').resolve(BOUND)
  await tick()
  assert.equal(conn.of('sub.subscribe').length, subs + 1, 'subscribed again')
  assert.equal(link.view().status.state, 'connected')
})

test('only the current generation’s bind is applied: deferred origins across welcome → drop → welcome', async () => {
  const d = deferredOrigins()
  const { conn, link } = setup({ originOf: d.originOf })
  conn.emitWelcome(WELCOME)
  await tick()
  assert.equal(d.waits.length, 2)
  conn.emitStatus('disconnected', 'x')
  conn.emitWelcome(WELCOME)
  await tick()
  assert.equal(d.waits.length, 4)
  d.release(0, 2)
  await tick()
  assert.equal(conn.of('worker.bind').length, 0, 'the old generation sends nothing')
  d.release(2, 4)
  await tick()
  assert.equal(conn.of('worker.bind').length, 1)
  conn.open('worker.bind').resolve(BOUND)
  await tick()
  assert.equal(link.view().status.state, 'connected')
})

test('a bind pending across topic.ended is dropped; the rebind wins', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  conn.emitStatus('disconnected', 'x')
  conn.emitWelcome(WELCOME) // bind A goes out; the mirror resubscribes project:wp
  await tick()
  const bindA = conn.open('worker.bind')
  conn.emitEvent('topic.ended', { topic: 'project:wp', reason: 'deleted' })
  await tick()
  const bindB = conn.open('worker.bind')
  assert.notEqual(bindA, bindB)
  bindA.resolve(BOUND)
  await tick()
  assert.equal(link.boundProjectId, null, 'A is stale')
  bindB.resolve({ ...BOUND, projectId: 'wp4' })
  await tick()
  assert.equal(link.boundProjectId, 'wp4')
  assert.deepEqual(conn.of('sub.subscribe').at(-1).params, { topic: 'project:wp4' })
  assert.equal(link.view().status.state, 'connected')
})

test('close while originOf is pending never fires onChange', async () => {
  const d = deferredOrigins()
  const { conn, link, changes } = setup({ originOf: d.originOf })
  conn.emitWelcome(WELCOME)
  await tick()
  link.close()
  const after = changes()
  d.release()
  await tick()
  assert.equal(changes(), after)
  assert.equal(conn.of('worker.bind').length, 0)
})

test('a drop while the bind is in flight stays offline, and a late answer changes nothing', async () => {
  const { conn, link, changes } = setup()
  conn.emitWelcome(WELCOME)
  await tick()
  const bind = conn.open('worker.bind')
  conn.keepPendingOnDrop = true
  conn.emitStatus('disconnected', 'socket closed')
  await tick()
  assert.deepEqual(link.view().status, { state: 'offline', message: 'socket closed', labels: { detected: [], custom: [] }, labelsReadOnly: true })
  const after = changes()
  bind.resolve(BOUND)
  await tick()
  assert.deepEqual(link.view().status, { state: 'offline', message: 'socket closed', labels: { detected: [], custom: [] }, labelsReadOnly: true })
  assert.equal(link.boundProjectId, null)
  assert.equal(conn.of('sub.subscribe').length, 0)
  assert.equal(changes(), after)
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

test("worker.bind sends home's session settings; rebind binds again with the new ones", async () => {
  const types = [{ id: 'rev', name: 'Review', systemPrompt: 'look' }]
  let settings = { sessionTypes: types, llmDefault: { provider: 'codex' }, audioAlerts: true, claudeCommand: '/opt/claude', claudeArgs: '--x' }
  const { conn, link } = setup({ homeProject: () => ({ ...HOME_PROJECT, settings }) })
  link.rebind()
  assert.equal(conn.of('worker.bind').length, 0, 'nothing before a welcome')
  await bindUp(conn)
  assert.deepEqual(conn.of('worker.bind')[0].params.settings, { sessionTypes: types, llmDefault: { provider: 'codex' } }, "only the synced keys: not an agent plugin's own (a path on home)")
  settings = { audioAlerts: true }
  link.rebind()
  await tick()
  const again = conn.open('worker.bind')
  assert.deepEqual(again.params.settings, {})
  again.resolve({ projectId: 'wp', repos: [{ homeRepoId: 'hr', repoId: 'wr' }, { homeRepoId: 'hr2', repoId: null }] })
  await tick()
  assert.equal(link.view().status.state, 'connected')
  assert.equal(conn.of('sub.subscribe').length, 1, 'the same project: no new subscription')
  assert.equal(conn.of('worker.bind').length, 2)
})

// ── Task 9: the pty relay ──

function sink() {
  const got = []
  return { got, send: (event, payload) => got.push({ event, ...payload }), bufferedAmount: () => 0 }
}
const dataOf = (s) => s.got.filter((g) => g.event === 'pty.data').map((g) => `${g.data}${g.replay ? '(r)' : ''}`)

test('the first client attach attaches on the worker and gets replay + live', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const attaching = link.attachPty('p9', a)
  await tick()
  const req = conn.open('pty.attach')
  assert.deepEqual(req.params, { ptyId: 'p9' })
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'old', replay: true })
  req.resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  assert.deepEqual(await attaching, { ptyId: 'w1:p9', cols: 80, rows: 24 })
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 2, data: 'new' })
  assert.deepEqual(dataOf(a), ['old(r)', 'new'])
  assert.ok(a.got.every((g) => g.ptyId === 'w1:p9'))
  conn.emitEvent('pty.data', { ptyId: 'other', seq: 1, data: 'x' })
  assert.equal(a.got.length, 2, "another pty's output is not relayed")
})

test('a second client gets its own replay; the first sees live output only, in seq order', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  const first = link.attachPty('p9', a)
  const second = link.attachPty('p9', b)
  await tick()
  assert.equal(conn.of('pty.attach').length, 1, 'attaches are serialized per pty')
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'old', replay: true })
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await first
  await tick()
  assert.equal(conn.of('pty.attach').length, 2)
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'old', replay: true })
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 2, data: 'mid' })
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await second
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 3, data: 'new' })
  assert.deepEqual(dataOf(a), ['old(r)', 'mid', 'new'])
  assert.deepEqual(dataOf(b), ['old(r)', 'mid', 'new'])
  const live = a.got.filter((g) => !g.replay).map((g) => g.seq)
  assert.deepEqual(live, [2, 3], "the first client's live seqs never go back")
})

test('write and resize go to the worker with its own pty id; only from an attached client', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  await assert.rejects(link.ptyRequest('pty.write', 'p9', { data: 'x' }, a), (e) => e.code === 'BAD_REQUEST')
  const attaching = link.attachPty('p9', a)
  await tick()
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await attaching
  const w = link.ptyRequest('pty.write', 'p9', { ptyId: 'w1:p9', data: 'ls' }, a)
  await tick()
  assert.deepEqual(conn.open('pty.write').params, { ptyId: 'p9', data: 'ls' })
  conn.open('pty.write').resolve(null)
  assert.equal(await w, null)
  const r = link.ptyRequest('pty.resize', 'p9', { ptyId: 'w1:p9', cols: 100, rows: 30 }, a)
  await tick()
  assert.deepEqual(conn.open('pty.resize').params, { ptyId: 'p9', cols: 100, rows: 30 })
  conn.open('pty.resize').resolve(null)
  await r
})

test('the last detach detaches on the worker; dropSink detaches everything that sink held', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  for (const [s, id] of [[a, 'p1'], [b, 'p1'], [a, 'p2']]) {
    const p = link.attachPty(id, s)
    await tick()
    conn.open('pty.attach').resolve({ ptyId: id, cols: 80, rows: 24 })
    await p
  }
  await link.detachPty('p1', a)
  assert.equal(conn.of('pty.detach').length, 0, 'b still holds p1')
  link.dropSink(b)
  await tick()
  assert.deepEqual(conn.of('pty.detach').map((c) => c.params), [{ ptyId: 'p1' }])
  link.dropSink(a)
  await tick()
  assert.deepEqual(conn.of('pty.detach').map((c) => c.params), [{ ptyId: 'p1' }, { ptyId: 'p2' }])
  conn.emitEvent('pty.data', { ptyId: 'p2', seq: 9, data: 'late' })
  assert.equal(dataOf(a).includes('late'), false)
})

test('pty.exit and pty.resized reach every attached client; exit ends the relay entry', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  for (const s of [a, b]) {
    const p = link.attachPty('p9', s)
    await tick()
    conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
    await p
  }
  conn.emitEvent('pty.resized', { ptyId: 'p9', cols: 90, rows: 20 })
  conn.emitEvent('pty.exit', { ptyId: 'p9', exitCode: 0 })
  for (const s of [a, b]) {
    assert.deepEqual(s.got.map((g) => g.event), ['pty.resized', 'pty.exit'])
    assert.equal(s.got[1].ptyId, 'w1:p9')
  }
  await link.detachPty('p9', a)
  assert.equal(conn.of('pty.detach').length, 0, 'nothing left to detach on the worker')
})

test('a failed worker attach leaves no relay entry', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const p = link.attachPty('p9', a)
  await tick()
  conn.open('pty.attach').reject(new ClientError('PTY_NOT_FOUND', 'gone'))
  await assert.rejects(p, (e) => e.code === 'PTY_NOT_FOUND')
  link.dropSink(a)
  await tick()
  assert.equal(conn.of('pty.detach').length, 0)
})

test('a drop clears the relays silently; after the reconnect a client attaches again and gets a fresh replay', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const p = link.attachPty('p9', a)
  await tick()
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await p
  conn.emitStatus('disconnected', 'gone')
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 5, data: 'stale' })
  assert.deepEqual(a.got, [], 'nothing is sent: the row loses its pty while offline, and clients detach')
  await link.detachPty('p9', a)
  assert.equal(conn.of('pty.detach').length, 0, 'no relay entry left')
  await bindUp(conn)
  const again = link.attachPty('p9', a)
  await tick()
  assert.equal(conn.of('pty.attach').length, 2, 'attached again on the worker')
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'old', replay: true })
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await again
  assert.deepEqual(dataOf(a), ['old(r)'])
})

test('a client that detaches while its attach is in flight is not attached; home detaches on the worker after', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const p = link.attachPty('p9', a)
  await tick()
  await link.detachPty('p9', a)
  assert.equal(conn.of('pty.detach').length, 0, 'not attached on the worker yet')
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await p
  await tick()
  assert.deepEqual(conn.of('pty.detach').map((c) => c.params), [{ ptyId: 'p9' }])
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 2, data: 'x' })
  assert.deepEqual(a.got, [])
})

test('the last client leaving while another attach waits: detach, then that attach attaches again', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  const c = sink()
  const pa = link.attachPty('p9', a)
  const pb = link.attachPty('p9', b)
  await tick()
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pa
  await tick()
  // b's attach is in flight; a leaves: b still counts, no detach
  await link.detachPty('p9', a)
  assert.equal(conn.of('pty.detach').length, 0)
  const pc = link.attachPty('p9', c)
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pb
  await tick()
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pc
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 5, data: 'live' })
  assert.deepEqual(dataOf(b), ['live'])
  assert.deepEqual(dataOf(c), ['live'])
  await link.detachPty('p9', b)
  void link.detachPty('p9', c) // waits for the worker's answer
  await tick()
  assert.deepEqual(conn.of('pty.detach').map((x) => x.params), [{ ptyId: 'p9' }])
  conn.open('pty.detach').resolve(null)
})

test('an attach that waited across a drop fails NOT_CONNECTED and sends nothing', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  const pa = link.attachPty('p9', a)
  const pb = link.attachPty('p9', b)
  await tick()
  conn.keepPendingOnDrop = true
  conn.emitStatus('disconnected', 'gone')
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pa
  await assert.rejects(pb, (e) => e.code === 'NOT_CONNECTED')
  assert.equal(conn.of('pty.attach').length, 1)
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 5, data: 'x' })
  assert.deepEqual(a.got, [])
})

// ── Task 9 review ──

/** Attaches `s` to `ptyId` with the worker answering at once (no replay). */
async function attachNow(conn, link, ptyId, s) {
  const p = link.attachPty(ptyId, s)
  await tick()
  conn.open('pty.attach').resolve({ ptyId, cols: 80, rows: 24 })
  return p
}

for (const how of ['detachPty', 'dropSink']) {
  test(`a queued attach whose client went (${how}) is never sent or attached; home detaches after the first leaves`, async () => {
    const { conn, link } = setup()
    await bindUp(conn)
    const a = sink()
    const b = sink()
    const pa = link.attachPty('p9', a)
    const pb = link.attachPty('p9', b)
    await tick()
    if (how === 'detachPty') await link.detachPty('p9', b)
    else link.dropSink(b)
    conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
    await pa
    await assert.rejects(pb)
    await tick()
    assert.equal(conn.of('pty.attach').length, 1, 'one worker attach')
    conn.emitEvent('pty.data', { ptyId: 'p9', seq: 2, data: 'live' })
    assert.deepEqual(b.got, [], 'b never attached')
    void link.detachPty('p9', a)
    await tick()
    assert.deepEqual(conn.of('pty.detach').map((c) => c.params), [{ ptyId: 'p9' }])
    conn.open('pty.detach').resolve(null)
  })
}

test('a second client gets live output only once its replay began: no chunk twice', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  await attachNow(conn, link, 'p9', a)
  const pb = link.attachPty('p9', b)
  await tick()
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'Y' }) // live, before the worker ran b's attach
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 0, data: 'X', replay: true })
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'Y', replay: true })
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pb
  assert.deepEqual(dataOf(b), ['X(r)', 'Y(r)'])
  assert.deepEqual(dataOf(a), ['Y'])
})

test('pty.exit and pty.resized reach a client whose attach is in flight', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const pa = link.attachPty('p9', a)
  await tick()
  conn.emitEvent('pty.resized', { ptyId: 'p9', cols: 90, rows: 20 })
  conn.emitEvent('pty.exit', { ptyId: 'p9', exitCode: 1 })
  assert.deepEqual(a.got.map((g) => g.event), ['pty.resized', 'pty.exit'])
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pa
})

test('query replies reach the worker only from the reply owner, the earliest client still attached', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const b = sink()
  await attachNow(conn, link, 'p9', a)
  await attachNow(conn, link, 'p9', b)
  const cpr = '\x1b[12;5R'
  assert.equal(await link.ptyRequest('pty.write', 'p9', { data: cpr }, b), null, "b's reply is dropped")
  assert.equal(conn.of('pty.write').length, 0)
  const typed = link.ptyRequest('pty.write', 'p9', { data: 'ls' }, b)
  await tick()
  conn.open('pty.write').resolve(null)
  await typed
  const owner = link.ptyRequest('pty.write', 'p9', { data: cpr }, a)
  await tick()
  conn.open('pty.write').resolve(null)
  await owner
  assert.deepEqual(conn.of('pty.write').map((c) => c.params.data), ['ls', cpr])
  await link.detachPty('p9', a)
  const next = link.ptyRequest('pty.write', 'p9', { data: cpr }, b)
  await tick()
  conn.open('pty.write').resolve(null)
  await next
  assert.equal(conn.of('pty.write').length, 3, 'b owns the replies once a detached')
})

test('a congested client is refused CONGESTED at attach, also when its turn comes', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const slow = { ...sink(), bufferedAmount: () => 5 * 1024 * 1024 }
  await assert.rejects(link.attachPty('p9', slow), (e) => e.code === 'CONGESTED')
  const a = sink()
  let backlog = 0
  const b = { ...sink(), bufferedAmount: () => backlog }
  const pa = link.attachPty('p9', a)
  const pb = link.attachPty('p9', b)
  backlog = 5 * 1024 * 1024
  await tick()
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await pa
  await assert.rejects(pb, (e) => e.code === 'CONGESTED')
  assert.equal(conn.of('pty.attach').length, 1)
})

test('a client attached and attaching again gets each live chunk once', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  await attachNow(conn, link, 'p9', a)
  const again = link.attachPty('p9', a)
  await tick()
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 0, data: 'old', replay: true })
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'live' })
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await again
  assert.deepEqual(dataOf(a), ['old(r)', 'live'])
})

test('attaches queued behind an exit fail PTY_NOT_FOUND; behind a drop, NOT_CONNECTED', async () => {
  {
    const { conn, link } = setup()
    await bindUp(conn)
    const a = sink()
    const b = sink()
    const pa = link.attachPty('p9', a)
    const pb = link.attachPty('p9', b)
    await tick()
    conn.emitEvent('pty.exit', { ptyId: 'p9', exitCode: 0 })
    conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
    await pa
    await assert.rejects(pb, (e) => e.code === 'PTY_NOT_FOUND')
    assert.equal(conn.of('pty.attach').length, 1)
  }
  {
    const { conn, link } = setup()
    await bindUp(conn)
    const pa = link.attachPty('p9', sink())
    const pb = link.attachPty('p9', sink())
    await tick()
    conn.keepPendingOnDrop = true
    conn.emitStatus('disconnected', 'gone')
    conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
    await pa
    await assert.rejects(pb, (e) => e.code === 'NOT_CONNECTED')
  }
})

// ── Final review ──

test('a malformed worker project keeps the last good one and shows offline until a good one comes', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const good = { ...workerSnapshot('wp'), repositories: [{ id: 'wr', name: 'r', path: '/w/r', branchData: {}, worktrees: [{ id: 'kw', name: 'k', path: '/w/k', branch: 'k', isMain: false, loaded: true, sessions: [{ id: 'ks', ptyId: 'p9' }] }] }] }
  conn.emitEvent('state.patch', { topic: 'project:wp', rev: 1, ops: [{ op: 'replace', path: '/repositories', value: good.repositories }] })
  assert.equal(link.view().project.repositories[0].worktrees[0].id, 'kw')
  let rev = 1
  const bads = [null, [{ id: 'wr', worktrees: null }], [{ id: 'wr', worktrees: [{ id: 'kw', isMain: false, sessions: 7 }] }], [{ id: 'wr', worktrees: [{ id: 5, isMain: false, sessions: [] }] }], [{ id: 'wr', worktrees: [{ id: 'kw', isMain: false, sessions: [{ id: 'ks', ptyId: 3 }] }] }]]
  for (const value of bads) {
    conn.emitEvent('state.patch', { topic: 'project:wp', rev: ++rev, ops: [{ op: 'replace', path: '/repositories', value }] })
    assert.equal(link.view().project.repositories[0].worktrees[0].id, 'kw', `kept the last good project (${JSON.stringify(value)})`)
    assert.equal(link.view().status.state, 'offline')
    assert.match(link.view().status.message, /cannot read/)
  }
  conn.emitEvent('state.patch', { topic: 'project:wp', rev: ++rev, ops: [{ op: 'replace', path: '/repositories', value: good.repositories }] })
  assert.equal(link.view().status.state, 'connected')
  assert.equal(link.view().status.message, undefined)
  assert.deepEqual(link.view().status.load, LOAD, 'the load is kept')
})

test('a worker project over the size bound is refused', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const many = Array.from({ length: 5001 }, (_, i) => ({ id: `w${i}`, name: 'x', path: '/x', isMain: false, loaded: false, sessions: [] }))
  conn.emitEvent('state.patch', { topic: 'project:wp', rev: 1, ops: [{ op: 'replace', path: '/repositories', value: [{ id: 'wr', name: 'r', path: '/w/r', branchData: {}, worktrees: many }] }] })
  assert.equal(link.view().status.state, 'offline')
  assert.deepEqual(link.view().project.repositories, [])
})

test('relayed pty events carry only their known fields', async () => {
  const { conn, link } = setup()
  await bindUp(conn)
  const a = sink()
  const p = link.attachPty('p9', a)
  await tick()
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 1, data: 'old', replay: true, extra: 'x' })
  conn.open('pty.attach').resolve({ ptyId: 'p9', cols: 80, rows: 24 })
  await p
  conn.emitEvent('pty.data', { ptyId: 'p9', seq: 2, data: 'new', junk: { big: 1 } })
  conn.emitEvent('pty.resized', { ptyId: 'p9', cols: 90, rows: 20, data: 'nope' })
  conn.emitEvent('pty.exit', { ptyId: 'p9', exitCode: 0, cols: 1 })
  assert.deepEqual(a.got, [
    { event: 'pty.data', ptyId: 'w1:p9', seq: 1, data: 'old', replay: true },
    { event: 'pty.data', ptyId: 'w1:p9', seq: 2, data: 'new' },
    { event: 'pty.resized', ptyId: 'w1:p9', cols: 90, rows: 20 },
    { event: 'pty.exit', ptyId: 'w1:p9', exitCode: 0 }
  ])
})

// ── Worker servers 2a: home's tools over the link ──

const TOOLS = { tools: [{ name: 'list_worktrees', description: 'lists', inputSchema: { type: 'object' } }], instructions: 'Controls this Trek project' }
const TOOLS_WELCOME = { ...WELCOME, capabilities: ['worker', 'workerTools'] }

test('worker.bind sends homeTools and homeInstructions to a worker with the workerTools capability', async () => {
  let tools = TOOLS
  const { conn, link } = setup({ homeTools: () => tools })
  await bindUp(conn, 'wp', { welcome: TOOLS_WELCOME })
  const first = conn.of('worker.bind')[0].params
  assert.deepEqual(first.homeTools, TOOLS.tools)
  assert.equal(first.homeInstructions, TOOLS.instructions)
  // No MCP on home (the list is undefined): neither key
  tools = undefined
  link.rebind()
  await tick()
  const again = conn.open('worker.bind').params
  assert.equal('homeTools' in again, false)
  assert.equal('homeInstructions' in again, false)
})

test('worker.bind sends no home tools to a worker without the workerTools capability, nor without a homeTools dep', async () => {
  let asked = 0
  const a = setup({ homeTools: () => (asked++, TOOLS) })
  await bindUp(a.conn)
  const params = a.conn.of('worker.bind')[0].params
  assert.equal('homeTools' in params, false)
  assert.equal('homeInstructions' in params, false)
  assert.equal(asked, 0, 'the list is not even built')

  const b = setup()
  await bindUp(b.conn, 'wp', { welcome: TOOLS_WELCOME })
  assert.equal('homeTools' in b.conn.of('worker.bind')[0].params, false)
})

test('a worker.toolCall for the bound worker project reaches onToolCall once; anything else is ignored', async () => {
  const calls = []
  const { conn, link } = setup({ homeTools: () => TOOLS, onToolCall: (c) => calls.push(c) })
  conn.emitEvent('worker.toolCall', { projectId: 'wp', callId: 'c0', tool: 'list_worktrees', args: {} })
  assert.equal(calls.length, 0, 'not bound yet')
  await bindUp(conn, 'wp', { welcome: TOOLS_WELCOME })
  const good = { projectId: 'wp', callId: 'c1', tool: 'list_worktrees', args: { a: 1 } }
  conn.emitEvent('worker.toolCall', good)
  assert.deepEqual(calls, [good])
  conn.emitEvent('worker.toolCall', { ...good, projectId: 'other' })
  conn.emitEvent('worker.toolCall', null)
  conn.emitEvent('worker.toolCall', 'x')
  conn.emitEvent('worker.toolCall', { ...good, callId: 5 })
  conn.emitEvent('worker.toolCall', { ...good, tool: undefined })
  conn.emitEvent('worker.toolCall', { ...good, args: [] })
  conn.emitEvent('worker.toolCall', { ...good, args: null })
  conn.emitEvent('worker.toolCall', { ...good, args: 'x' })
  assert.equal(calls.length, 1)
  link.close()
  conn.emitEvent('worker.toolCall', good)
  assert.equal(calls.length, 1, 'nothing after close')
})

test('labels: from the welcome, then each server.labelsChanged; kept while offline', async () => {
  const { conn, link } = setup()
  await bindUp(conn, 'wp', { welcome: { ...WELCOME, capabilities: ['worker', 'serverLabels'], labels: { detected: ['macos', 'arm64'], custom: ['gpu'] } } })
  assert.deepEqual(link.view().status.labels, { detected: ['macos', 'arm64'], custom: ['gpu'] })
  assert.equal(link.view().status.labelsReadOnly, undefined)
  conn.emitEvent('server.labelsChanged', { labels: { detected: ['macos', 'arm64'], custom: [] } })
  assert.deepEqual(link.view().status.labels, { detected: ['macos', 'arm64'], custom: [] })
  conn.emitStatus('disconnected', 'gone')
  assert.equal(link.view().status.state, 'offline')
  assert.deepEqual(link.view().status.labels, { detected: ['macos', 'arm64'], custom: [] }, 'the last labels stay')
})

test("2c-2b: the link's status carries the worker's client capabilities from its welcome, and keeps them while offline", async () => {
  const { conn, link } = setup()
  assert.equal(link.view().status.capabilities, undefined, 'absent before the first welcome')
  await bindUp(conn, 'wp', { welcome: { ...WELCOME, capabilities: [...WELCOME.capabilities, 'workerStacks', 'workerPromote'] } })
  assert.deepEqual(link.view().status.capabilities, ['workerStacks', 'workerPromote'], 'only the ones clients gate on')
  conn.emitStatus('disconnected', 'socket closed')
  assert.equal(link.view().status.state, 'offline')
  assert.deepEqual(link.view().status.capabilities, ['workerStacks', 'workerPromote'], 'kept while offline')
})

test('2c-2b: an older worker (no client capabilities) has no capabilities in its status', async () => {
  const { conn, link } = setup()
  await bindUp(conn, 'wp', { welcome: WELCOME })
  assert.equal(link.view().status.capabilities, undefined)
})

test('labels: a malformed event is ignored; an event changes nothing visible when equal', async () => {
  const { conn, link, changes } = setup()
  await bindUp(conn, 'wp', { welcome: { ...WELCOME, capabilities: ['worker', 'serverLabels'], labels: { detected: ['linux'], custom: [] } } })
  const before = changes()
  conn.emitEvent('server.labelsChanged', { labels: { detected: 'nope' } })
  conn.emitEvent('server.labelsChanged', { labels: { detected: ['linux'], custom: [] } })
  assert.equal(changes(), before)
  assert.deepEqual(link.view().status.labels, { detected: ['linux'], custom: [] })
})

test('labels: an older worker gets its OS from welcome.platform and is read-only', async () => {
  const { conn, link } = setup()
  await bindUp(conn, 'wp', { welcome: { ...WELCOME, platform: 'win32' } })
  assert.deepEqual(link.view().status.labels, { detected: ['windows'], custom: [] })
  assert.equal(link.view().status.labelsReadOnly, true)
})

test('labels: a welcome and an event are filtered to valid labels and capped', async () => {
  const { conn, link } = setup()
  const many = Array.from({ length: 200 }, (_, i) => `l${i}`)
  await bindUp(conn, 'wp', { welcome: { ...WELCOME, capabilities: ['worker', 'serverLabels'], labels: { detected: ['macos', 'BAD LABEL', ...many], custom: ['gpu', 'no good!', ...many] } } })
  let l = link.view().status.labels
  assert.equal(l.detected.length, 128)
  assert.equal(l.detected[0], 'macos')
  assert.ok(!l.detected.includes('BAD LABEL'))
  assert.equal(l.custom.length, 32)
  assert.deepEqual(l.custom.slice(0, 2), ['gpu', 'l0'])
  conn.emitEvent('server.labelsChanged', { labels: { detected: ['x y', 'linux'], custom: many } })
  l = link.view().status.labels
  assert.deepEqual(l.detected, ['linux'])
  assert.equal(l.custom.length, 32)
})
