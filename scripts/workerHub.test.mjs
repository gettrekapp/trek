// scripts/workerHub.test.mjs — home side: WorkerHub decorates the published project, attaches,
// detaches and re-attaches workers, keeps their tokens in secrets; ProjectState's decorator hooks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTopic } from '../src/shared/model/topics.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { createSecretFile } from '../server/src/secrets.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { resetRuntime } from '../server/src/projects/model.ts'
import { ClientError } from '../src/shared/client/index.ts'
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { HOME_LOAD_POLL_MS, MAX_BRIDGED_CALLS, MAX_BRIDGED_RESULT_BYTES, WorkerHub, workerSecretName } from '../server/src/workers/hub.ts'
import { WorkerLink } from '../server/src/workers/link.ts'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { SessionManager } from '../server/src/sessions/manager.ts'
import { builtinAgents } from './agentsHarness.mjs'
import { fakeTimers } from './clientFakes.mjs'
import { removeDir } from './testPlatform.mjs'

const HOME_LOAD = { runningAgents: 2, loadavg1: 0.5, cpus: 8 }

function memorySecrets() {
  const map = new Map()
  return {
    map,
    get: (name) => map.get(name) ?? null,
    set: (name, value) => (value === null ? map.delete(name) : map.set(name, value)),
    setIfAbsent: (name, value) => (map.has(name) ? false : (map.set(name, value), true)),
    keys: () => [...map.keys()]
  }
}

/** A stand-in for WorkerLink: its view is whatever the test sets. */
function fakeFactory({ changeOnCreate = false } = {}) {
  const made = []
  const newLink = (projectId, entry, index, token, hooks, noTokenMessage) => {
    const link = {
      projectId,
      entry,
      index,
      token,
      noTokenMessage,
      serverId: null,
      hooks,
      closed: false,
      tokens: [],
      status: { state: 'connecting' },
      project: null,
      repoMap: {},
      name: entry.name,
      boundProjectId: null,
      conn: {
        /** Every request: {method, params}; `answer(method, params)` gives its outcome (default null) */
        calls: [],
        answer: () => Promise.resolve(null),
        request(method, params) {
          link.conn.calls.push({ method, params })
          return link.conn.answer(method, params)
        }
      },
      mirror: {},
      has: () => true,
      view() {
        return { workerId: entry.id, name: link.name, index, project: link.project, offline: link.status.state !== 'connected', repoMap: link.repoMap, status: link.status }
      },
      close() {
        link.closed = true
      },
      setToken(t) {
        link.tokens.push(t)
      },
      rebinds: 0,
      rebind() {
        link.rebinds++
      }
    }
    made.push(link)
    // The real link may report a change from its constructor, before the hub holds it.
    if (changeOnCreate) hooks.onChange()
    return link
  }
  return { made, newLink }
}

function homeState() {
  const hub = new TopicHub()
  const saved = []
  let n = 0
  const projects = new ProjectState({ hub, store: { save: (p) => saved.push(structuredClone(p)), remove() {} }, onSummariesChange() {}, newId: () => `id${++n}` })
  const projectId = projects.create('P', [{ registered: { id: 'reg', name: 'repo', path: '/nowhere/repo' }, name: undefined }])
  const homeRepoId = projects.require(projectId).repositories[0].id
  return { hub, saved, projects, projectId, homeRepoId }
}

function setup({ before, changeOnCreate, secrets = memorySecrets(), newLink, homeLabels = () => ({ detected: ['macos'], custom: [] }) } = {}) {
  const state = homeState()
  before?.(state)
  const factory = fakeFactory({ changeOnCreate })
  let attention = 0
  let onAttention = () => {}
  const clock = fakeTimers()
  const load = { now: HOME_LOAD, reads: 0 }
  const workers = new WorkerHub({
    projects: state.projects,
    secrets,
    newLink: newLink ?? factory.newLink,
    homeLoad: () => (load.reads++, load.now),
    homeLabels,
    refreshAttention: () => {
      attention++
      onAttention()
    },
    timers: clock.timers
  })
  const sessions = { forgetProject() {}, forgetRepo() {}, forgetGlobal() {}, refreshAttention() {}, blockPath: () => () => {} }
  const ctx = { store: { config: { repos: [] } }, hub: state.hub, subscriber: { send() {} }, projects: state.projects, poller: {}, sessions, terminal: { send() {}, bufferedAmount: () => 0 }, workers }
  const call = (method, params) => dispatchV2(method, params, ctx)
  const snapshot = () => state.hub.subscribe(projectTopic(state.projectId), { send() {} }).snapshot
  return { ...state, clock, load, workers, secrets, made: factory.made, attention: () => attention, onAttention: (fn) => (onAttention = fn), ctx, call, snapshot }
}

/** A worker project with one main checkout and one worktree with a session, its repo `wr` */
function workerProject() {
  return {
    id: 'wp',
    name: 'P',
    globalSessions: [],
    repositories: [
      {
        id: 'wr',
        name: 'repo',
        path: '/w/repo',
        branchData: {},
        worktrees: [
          { id: 'kmain', name: 'repo', path: '/w/repo', isMain: true, loaded: false, sessions: [] },
          { id: 'kw', name: 'feat', path: '/w/feat', branch: 'feat', isMain: false, loaded: true, sessions: [{ id: 'ks', name: 'claude', ptyId: 'p9' }] }
        ]
      }
    ]
  }
}

test('setDecorator publishes the composed project and republish skips no-op changes', () => {
  const { hub, projects, projectId } = homeState()
  const topic = projectTopic(projectId)
  const rev0 = hub.rev(topic)
  projects.setDecorator((p) => ({ ...p, x: 1 }))
  assert.equal(hub.subscribe(topic, { send() {} }).snapshot.x, 1)
  const rev1 = hub.rev(topic)
  assert.equal(rev1, rev0 + 1)
  projects.republish(projectId)
  projects.republish(projectId)
  assert.equal(hub.rev(topic), rev1, 'an unchanged republish sends nothing')
  projects.apply(projectId, (d) => {
    d.name = 'Q'
  })
  const after = hub.subscribe(topic, { send() {} }).snapshot
  assert.equal(after.x, 1, 'commit publishes through the decorator')
  assert.equal(after.name, 'Q')
  assert.equal(projects.require(projectId).x, undefined, 'the stored project is never decorated')
  projects.republish('no-such-project') // unknown ids are ignored
})

test('project.attachWorker saves the entry, keeps the token in secrets, starts a link', async () => {
  const s = setup()
  const out = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://127.0.0.1:1', token: 't' })
  assert.equal(out.ok, true, JSON.stringify(out))
  const id = out.result.workerId
  assert.deepEqual(s.projects.require(s.projectId).workers, [{ id, url: 'ws://127.0.0.1:1/', name: '127.0.0.1:1', accepting: true }])
  assert.ok(s.saved.at(-1).workers, 'persisted')
  assert.equal(s.secrets.get(`worker:${id}`), 't')
  assert.equal(workerSecretName(id), `worker:${id}`)
  assert.equal(s.made.length, 1)
  assert.equal(s.made[0].token, 't')
  assert.equal(s.made[0].entry.id, id)
  assert.equal(s.workers.link(s.projectId, id), s.made[0])
  assert.equal(s.workers.linkByIndex(s.made[0].index), s.made[0])
  const snap = s.snapshot()
  assert.deepEqual(snap.workerStatus, { [id]: { state: 'connecting' } })
  assert.deepEqual(snap.homeLoad, HOME_LOAD)
  assert.equal(s.projects.require(s.projectId).workerStatus, undefined, 'runtime fields stay out of the stored project')
})

test('attachWorker refuses a non-ws URL, a bad token and a URL already attached', async () => {
  const s = setup()
  for (const url of ['http://127.0.0.1:1', 'not a url', 'file:///x']) {
    const out = await s.call('project.attachWorker', { projectId: s.projectId, url, token: 't' })
    assert.equal(out.error?.code, 'BAD_REQUEST', url)
  }
  assert.equal((await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: '' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 'x'.repeat(513) })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })).ok, true)
  // The same server written differently (case, trailing slash) is the same worker.
  for (const url of ['ws://h:1', 'ws://H:1/', 'WS://h:1']) {
    const out = await s.call('project.attachWorker', { projectId: s.projectId, url, token: 't' })
    assert.equal(out.error?.code, 'CONFLICT', url)
  }
  assert.equal(s.made.length, 1)
  assert.equal(s.secrets.keys().length, 1)
  assert.equal((await s.call('project.attachWorker', { projectId: 'nope', url: 'ws://h:2', token: 't' })).error?.code, 'NOT_FOUND')
})

test('attachWorker on a worker project is refused', async () => {
  const s = setup({
    before: ({ projects, projectId }) => projects.apply(projectId, (d) => {
      d.workerOf = { serverId: 'S', projectId: 'HP' }
    })
  })
  assert.equal((await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })).error?.code, 'BAD_REQUEST')
})

test('detachWorker closes the link, removes the entry and the token; the overlay goes', async () => {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const link = s.made[0]
  link.status = { state: 'connected' }
  link.project = workerProject()
  link.repoMap = { [s.homeRepoId]: 'wr' }
  link.hooks.onChange()
  assert.equal(s.snapshot().repositories[0].worktrees.length, 3, "home's main, the worker's main checkout and its worktree")
  assert.equal(s.workers.index(s.projectId).worktrees.get('kw').workerId, result.workerId)

  assert.equal((await s.call('project.detachWorker', { projectId: s.projectId, workerId: 'nope' })).error?.code, 'NOT_FOUND')
  const out = await s.call('project.detachWorker', { projectId: s.projectId, workerId: result.workerId })
  assert.equal(out.ok, true)
  assert.equal(out.result, null)
  assert.equal(link.closed, true)
  assert.equal(s.projects.require(s.projectId).workers, undefined)
  assert.equal(s.secrets.get(`worker:${result.workerId}`), null)
  assert.equal(s.workers.link(s.projectId, result.workerId), undefined)
  assert.equal(s.workers.linkByIndex(link.index), undefined)
  const snap = s.snapshot()
  assert.equal(snap.repositories[0].worktrees.length, 1, 'worker rows gone')
  assert.equal(snap.workerStatus, undefined)
  assert.equal(snap.homeLoad, undefined)
  assert.equal(s.workers.index(s.projectId), undefined, 'no workers, no index')
})

test('setWorker changes accepting', async () => {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  assert.equal((await s.call('project.setWorker', { projectId: s.projectId, workerId: result.workerId, accepting: false })).ok, true)
  assert.equal(s.projects.require(s.projectId).workers[0].accepting, false)
  assert.equal(s.saved.at(-1).workers[0].accepting, false, 'persisted')
  assert.equal((await s.call('project.setWorker', { projectId: s.projectId, workerId: result.workerId, accepting: 'no' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('project.setWorker', { projectId: s.projectId, workerId: 'nope', accepting: true })).error?.code, 'NOT_FOUND')
})

test('project.reattachWorker stores the new token and hands it to the link', async () => {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const out = await s.call('project.reattachWorker', { projectId: s.projectId, workerId: result.workerId, token: 't2' })
  assert.equal(out.ok, true)
  assert.equal(out.result, null)
  assert.equal(s.secrets.get(`worker:${result.workerId}`), 't2')
  assert.deepEqual(s.made[0].tokens, ['t2'])
  assert.equal(s.made.length, 1, 'the same link reconnects')
  assert.equal((await s.call('project.reattachWorker', { projectId: s.projectId, workerId: 'nope', token: 't3' })).error?.code, 'NOT_FOUND')
  assert.equal((await s.call('project.reattachWorker', { projectId: s.projectId, workerId: result.workerId, token: '' })).error?.code, 'BAD_REQUEST')
  assert.equal(s.secrets.get(`worker:${result.workerId}`), 't2')
})

test('worker methods without a hub answer NOT_FOUND', async () => {
  const s = setup()
  const out = await dispatchV2('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' }, { ...s.ctx, workers: undefined })
  assert.equal(out.error?.code, 'NOT_FOUND')
})

test('links start for saved workers at boot, with their stored tokens', () => {
  const secrets = memorySecrets()
  secrets.set('worker:w1', 'tok1')
  const s = setup({
    secrets,
    before: ({ projects, projectId }) => projects.apply(projectId, (d) => {
      d.workers = [
        { id: 'w1', url: 'ws://a:1/', name: 'a', accepting: true },
        { id: 'w2', url: 'ws://b:1/', name: 'b', accepting: false }
      ]
    })
  })
  assert.deepEqual(s.made.map((l) => [l.entry.id, l.token]), [['w1', 'tok1'], ['w2', '']])
  assert.notEqual(s.made[0].index, s.made[1].index)
  // The boot publish was undecorated; the hub's decorator republished it.
  assert.deepEqual(Object.keys(s.snapshot().workerStatus), ['w1', 'w2'])
})

test('a missing token gives needs-auth without connecting (a real WorkerLink)', () => {
  const clock = fakeTimers()
  const conns = []
  const fakeConn = (url, token) => {
    const conn = {
      url,
      token,
      status: 'disconnected',
      timers: clock.timers,
      connects: 0,
      on: () => () => {},
      connect() {
        conn.connects++
      },
      setToken(t) {
        conn.token = t
        conn.connects++
      },
      close() {
        conn.status = 'closed'
      },
      request: () => Promise.reject(new Error('not connected'))
    }
    conns.push(conn)
    return conn
  }
  const s = setup({
    before: ({ projects, projectId }) => projects.apply(projectId, (d) => {
      d.workers = [{ id: 'w1', url: 'ws://a:1/', name: 'a', accepting: true }]
    }),
    newLink: (projectId, entry, index, token, hooks) =>
      new WorkerLink(entry, index, token, {
        homeServerId: 'H',
        homeProjectId: projectId,
        homeProject: () => ({ name: 'P', repositories: [] }),
        originOf: async () => null,
        connect: fakeConn,
        onChange: hooks.onChange,
        onName: hooks.onName
      })
  })
  assert.equal(conns.length, 1)
  assert.equal(conns[0].connects, 0, 'never connects without a token')
  assert.equal(s.snapshot().workerStatus.w1.state, 'needs-auth')
  s.workers.closeAll()
  assert.equal(conns[0].status, 'closed')
})

test('the hub republishes the home project and refreshes attention when a link changes', async () => {
  const s = setup({ changeOnCreate: true })
  const before = s.attention()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  assert.ok(s.attention() > before, 'a change from the link constructor is tolerated')
  const link = s.made[0]
  const topic = projectTopic(s.projectId)
  const rev = s.hub.rev(topic)
  const count = s.attention()
  link.status = { state: 'connected' }
  link.project = workerProject()
  link.repoMap = { [s.homeRepoId]: 'wr' }
  link.hooks.onChange()
  assert.equal(s.hub.rev(topic), rev + 1)
  assert.equal(s.attention(), count + 1)
  const rows = s.snapshot().repositories[0].worktrees
  assert.equal(rows.length, 3)
  const kw = rows.find((w) => w.id === 'kw')
  assert.deepEqual(kw.server, { id: result.workerId, name: 'h:1' })
  assert.equal(kw.sessions[0].ptyId, `w${link.index}:p9`)
  assert.equal(s.workers.index(s.projectId).sessions.get('ks'), result.workerId)
  // A change that changes nothing publishes nothing.
  link.hooks.onChange()
  assert.equal(s.hub.rev(topic), rev + 1)
  // Offline keeps the rows, marked.
  link.status = { state: 'offline', message: 'gone' }
  link.hooks.onChange()
  assert.equal(s.snapshot().repositories[0].worktrees.find((w) => w.id === 'kw').serverOffline, true)
  // decoratedAll gives attention the overlay.
  assert.equal(s.workers.decoratedAll()[0].repositories[0].worktrees.length, 3)
})

test('a link reporting a new name saves it to the worker entry', async () => {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  s.made[0].hooks.onName('box')
  assert.equal(s.projects.require(s.projectId).workers[0].name, 'box')
  assert.equal(s.saved.at(-1).workers[0].name, 'box', 'persisted')
  await s.call('project.detachWorker', { projectId: s.projectId, workerId: result.workerId })
  s.made[0].hooks.onName('late') // the entry is gone: nothing to save, no throw
  assert.equal(s.projects.require(s.projectId).workers, undefined)
})

test('project.delete forgets the project\'s links', async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const out = await s.call('project.delete', { projectId: s.projectId })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(s.made[0].closed, true)
  assert.deepEqual(s.workers.linksOf(s.projectId), [])
  assert.equal(s.workers.linkByIndex(s.made[0].index), undefined)
})

test('closeAll closes every link', async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:2', token: 't' })
  s.workers.closeAll()
  assert.deepEqual(s.made.map((l) => l.closed), [true, true])
  assert.deepEqual(s.workers.linksOf(s.projectId), [])
})

test('tokens go to the server\'s 0600 secrets file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-worker-hub-'))
  t.after(() => removeDir(dir))
  const path = join(dir, 'secrets.json')
  const s = setup({ secrets: createSecretFile(path) })
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 'secret-t' })
  assert.equal(JSON.parse(readFileSync(path, 'utf8'))[`worker:${result.workerId}`], 'secret-t')
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
})

/** A ServerConnection stand-in a real WorkerLink can drive: `welcome(serverId)` emits like the real one. */
function eventConn(clock) {
  const listeners = { status: new Set(), welcome: new Set(), event: new Set() }
  const emit = (kind, v) => {
    for (const fn of [...listeners[kind]]) fn(v)
  }
  const conn = {
    status: 'disconnected',
    timers: clock.timers,
    calls: [],
    on(kind, fn) {
      listeners[kind].add(fn)
      return () => listeners[kind].delete(fn)
    },
    connect() {
      conn.status = 'connecting'
    },
    setToken() {},
    close() {
      conn.status = 'closed'
      emit('status', { status: 'closed', message: '' })
    },
    // Requests stay pending: what matters is which were sent.
    request(method, params) {
      conn.calls.push({ method, params })
      return new Promise(() => {})
    },
    welcome(serverId, serverName) {
      conn.status = 'connected'
      emit('status', { status: 'connected', message: '' })
      emit('welcome', { serverId, serverName, capabilities: [CAPABILITY.worker], protocol: 2 })
    }
  }
  return conn
}

function realLinks(conns, clock) {
  return (projectId, entry, index, token, hooks, noTokenMessage) =>
    new WorkerLink(entry, index, token, {
      homeServerId: 'HOME',
      homeProjectId: projectId,
      homeProject: () => ({ name: 'P', repositories: [] }),
      originOf: async () => null,
      connect: () => {
        const c = eventConn(clock)
        conns.push(c)
        return c
      },
      onChange: hooks.onChange,
      onName: hooks.onName,
      duplicateOf: hooks.duplicateOf
    }, noTokenMessage)
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

test('a corrupt secrets file does not stop the hub: the link waits in needs-auth saying why', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-worker-hub-'))
  t.after(() => removeDir(dir))
  const path = join(dir, 'secrets.json')
  writeFileSync(path, '{')
  const conns = []
  const s = setup({
    secrets: createSecretFile(path),
    newLink: realLinks(conns, fakeTimers()),
    before: ({ projects, projectId }) => projects.apply(projectId, (d) => {
      d.workers = [{ id: 'w1', url: 'ws://a:1/', name: 'a', accepting: true }]
    })
  })
  const status = s.snapshot().workerStatus.w1
  assert.equal(status.state, 'needs-auth')
  assert.match(status.message, /^the secrets file cannot be read: /)
  assert.equal(conns[0].status, 'disconnected', 'never connected')
  s.workers.closeAll()
})

test('home load is read on a 15 s poll: a republish alone changes nothing, a change republishes each project with workers', async () => {
  const s = setup()
  const other = s.projects.create('Other', [])
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const topic = projectTopic(s.projectId)
  const otherTopic = projectTopic(other)
  const rev = s.hub.rev(topic)
  const otherRev = s.hub.rev(otherTopic)
  const reads = s.load.reads
  s.projects.republish(s.projectId)
  s.projects.republish(s.projectId)
  assert.equal(s.load.reads, reads, 'a publish reads the cached load')
  assert.equal(s.hub.rev(topic), rev)
  s.clock.advance(HOME_LOAD_POLL_MS)
  assert.equal(s.load.reads, reads + 1)
  assert.equal(s.hub.rev(topic), rev, 'an unchanged load publishes nothing')
  s.load.now = { ...HOME_LOAD, runningAgents: 5 }
  const attention = s.attention()
  s.clock.advance(HOME_LOAD_POLL_MS)
  assert.equal(s.hub.rev(topic), rev + 1, 'one republish')
  assert.equal(s.snapshot().homeLoad.runningAgents, 5)
  assert.equal(s.hub.rev(otherTopic), otherRev, 'a project without workers is left alone')
  assert.equal(s.attention(), attention + 1)
  // No workers left: the poll stops.
  await s.call('project.detachWorker', { projectId: s.projectId, workerId: s.projects.require(s.projectId).workers[0].id })
  const after = s.load.reads
  s.clock.advance(HOME_LOAD_POLL_MS * 3)
  assert.equal(s.load.reads, after)
})

test('closeAll stops the home load poll', async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  s.workers.closeAll()
  const reads = s.load.reads
  s.clock.advance(HOME_LOAD_POLL_MS * 3)
  assert.equal(s.load.reads, reads)
})

test('one worker under two URLs: the second link goes incompatible and never binds', async () => {
  const clock = fakeTimers()
  const conns = []
  const s = setup({ newLink: realLinks(conns, clock) })
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://a:1', token: 't' })
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://b:1', token: 't' })
  const [w1, w2] = s.projects.require(s.projectId).workers.map((w) => w.id)
  conns[0].welcome('WORKER', 'box')
  await settle()
  assert.ok(conns[0].calls.some((c) => c.method === 'worker.bind'), 'the first binds')
  assert.equal(s.workers.link(s.projectId, w1).serverId, 'WORKER')
  conns[1].welcome('WORKER', 'box')
  await settle()
  assert.ok(!conns[1].calls.some((c) => c.method === 'worker.bind'), 'the duplicate never binds')
  assert.deepEqual(s.snapshot().workerStatus[w2], { state: 'incompatible', message: 'already attached as box', labels: { detected: [], custom: [] }, labelsReadOnly: true })
  // A different server under the second URL is fine.
  conns[1].welcome('OTHER', 'other')
  await settle()
  assert.ok(conns[1].calls.some((c) => c.method === 'worker.bind'))
  s.workers.closeAll()
})

test('detach saves first: when saving fails the link and the token stay', async () => {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const apply = s.projects.apply.bind(s.projects)
  s.projects.apply = () => {
    throw new Error('disk full')
  }
  const out = await s.call('project.detachWorker', { projectId: s.projectId, workerId: result.workerId })
  s.projects.apply = apply
  assert.equal(out.ok, false)
  assert.equal(s.made[0].closed, false)
  assert.equal(s.workers.link(s.projectId, result.workerId), s.made[0])
  assert.equal(s.secrets.get(`worker:${result.workerId}`), 't')
  assert.equal(s.projects.require(s.projectId).workers.length, 1)
})

test('attach rolls back the token when saving fails', async () => {
  const s = setup()
  s.projects.apply = () => {
    throw new Error('disk full')
  }
  const out = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  assert.equal(out.ok, false)
  assert.deepEqual(s.secrets.keys(), [])
  assert.equal(s.made.length, 0)
})

test('onName after detach saves nothing', async () => {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  await s.call('project.detachWorker', { projectId: s.projectId, workerId: result.workerId })
  const saves = s.saved.length
  s.made[0].hooks.onName('late')
  assert.equal(s.saved.length, saves)
})

test('no overlay is kept: the saved project and resetRuntime carry no workerStatus, homeLoad or worker rows', async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const link = s.made[0]
  link.status = { state: 'connected' }
  link.project = workerProject()
  link.repoMap = { [s.homeRepoId]: 'wr' }
  link.hooks.onChange()
  const saved = s.saved.at(-1)
  assert.equal(saved.workerStatus, undefined)
  assert.equal(saved.homeLoad, undefined)
  assert.ok(saved.repositories.every((r) => r.worktrees.every((w) => !w.server)))
  const published = s.snapshot()
  assert.ok(published.workerStatus && published.homeLoad && published.repositories[0].worktrees.some((w) => w.server))
  const reset = resetRuntime(structuredClone(published))
  assert.equal(reset.workerStatus, undefined)
  assert.equal(reset.homeLoad, undefined)
  assert.ok(reset.repositories.every((r) => r.worktrees.every((w) => !w.server)))
  assert.equal(reset.repositories[0].worktrees.length, 1)
})

test('a project without workers has no ownership index', async () => {
  const s = setup()
  s.projects.republish(s.projectId)
  assert.equal(s.workers.index(s.projectId), undefined)
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  assert.ok(s.workers.index(s.projectId))
  await s.call('project.detachWorker', { projectId: s.projectId, workerId: result.workerId })
  assert.equal(s.workers.index(s.projectId), undefined)
})

// ── Task 7: home attention includes worker sessions ──

/** A SessionManager over the setup's projects and hub, as serverSessions.test.mjs builds one (no ptys are started). */
function withSessions(t, s) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-worker-attn-'))
  t.after(() => removeDir(dir))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const store = new ConfigStore(configPath)
  t.after(() => store.close())
  const clock = { t: 1_000 }
  const sessions = new SessionManager({
    projects: s.projects,
    store,
    hub: s.hub,
    agents: builtinAgents(),
    now: () => clock.t,
    schedule: () => ({ cancel() {} })
  })
  t.after(() => sessions.stopAll())
  sessions.setAttentionProjects(() => s.workers.decoratedAll())
  const attention = () => s.hub.subscribe('attention', { send() {} }).snapshot.entries
  return { sessions, clock, attention }
}

/** Connects the setup's first fake link with the worker session `ks` in `status` */
function showWorkerSession(s, status) {
  const link = s.made[0]
  const project = workerProject()
  project.repositories[0].worktrees[1].sessions[0] = { ...project.repositories[0].worktrees[1].sessions[0], title: 'fix it', status }
  link.status = { state: 'connected' }
  link.project = project
  link.repoMap = { [s.homeRepoId]: 'wr' }
  link.hooks.onChange()
}

test('home attention lists a worker session under the home project', async (t) => {
  const s = setup()
  const { sessions, attention, clock } = withSessions(t, s)
  // The hub's refreshAttention is the manager's, as server.ts wires it
  s.onAttention(() => sessions.refreshAttention())
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  assert.deepEqual(attention(), [])
  showWorkerSession(s, 'attention')
  const entries = attention()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].sessionId, 'ks')
  assert.equal(entries[0].worktreeId, 'kw')
  assert.equal(entries[0].projectId, s.projectId, 'named by the home project')
  assert.equal(entries[0].projectName, 'P')
  assert.equal(entries[0].since, clock.t)
  // Back to running: gone. Flagged again later: a new `since` (a push keys on it).
  showWorkerSession(s, 'running')
  assert.deepEqual(attention(), [])
  clock.t = 5_000
  showWorkerSession(s, 'done')
  assert.equal(attention()[0].since, 5_000)
})

test('home attention leaves out a worker server\'s hidden projects', (t) => {
  const s = setup({
    before: ({ projects }) => {
      const hidden = projects.create('Hidden', [{ registered: { id: 'r2', name: 'r2', path: '/nowhere/r2' }, name: undefined }], { workerOf: { serverId: 'S', projectId: 'HP' } })
      projects.apply(hidden, (d) => {
        d.repositories[0].worktrees.push({ id: 'hw', name: 'w', path: '/nowhere/w', branch: 'w', isMain: false, loaded: true, sessions: [{ id: 'hs', title: 'x', status: 'attention' }] })
      })
    }
  })
  const { attention } = withSessions(t, s)
  assert.deepEqual(attention(), [])
  assert.ok(s.workers.decoratedAll().every((p) => !p.workerOf))
})

test('decoratedAll reuses the last decorated project until it or its links change', async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const first = s.workers.decoratedAll()[0]
  assert.equal(s.workers.decoratedAll()[0], first, 'nothing changed: the same object')
  showWorkerSession(s, 'attention')
  const second = s.workers.decoratedAll()[0]
  assert.notEqual(second, first)
  assert.equal(second.repositories[0].worktrees.length, 3)
  s.projects.apply(s.projectId, (d) => {
    d.name = 'Q'
  })
  assert.equal(s.workers.decoratedAll()[0].name, 'Q')
  // A project without workers is passed through as it is.
  const plain = s.projects.create('Plain', [])
  assert.equal(s.workers.decoratedAll().find((p) => p.id === plain), s.projects.require(plain))
})

test("a change to home's synced settings rebinds the project's links once; other changes do not", async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const link = s.made[0]
  await Promise.resolve()
  assert.equal(link.rebinds, 0, 'attaching binds on its own')
  s.projects.apply(s.projectId, (d) => {
    d.settings = { ...d.settings, sessionTypes: [{ id: 'rev', name: 'Review', systemPrompt: '' }] }
  })
  await Promise.resolve()
  assert.equal(link.rebinds, 1)
  s.projects.apply(s.projectId, (d) => {
    d.settings = { ...d.settings, audioAlerts: true }
  })
  s.projects.apply(s.projectId, (d) => {
    d.name = 'Renamed'
  })
  s.workers.changed(s.projectId)
  await Promise.resolve()
  assert.equal(link.rebinds, 1, 'unrelated changes do not rebind')
})

// ── Final review ──

test('a malformed worker project never breaks home: the project publishes undecorated', async (t) => {
  const s = setup()
  const { sessions, attention } = withSessions(t, s)
  s.onAttention(() => sessions.refreshAttention())
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const link = s.made[0]
  const warn = t.mock.method(console, 'warn', () => {})
  const bad = [{}, { repositories: [{ id: 'wr', worktrees: null }] }, { repositories: [{ id: 'wr', worktrees: [{ id: 'kw', isMain: false, sessions: 7 }] }] }]
  for (const project of bad) {
    link.status = { state: 'connected' }
    link.repoMap = { [s.homeRepoId]: 'wr' }
    link.project = project
    link.hooks.onChange()
    s.projects.apply(s.projectId, (d) => {
      d.name = `P${bad.indexOf(project)}`
    })
    assert.equal(s.snapshot().name, `P${bad.indexOf(project)}`)
    sessions.refreshAttention()
    assert.deepEqual(attention(), [])
  }
  assert.ok(warn.mock.callCount() > 0, 'logged')
})

test('project.delete clears its workers\' tokens; shutdown keeps them', async () => {
  const s = setup()
  const a = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 'ta' })
  const b = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:2', token: 'tb' })
  s.workers.closeAll()
  assert.equal(s.secrets.get(workerSecretName(a.result.workerId)), 'ta', 'a shutdown keeps the tokens')
  const out = await s.call('project.delete', { projectId: s.projectId })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(s.secrets.get(workerSecretName(a.result.workerId)), null)
  assert.equal(s.secrets.get(workerSecretName(b.result.workerId)), null)
})

test("a change to home's repositories rebinds the project's links", async () => {
  const s = setup()
  await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const link = s.made[0]
  await Promise.resolve()
  s.projects.apply(s.projectId, (d) => {
    d.repositories.push({ id: 'r2', name: 'two', path: '/nowhere/two', branchData: {}, worktrees: [] })
  })
  await Promise.resolve()
  assert.equal(link.rebinds, 1)
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.push({ id: 'x', name: 'x', path: '/nowhere/x', branch: 'x', isMain: false, loaded: false, sessions: [] })
  })
  await Promise.resolve()
  assert.equal(link.rebinds, 1, 'a worktree change is not a repository change')
})

// ── Worker servers 2a: home runs tool calls from agents on its workers ──

/** A hub with one connected worker (session `ks` on it, bound worker project `wp`) */
async function bridged(t) {
  const s = setup()
  const { result } = await s.call('project.attachWorker', { projectId: s.projectId, url: 'ws://h:1', token: 't' })
  const workerId = result.workerId
  const link = s.made[0]
  link.boundProjectId = 'wp'
  showWorkerSession(s, 'working')
  const results = () => link.conn.calls.filter((c) => c.method === 'worker.toolResult').map((c) => c.params)
  const tool = (callId, tool = 'list_worktrees', args = {}) => link.hooks.onToolCall({ projectId: 'wp', callId, tool, args })
  t?.mock?.method(console, 'warn', () => {})
  return { ...s, workerId, link, results, tool }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

test('a bridged tool call runs with the home project id and answers worker.toolResult', async () => {
  const s = await bridged()
  const runs = []
  s.workers.setToolRunner(async (pid, tool, args, signal) => {
    runs.push({ pid, tool, args, aborted: signal.aborted })
    return tool === 'nothing' ? undefined : { ok: 1 }
  })
  s.tool('c1', 'list_worktrees', { terminalId: 'ks', x: 1 })
  s.tool('c2', 'nothing')
  await flush()
  assert.deepEqual(runs, [
    { pid: s.projectId, tool: 'list_worktrees', args: { terminalId: 'ks', x: 1 }, aborted: false },
    { pid: s.projectId, tool: 'nothing', args: {}, aborted: false }
  ])
  assert.deepEqual(s.results(), [
    { projectId: 'wp', callId: 'c1', result: { ok: 1 } },
    { projectId: 'wp', callId: 'c2', result: null }
  ])
})

test('a bridged tool call names its calling worker, so a shared path prefers that worker\'s row (SP8)', async () => {
  const s = await bridged()
  const froms = []
  s.workers.setToolRunner(async (_pid, _tool, _args, _signal, from) => (froms.push(from), null))
  s.tool('c1', 'set_worktree_note', { worktree: '/Users/me/app', note: 'n' })
  await flush()
  assert.deepEqual(froms, [{ server: s.workerId }])
})

test('a bridged call that throws answers its code (INTERNAL without one), its message cut to 4 KiB, no stack', async () => {
  const s = await bridged()
  s.workers.setToolRunner(async (_pid, tool) => {
    if (tool === 'coded') throw Object.assign(new Error('nope'), { code: 'BAD_REQUEST' })
    if (tool === 'long') throw new Error('x'.repeat(10_000))
    if (tool === 'numeric') throw Object.assign(new Error('n'), { code: 7 })
    throw 'a string'
  })
  for (const tool of ['coded', 'long', 'numeric', 'plain']) s.tool(tool, tool)
  await flush()
  const [coded, long, numeric, plain] = s.results()
  assert.deepEqual(coded, { projectId: 'wp', callId: 'coded', error: { code: 'BAD_REQUEST', message: 'nope' } })
  assert.equal(long.error.code, 'INTERNAL')
  assert.equal(long.error.message.length, 4096)
  assert.deepEqual(numeric.error, { code: 'INTERNAL', message: 'n' })
  assert.deepEqual(plain.error, { code: 'INTERNAL', message: 'a string' })
  for (const r of s.results()) assert.equal('result' in r, false)
})

test('a refused bridged call answers the guard\'s error without running', async () => {
  const s = await bridged()
  let runs = 0
  s.workers.setToolRunner(async () => (runs++, null))
  s.tool('f', 'list_worktrees', { terminalId: 'someone-else' })
  s.tool('m', 'sim_tap', {})
  await flush()
  assert.equal(runs, 0)
  assert.deepEqual(s.results(), [
    { projectId: 'wp', callId: 'f', error: { code: 'FORBIDDEN', message: 'terminalId is not a session on this worker server (or home has not seen it yet)' } },
    { projectId: 'wp', callId: 'm', error: { code: 'BAD_REQUEST', message: 'sim_tap is not available on worker servers yet' } }
  ])
})

test('without a tool runner (no MCP on home) a bridged call answers NOT_FOUND', async () => {
  const s = await bridged()
  s.tool('c')
  await flush()
  assert.deepEqual(s.results(), [{ projectId: 'wp', callId: 'c', error: { code: 'NOT_FOUND', message: 'the home server has no MCP' } }])
})

test('a result that cannot be sent answers INTERNAL: a cycle, or one over the frame bound', async () => {
  const s = await bridged()
  const cycle = { a: 1 }
  cycle.self = cycle
  s.workers.setToolRunner(async (_pid, tool) => (tool === 'cycle' ? cycle : tool === 'big' ? { text: 'x'.repeat(MAX_BRIDGED_RESULT_BYTES) } : 10n))
  s.tool('c', 'cycle')
  s.tool('b', 'big')
  s.tool('n', 'bigint')
  await flush()
  assert.deepEqual(s.results(), [
    { projectId: 'wp', callId: 'c', error: { code: 'INTERNAL', message: 'the tool result could not be sent' } },
    { projectId: 'wp', callId: 'b', error: { code: 'INTERNAL', message: 'the tool result is too large to send' } },
    { projectId: 'wp', callId: 'n', error: { code: 'INTERNAL', message: 'the tool result could not be sent' } }
  ])
  assert.ok(MAX_BRIDGED_RESULT_BYTES < 16 * 1024 * 1024, 'under the server\'s 16 MiB frame bound')
})

test(`more than ${16} bridged calls in flight on one link answer CAPACITY`, async () => {
  const s = await bridged()
  assert.equal(MAX_BRIDGED_CALLS, 16)
  const waits = []
  s.workers.setToolRunner(() => new Promise((resolve) => waits.push(resolve)))
  for (let i = 0; i < MAX_BRIDGED_CALLS + 1; i++) s.tool(`c${i}`)
  await flush()
  assert.equal(waits.length, MAX_BRIDGED_CALLS)
  assert.deepEqual(s.results(), [{ projectId: 'wp', callId: `c${MAX_BRIDGED_CALLS}`, error: { code: 'CAPACITY', message: `home runs at most ${MAX_BRIDGED_CALLS} tool calls at once for a worker server` } }])
  waits[0]('done')
  await flush()
  s.tool('again')
  await flush()
  assert.equal(waits.length, MAX_BRIDGED_CALLS + 1, 'a finished call frees its slot')
})

test('detaching the worker aborts its in-flight bridged calls and answers nothing', async () => {
  const s = await bridged()
  const signals = []
  s.workers.setToolRunner((_pid, _tool, _args, signal) => new Promise((resolve) => {
    signals.push(signal)
    signal.addEventListener('abort', () => resolve('late'))
  }))
  s.tool('a')
  s.tool('b')
  await flush()
  assert.equal(signals.length, 2)
  await s.call('project.detachWorker', { projectId: s.projectId, workerId: s.workerId })
  assert.ok(signals.every((x) => x.aborted))
  await flush()
  assert.deepEqual(s.results(), [])
})

test('the worker going offline aborts its in-flight bridged calls', async () => {
  const s = await bridged()
  const signals = []
  s.workers.setToolRunner((_pid, _tool, _args, signal) => new Promise((_resolve, reject) => {
    signals.push(signal)
    signal.addEventListener('abort', () => reject(new Error('aborted')))
  }))
  s.tool('a')
  await flush()
  s.link.status = { state: 'offline', message: 'gone' }
  s.link.hooks.onChange()
  assert.equal(signals[0].aborted, true)
  await flush()
  assert.deepEqual(s.results(), [])
})

test('a link going offline on a live connection (a failed re-bind) answers its in-flight calls NOT_CONNECTED at once, and only once', async () => {
  const s = await bridged()
  s.link.conn.status = 'connected'
  const finish = []
  const signals = []
  s.workers.setToolRunner((_pid, _tool, _args, signal) => new Promise((resolve) => {
    signals.push(signal)
    finish.push(resolve)
  }))
  s.tool('a')
  s.tool('b')
  await flush()
  s.link.status = { state: 'offline', message: 'worker.bind failed' }
  s.link.hooks.onChange()
  assert.ok(signals.every((x) => x.aborted))
  const lost = { code: 'NOT_CONNECTED', message: 'the home server lost this worker; try again' }
  assert.deepEqual(s.results(), [
    { projectId: 'wp', callId: 'a', error: lost },
    { projectId: 'wp', callId: 'b', error: lost }
  ])
  for (const f of finish) f({ late: true })
  await flush()
  assert.equal(s.results().length, 2, 'the late results are not sent')
})

test('a new bridged call while the link is offline on a live connection answers NOT_CONNECTED without running', async () => {
  const s = await bridged()
  s.link.conn.status = 'connected'
  let runs = 0
  s.workers.setToolRunner(async () => (runs++, { ok: 1 }))
  s.link.status = { state: 'offline', message: 'worker.bind failed' }
  s.link.hooks.onChange()
  s.tool('late', 'list_worktrees')
  await flush()
  assert.equal(runs, 0)
  assert.deepEqual(s.results(), [{ projectId: 'wp', callId: 'late', error: { code: 'NOT_CONNECTED', message: 'the home server lost this worker; try again' } }])
  s.link.status = { state: 'connected' }
  s.link.hooks.onChange()
  s.tool('back', 'list_worktrees')
  await flush()
  assert.equal(runs, 1, 'connected again: calls run')
})

test('calls aborted by an offline link but still running keep their capacity until they end', async () => {
  const s = await bridged()
  const waits = []
  s.workers.setToolRunner(() => new Promise((resolve) => waits.push(resolve)))
  for (let i = 0; i < MAX_BRIDGED_CALLS; i++) s.tool(`c${i}`)
  await flush()
  s.link.status = { state: 'offline', message: 'gone' }
  s.link.hooks.onChange()
  s.link.status = { state: 'connected' }
  s.link.hooks.onChange()
  s.tool('more')
  await flush()
  assert.equal(waits.length, MAX_BRIDGED_CALLS, 'the aborted calls still run, so the new one is not started')
  assert.deepEqual(s.results(), [{ projectId: 'wp', callId: 'more', error: { code: 'CAPACITY', message: `home runs at most ${MAX_BRIDGED_CALLS} tool calls at once for a worker server` } }])
  waits[0](null)
  await flush()
  s.tool('again')
  await flush()
  assert.equal(waits.length, MAX_BRIDGED_CALLS + 1, 'an aborted call that ends frees its slot')
})

test("a worker session with the id of one of home's sessions is not the worker's: FORBIDDEN, and not in the index", async () => {
  const s = await bridged()
  let runs = 0
  s.workers.setToolRunner(async () => (runs++, null))
  s.projects.apply(s.projectId, (d) => {
    d.globalSessions = [...d.globalSessions, { id: 'ks', title: 'home', llm: { provider: 'claude' }, status: 'idle', queue: [] }]
  })
  assert.equal(s.workers.index(s.projectId).sessions.has('ks'), false)
  s.tool('x', 'get_current_session', { terminalId: 'ks' })
  await flush()
  assert.equal(runs, 0)
  assert.equal(s.results()[0].error.code, 'FORBIDDEN')
})

test("a worker agent's send_prompt and read_terminal on one of home's sessions run on home (terminalId is their target)", async () => {
  const s = await bridged()
  const runs = []
  s.workers.setToolRunner(async (pid, tool, args) => (runs.push({ pid, tool, args }), { ok: tool }))
  s.projects.apply(s.projectId, (d) => {
    d.globalSessions = [...d.globalSessions, { id: 'home-s', title: 'home', llm: { provider: 'claude' }, status: 'idle', queue: [] }]
  })
  s.tool('p', 'send_prompt', { terminalId: 'home-s', text: 'hi' })
  s.tool('r', 'read_terminal', { terminalId: 'home-s' })
  s.tool('i', 'get_current_session', { terminalId: 'home-s' })
  await flush()
  assert.deepEqual(runs, [
    { pid: s.projectId, tool: 'send_prompt', args: { terminalId: 'home-s', text: 'hi' } },
    { pid: s.projectId, tool: 'read_terminal', args: { terminalId: 'home-s' } }
  ])
  const by = Object.fromEntries(s.results().map((r) => [r.callId, r.result ?? r.error.code]))
  assert.deepEqual(by, { p: { ok: 'send_prompt' }, r: { ok: 'read_terminal' }, i: 'FORBIDDEN' }, 'an identity tool still refuses a home session')
})

test('the tool list sent to workers leaves out machine-local tools', async () => {
  const s = await bridged()
  const names = ['list_tasks', 'sim_tap', 'start_stack', 'get_stack', 'stop_stack', 'read_stack_log', 'send_keys']
  s.workers.setToolList(() => ({ tools: names.map((name) => ({ name, description: '', inputSchema: {} })), instructions: 'I' }))
  assert.deepEqual(s.link.hooks.homeTools().tools.map((t) => t.name), ['list_tasks', 'send_keys'])
})

test('a refused worker.toolResult is one console.warn line without the result', async (t) => {
  const s = await bridged()
  const warn = t.mock.method(console, 'warn', () => {})
  s.link.conn.answer = () => Promise.reject(Object.assign(new Error('no such call on this connection'), { code: 'BAD_REQUEST' }))
  s.workers.setToolRunner(async () => ({ secret: 'hunter2' }))
  s.tool('c', 'list_worktrees', { token: 'sekrit' })
  await flush()
  assert.equal(warn.mock.callCount(), 1)
  const line = warn.mock.calls[0].arguments.join(' ')
  assert.doesNotMatch(line, /hunter2|sekrit/)
  assert.doesNotMatch(line, /\n/)
})

test("binds get home's tool list; a change to it rebinds the project's links once", async () => {
  const s = await bridged()
  await Promise.resolve()
  const before = s.link.rebinds
  const list = (pid) => {
    const on = s.projects.require(pid).settings.plugins?.x?.enabled === true
    return { tools: [{ name: 'a', description: '', inputSchema: {} }, ...(on ? [{ name: 'x_tool', description: '', inputSchema: {} }] : [])], instructions: 'I' }
  }
  s.workers.setToolList(list)
  assert.deepEqual(s.link.hooks.homeTools(), list(s.projectId))
  s.projects.apply(s.projectId, (d) => {
    d.name = 'N'
  })
  await Promise.resolve()
  assert.equal(s.link.rebinds, before, 'setting the list rebinds nothing; neither does a change that keeps it')
  s.projects.apply(s.projectId, (d) => {
    d.settings = { ...d.settings, plugins: { x: { enabled: true } } }
  })
  await Promise.resolve()
  assert.equal(s.link.rebinds, before + 1, 'a plugin turned on in the project')
  s.projects.apply(s.projectId, (d) => {
    d.name = 'M'
  })
  await Promise.resolve()
  assert.equal(s.link.rebinds, before + 1)
})

test("a change to a home tool's description or input schema rebinds the project's links once", async () => {
  const s = await bridged()
  await Promise.resolve()
  let tool = { name: 'a', description: 'd1', inputSchema: { type: 'object' } }
  s.workers.setToolList(() => ({ tools: [tool], instructions: 'I' }))
  const touch = async () => {
    s.projects.apply(s.projectId, (d) => {
      d.name = `${d.name}x`
    })
    await Promise.resolve()
  }
  await touch()
  const before = s.link.rebinds
  tool = { ...tool, description: 'd2' }
  await touch()
  assert.equal(s.link.rebinds, before + 1, 'a description change')
  tool = { ...tool, inputSchema: { type: 'object', properties: { x: { type: 'string' } } } }
  await touch()
  assert.equal(s.link.rebinds, before + 2, 'a schema change')
  await touch()
  assert.equal(s.link.rebinds, before + 2, 'no change')
})

test('homeTools is undefined without a tool list (MCP off)', async () => {
  const s = await bridged()
  assert.equal(s.link.hooks.homeTools(), undefined)
})

test('homeLabels: published with workers; a change republishes', async () => {
  let labels = { detected: ['macos'], custom: [] }
  const s = setup({ homeLabels: () => labels })
  s.workers.attach(s.projectId, 'ws://k1.example:7000', 'tok')
  assert.deepEqual(s.snapshot().homeLabels, { detected: ['macos'], custom: [] })
  labels = { detected: ['macos'], custom: ['gpu'] }
  s.workers.homeLabelsChanged()
  assert.deepEqual(s.snapshot().homeLabels, { detected: ['macos'], custom: ['gpu'] })
})

test('homeLabels are never saved', () => {
  const s = setup()
  s.workers.attach(s.projectId, 'ws://k1.example:7000', 'tok')
  assert.ok(s.saved.length > 0)
  assert.equal(s.saved.at(-1).homeLabels, undefined)
  assert.equal(resetRuntime({ ...s.snapshot(), homeLabels: { detected: ['macos'], custom: [] } }).homeLabels, undefined)
})

test('project.setWorkerTags forwards server.setTags to the worker and answers its labels', async () => {
  const s = setup()
  const workerId = s.workers.attach(s.projectId, 'ws://k1.example:7000', 'tok')
  const link = s.made[0]
  link.status = { state: 'connected', labels: { detected: ['linux'], custom: [] } }
  link.conn.answer = async (method, params) => (method === 'server.setTags' ? { detected: ['linux'], custom: params.tags } : null)
  const set = await s.call('project.setWorkerTags', { projectId: s.projectId, workerId, tags: ['gpu'] })
  assert.deepEqual(set, { ok: true, result: { detected: ['linux'], custom: ['gpu'] } })
  assert.deepEqual(link.conn.calls.at(-1), { method: 'server.setTags', params: { tags: ['gpu'] } })
  link.conn.answer = async () => ({ detected: ['linux'], custom: [] })
  const detect = await s.call('project.detectWorkerLabels', { projectId: s.projectId, workerId })
  assert.deepEqual(detect, { ok: true, result: { detected: ['linux'], custom: [] } })
  assert.equal(link.conn.calls.at(-1).method, 'server.detectLabels')
})

test('project.setWorkerTags: offline is NOT_CONNECTED, read-only is BAD_REQUEST, an unknown worker NOT_FOUND', async () => {
  const s = setup()
  const workerId = s.workers.attach(s.projectId, 'ws://k1.example:7000', 'tok')
  const link = s.made[0]
  link.status = { state: 'offline' }
  assert.equal((await s.call('project.setWorkerTags', { projectId: s.projectId, workerId, tags: [] })).error?.code, 'NOT_CONNECTED')
  link.status = { state: 'connected', labels: { detected: ['windows'], custom: [] }, labelsReadOnly: true }
  const ro = (await s.call('project.setWorkerTags', { projectId: s.projectId, workerId, tags: [] })).error
  assert.equal(ro?.code, 'BAD_REQUEST')
  assert.match(ro.message, /Update/)
  assert.equal((await s.call('project.setWorkerTags', { projectId: s.projectId, workerId: 'nope', tags: [] })).error?.code, 'NOT_FOUND')
  assert.equal(link.conn.calls.filter((c) => c.method === 'server.setTags').length, 0, 'nothing reached the worker')
})

test("project.detectWorkerLabels: the worker's own error code reaches the caller", async () => {
  const s = setup()
  const workerId = s.workers.attach(s.projectId, 'ws://k1.example:7000', 'tok')
  const link = s.made[0]
  link.status = { state: 'connected', labels: { detected: ['linux'], custom: [] } }
  link.conn.answer = async () => {
    throw new ClientError('TIMEOUT', 'request timed out')
  }
  assert.equal((await s.call('project.detectWorkerLabels', { projectId: s.projectId, workerId })).error?.code, 'TIMEOUT')
})
