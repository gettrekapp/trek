// scripts/serverClientViews.test.mjs — F1: a connection whose hello declares no `rowsById` (a desktop or phone older than
// the same-path follow-up, which keys rows by path) never sees a worker row at one of home's paths; one that declares it
// sees every row. Through the real TopicHub and ProjectState, with the overlay as the decorator.
import test from 'node:test'
import assert from 'node:assert/strict'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { composeProject, legacyHiddenRows } from '../server/src/workers/overlay.ts'
import { LEGACY_PATH_VIEW, helloCapabilities, connectionView, registerClientViews } from '../server/src/clientViews.ts'
import { CLIENT_CAPABILITY } from '../src/shared/protocolV2.ts'
import { applyStatePatch } from '../src/shared/sync/topicState.ts'

const s = (id, status = 'idle') => ({ id, title: id, llm: { provider: 'claude' }, status, queue: [] })
const w = (id, path, branch, extra = {}) => ({ id, name: branch, path, branch, isMain: false, loaded: false, sessions: [], ...extra })
const home = () => ({
  id: 'hp', name: 'Home', settings: {}, globalSessions: [],
  repositories: [{ id: 'hr', name: 'app', path: '/Users/me/app', branchData: {}, worktrees: [w('hmain', '/Users/me/app', 'main', { isMain: true }), w('hfeat', '/Users/me/app-feat', 'feat')] }],
  workers: [{ id: 'k1', url: 'ws://x', name: 'Mac mini', accepting: true }]
})
const worker = (extra = []) => ({
  id: 'wp', name: 'Home · worker', settings: {}, globalSessions: [], workerOf: { serverId: 's', projectId: 'hp' },
  repositories: [{ id: 'wr', name: 'app', path: '/Users/me/app', branchData: {}, worktrees: [
    w('kmain', '/Users/me/app', 'main', { isMain: true }),
    w('kfeat', '/Users/me/app-feat', 'feat-b', { sessions: [s('ks', 'attention')] }),
    w('kown', '/Users/me/app-own', 'own'),
    ...extra
  ] }]
})

function setup() {
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [home()])
  let workerProject = worker()
  const decorate = (p) => composeProject(p, [{ workerId: 'k1', name: 'Mac mini', index: 1, project: workerProject, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined)
  projects.setDecorator(decorate)
  const decoratedAll = () => [...projects.all()].map(decorate)
  registerClientViews(hub, () => new Map(decoratedAll().map((p) => [p.id, legacyHiddenRows(p)])))
  const attention = () => {
    const entries = []
    for (const p of decoratedAll()) for (const r of p.repositories) for (const row of r.worktrees) for (const x of row.sessions) {
      if (x.status === 'attention') entries.push({ projectId: p.id, worktreeId: row.id, sessionId: x.id, title: x.id, status: x.status, since: 1, projectName: p.name })
    }
    hub.publish('attention', { entries })
  }
  attention()
  const conn = (capabilities) => {
    const sent = []
    return { sent, send: (topic, rev, ops) => sent.push({ topic, rev, ops }), view: connectionView(helloCapabilities(capabilities)) }
  }
  const setWorker = (p) => {
    workerProject = p
    projects.republish('hp')
    attention()
  }
  return { hub, conn, setWorker, projects, attention }
}

const rows = (snap) => snap.repositories[0].worktrees.map((r) => `${r.id}@${r.server?.name ?? 'home'}`)

test('helloCapabilities and connectionView: rowsById in the hello gets the full view; none (or junk) gets the legacy path view', () => {
  assert.equal(CLIENT_CAPABILITY.rowsById, 'rowsById')
  assert.deepEqual(helloCapabilities(['rowsById', 'x']), ['rowsById', 'x'])
  assert.deepEqual(helloCapabilities(undefined), [])
  assert.equal(helloCapabilities('rowsById'), null, 'not an array: invalid')
  assert.equal(helloCapabilities([1]), null)
  assert.equal(helloCapabilities(Array(65).fill('a')), null, 'too many')
  assert.equal(helloCapabilities(['a'.repeat(65)]), null, 'too long')
  assert.equal(connectionView(['rowsById']), undefined)
  assert.equal(connectionView([]), LEGACY_PATH_VIEW)
})

test("an old-style connection never sees a worker row at one of home's paths, in its snapshot or its patches; a new one sees them all", () => {
  const { hub, conn, setWorker, projects, attention } = setup()
  const old = conn(undefined)
  const now = conn(['rowsById'])
  let oldState = hub.subscribe('project:hp', old)
  let newState = hub.subscribe('project:hp', now)
  assert.deepEqual(rows(oldState.snapshot), ['hmain@home', 'hfeat@home', 'kown@Mac mini'])
  assert.deepEqual(rows(newState.snapshot), ['hmain@home', 'hfeat@home', 'kmain@Mac mini', 'kfeat@Mac mini', 'kown@Mac mini'])
  assert.equal(oldState.rev, newState.rev)

  // A patch: the worker adds a row at another of home's paths, and one of its own
  setWorker(worker([w('kdup', '/Users/me/app-feat', 'dup'), w('knew', '/Users/me/app-new', 'new')]))
  // Then home's feat goes: the worker's kfeat (and kdup, behind it on the same path) may show
  projects.apply('hp', (d) => {
    d.repositories[0].worktrees = d.repositories[0].worktrees.filter((r) => r.id !== 'hfeat')
  })
  attention()
  for (const p of old.sent) {
    const o = applyStatePatch(oldState, p)
    assert.equal(o.kind, 'applied')
    oldState = o.state
  }
  for (const p of now.sent) {
    const o = applyStatePatch(newState, p)
    assert.equal(o.kind, 'applied')
    newState = o.state
  }
  assert.deepEqual(rows(oldState.snapshot), ['hmain@home', 'kfeat@Mac mini', 'kown@Mac mini', 'knew@Mac mini'])
  assert.deepEqual(rows(newState.snapshot), ['hmain@home', 'kmain@Mac mini', 'kfeat@Mac mini', 'kown@Mac mini', 'kdup@Mac mini', 'knew@Mac mini'])
  assert.equal(new Set(oldState.snapshot.repositories[0].worktrees.map((r) => r.path)).size, oldState.snapshot.repositories[0].worktrees.length, 'one row per path for the old client')
  assert.equal(oldState.rev, newState.rev)
})

test("an old-style connection's attention topic leaves out the hidden rows' sessions; a new one's has them", () => {
  const { hub, conn, setWorker } = setup()
  const oldConn = conn(undefined)
  let old = hub.subscribe('attention', oldConn)
  const now = hub.subscribe('attention', conn(['rowsById']))
  assert.deepEqual(old.snapshot.entries.map((e) => e.sessionId), [])
  assert.deepEqual(now.snapshot.entries.map((e) => e.sessionId), ['ks'])
  // A session on a row the old client sees comes through its patches
  setWorker(worker([w('knew', '/Users/me/app-new', 'new', { sessions: [s('kn', 'attention')] })]))
  for (const p of oldConn.sent.filter((x) => x.topic === 'attention')) old = applyStatePatch(old, p).state
  assert.deepEqual(old.snapshot.entries.map((e) => e.sessionId), ['kn'])
})

// ── End to end: two real servers on loopback sharing one clone (the worker's main checkout is at home's clone path) ──

import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realPath } from '../src/host/pathContainment.ts'
import { removeDirWhenFree } from './testPlatform.mjs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken } from '../server/src/tokens.ts'

const WAIT_MS = 15_000

async function realServer(t, dir, name, repoPath) {
  const configPath = join(dir, `${name}-config.json`)
  saveConfig(configPath, { serverId: `${name}-id`, name, repos: [{ id: 'app', name: 'app', path: repoPath }] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((c) => { token = addToken(c, 'test') })
  const files = new ProjectStore(join(dir, `${name}-projects`))
  const trek = startServer(store, '1.0.0', { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll()), store: files }, { sweepStaleMoves: false })
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.close()
    await trek.shutdown('test over')
    trek.httpServer.closeAllConnections()
    trek.sessions.terminals.forceKillAll()
    store.close()
    files.close()
  })
  await new Promise((done, reject) => {
    trek.httpServer.once('error', reject)
    trek.httpServer.listen(0, '127.0.0.1', done)
  })
  const url = `ws://127.0.0.1:${trek.httpServer.address().port}`
  /** A raw connection; `capabilities` goes in its hello as is (undefined: none, as an older client) */
  const connect = async (capabilities) => {
    const ws = new WebSocket(url)
    sockets.push(ws)
    const frames = []
    const waiters = new Set()
    ws.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)))
      for (const wake of [...waiters]) wake()
    })
    const closed = new Promise((done) => ws.addEventListener('close', (e) => done({ code: e.code, reason: e.reason })))
    const frame = (pred, what) =>
      new Promise((done, reject) => {
        const look = () => {
          const found = frames.find(pred)
          if (!found) return
          clearTimeout(timer)
          waiters.delete(look)
          done(found)
        }
        const timer = setTimeout(() => {
          waiters.delete(look)
          reject(new Error(`no ${what} within ${WAIT_MS} ms`))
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
      const res = await frame((f) => f.type === 'res' && f.id === id, `answer to ${method}`)
      if (!res.ok) throw Object.assign(new Error(res.error.message), { code: res.error.code })
      return res.result
    }
    ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token, ...(capabilities !== undefined ? { capabilities } : {}) }))
    const welcome = await Promise.race([frame((f) => f.type === 'welcome', 'welcome'), closed])
    /** The topic's state: its subscribe snapshot with every patch since applied */
    const follow = async (topic) => {
      let state = await request('sub.subscribe', { topic })
      const seen = new Set()
      return () => {
        for (const f of frames) {
          if (f.type !== 'event' || f.event !== 'state.patch' || f.payload.topic !== topic || seen.has(f)) continue
          seen.add(f)
          const o = applyStatePatch(state, f.payload)
          if (o.kind === 'applied') state = o.state
        }
        return state.snapshot
      }
    }
    return { welcome, request, follow, closed }
  }
  return { url, connect, trek }
}

const until = async (fn, ms = WAIT_MS) => {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v || Date.now() > deadline) return v
    await new Promise((r) => setTimeout(r, 100))
  }
}

test('end to end: home with a worker on its own clone; an old-style connection sees one main checkout row, a rowsById one both', async (t) => {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'trek-client-views-')))
  t.after(() => removeDirWhenFree(dir))
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=c', '-c', 'user.email=c@c', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8', env: gitEnv })
  const origin = join(dir, 'origin.git')
  const repo = join(dir, 'app')
  git('init', '-q', '--bare', origin)
  mkdirSync(repo)
  git('init', '-q', '-b', 'main', repo)
  writeFileSync(join(repo, 'README'), 'one\n')
  git('-C', repo, 'add', '.')
  git('-C', repo, 'commit', '-q', '-m', 'init')
  git('-C', repo, 'remote', 'add', 'origin', origin)
  const H = await realServer(t, dir, 'home', repo)
  const W = await realServer(t, dir, 'worker', repo)

  const bad = await H.connect('rowsById')
  assert.deepEqual(bad.welcome, { code: 1002, reason: 'invalid hello' }, 'capabilities must be an array of strings')

  const admin = await H.connect(['rowsById'])
  const { projectId } = await admin.request('project.create', { name: 'Same', repositories: [{ path: repo }] })
  const w = await W.connect(['rowsById'])
  const minted = await w.request('server.mintWorkerToken', { homeServerId: 'home-id', homeName: 'Home' })
  const { workerId } = await admin.request('project.attachWorker', { projectId, url: W.url, token: minted.token })

  const oldConn = await H.connect(undefined)
  const newConn = await H.connect(['rowsById', 'somethingElse'])
  const oldTopic = await oldConn.follow(`project:${projectId}`)
  const newTopic = await newConn.follow(`project:${projectId}`)
  const shape = (p) => p.repositories[0].worktrees.map((r) => `${r.isMain ? 'main' : r.branch}@${r.server?.id ?? 'home'}:${r.path}`)
  const both = [`main@home:${repo}`, `main@${workerId}:${repo}`]
  assert.deepEqual(await until(() => JSON.stringify(shape(newTopic())) === JSON.stringify(both) && shape(newTopic())), both, "the new connection gets the worker's main checkout at home's path")
  assert.equal(newTopic().workerStatus[workerId].state, 'connected')
  assert.deepEqual(shape(oldTopic()), [`main@home:${repo}`], 'the old connection never gets it')
  assert.equal(oldTopic().workerStatus[workerId].state, 'connected', 'the rest of the project is the same')
  await admin.request('project.detachWorker', { projectId, workerId })
})
