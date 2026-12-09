// scripts/workerForward.test.mjs — home's forwarder: which calls go to a worker, their params,
// WorkerHub.route against fake links (forward, errors, refusals, Auto placement, one branch one place).
import test from 'node:test'
import assert from 'node:assert/strict'
import { projectTopic } from '../src/shared/model/topics.ts'
import { ClientError } from '../src/shared/client/index.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { responseRev } from '../server/src/v2.ts'
import { CREATE_TIMEOUT_MS, EXEC_GRACE_MS, EXEC_MAX_MS, FORWARDED, GIT_SYNC_TIMEOUT_MS, INTERNAL_ONLY, REV_WAIT_MS, SERVER_ROUTED, STACK_STOP_TIMEOUT_MS, WORKER_NEEDS, classify, classifyServer, createWithoutHub, forwardTimeoutMs, homeCreateAnswer, rewriteParams } from '../server/src/workers/forward.ts'
import { TEARDOWN_REQUEST_TIMEOUT_MS } from '../src/shared/teardown.ts'
import { WorkerHub } from '../server/src/workers/hub.ts'
import { fakeServer, fakeTimers } from './clientFakes.mjs'
import { ServerConnection } from '../src/shared/client/connection.ts'

// ── Pure parts ──

const idx = { worktrees: new Map([['kw', { workerId: 'k1', repoId: 'wr', homeRepoId: 'hr' }]]), sessions: new Map([['ks', 'k1']]) }
const byIndex = (i) => (i === 1 ? 'k1' : undefined)

test('a home id or a method naming nothing of a worker stays home', () => {
  assert.equal(classify('worktree.load', { projectId: 'hp', worktreeId: 'hw' }, idx, byIndex), undefined)
  assert.equal(classify('project.rename', { projectId: 'hp', name: 'x' }, idx, byIndex), undefined)
  assert.equal(classify('worktree.load', { projectId: 'hp', worktreeId: 'kw' }, undefined, byIndex), undefined, 'no index: no workers')
  assert.equal(classify('pty.write', { ptyId: 'p1', data: 'x' }, idx, byIndex), undefined, "home's own pty")
  assert.equal(classify('worktree.load', null, idx, byIndex), undefined)
})

test('forwarded methods by worktree, session or pty', () => {
  assert.deepEqual(classify('worktree.diff', { projectId: 'hp', worktreeId: 'kw' }, idx, byIndex), { kind: 'forward', workerId: 'k1' })
  assert.deepEqual(classify('session.sendPrompt', { projectId: 'hp', sessionId: 'ks', text: 'x' }, idx, byIndex), { kind: 'forward', workerId: 'k1' })
  assert.deepEqual(classify('session.start', { projectId: 'hp', worktreeId: 'kw' }, idx, byIndex), { kind: 'forward', workerId: 'k1' })
  assert.deepEqual(classify('pty.write', { ptyId: 'w1:p9', data: 'x' }, idx, byIndex), { kind: 'pty', workerId: 'k1', ptyId: 'p9' })
  assert.deepEqual(classify('review.add', { projectId: 'hp', worktreeId: 'kw' }, idx, byIndex), { kind: 'forward', workerId: 'k1' })
  assert.ok(FORWARDED.has('worktree.teardownPlan'))
  assert.ok(!FORWARDED.has('worktree.create'), 'worktree.create has its own path')
})

test('anything else naming a worker worktree is refused with reason worker (2c-2b: stacks are forwarded now)', () => {
  assert.deepEqual(classify('env.list', { projectId: 'hp', worktreeId: 'kw' }, idx, byIndex), { kind: 'refuse' })
  assert.deepEqual(classify('move.prepare', { projectId: 'hp', worktreeId: 'kw' }, idx, byIndex), { kind: 'refuse' })
  assert.deepEqual(classify('prWatch.watch', { projectId: 'hp', sessionId: 'ks' }, idx, byIndex), { kind: 'refuse' })
})

test('an unknown worker pty index is NOT_FOUND', () => {
  assert.deepEqual(classify('pty.attach', { ptyId: 'w9:p' }, idx, byIndex), { kind: 'missing' })
})

test('rewriteParams swaps the project id and a repo id', () => {
  assert.deepEqual(rewriteParams({ projectId: 'hp', worktreeId: 'kw', repoId: 'hr' }, 'wp', { hr: 'wr' }), { projectId: 'wp', worktreeId: 'kw', repoId: 'wr' })
  assert.deepEqual(rewriteParams({ projectId: 'hp', repoId: 'other' }, 'wp', { hr: 'wr' }), { projectId: 'wp', repoId: 'other' })
  assert.deepEqual(rewriteParams({ projectId: 'hp', repoId: 'toString' }, 'wp', {}), { projectId: 'wp', repoId: 'toString' }, 'own keys only')
})

test("homeCreateAnswer adds server 'home' only when the call named a server and home answered", () => {
  const ok = { ok: true, result: { worktreeId: 'w' } }
  assert.deepEqual(homeCreateAnswer('worktree.create', { server: 'home' }, false, ok), { ok: true, result: { worktreeId: 'w', server: 'home' } })
  assert.deepEqual(homeCreateAnswer('worktree.create', { server: 'auto' }, false, ok), { ok: true, result: { worktreeId: 'w', server: 'home' } })
  assert.equal(homeCreateAnswer('worktree.create', {}, false, ok), ok, 'older clients: unchanged')
  assert.equal(homeCreateAnswer('worktree.create', { server: 'home' }, true, ok), ok, 'a routed answer is the worker path')
  assert.equal(homeCreateAnswer('worktree.load', { server: 'home' }, false, ok), ok)
  const err = { ok: false, error: { code: 'BAD_REQUEST', message: 'm' } }
  assert.equal(homeCreateAnswer('worktree.create', { server: 'home' }, false, err), err)
})

// ── WorkerHub.route against fake links ──

const sink = { send() {}, bufferedAmount: () => 0 }

function memorySecrets() {
  const map = new Map()
  return { get: (n) => map.get(n) ?? null, set: (n, v) => (v === null ? map.delete(n) : map.set(n, v)), setIfAbsent: () => true, keys: () => [...map.keys()] }
}

function workerProject(extra = []) {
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
          { id: 'kmain', name: 'repo', path: '/w/repo', branch: 'main', isMain: true, loaded: false, sessions: [] },
          { id: 'kw', name: 'feat', path: '/w/feat', branch: 'feat', isMain: false, loaded: true, sessions: [{ id: 'ks', name: 'claude', ptyId: 'p9' }] },
          ...extra
        ]
      }
    ]
  }
}

/**
 * A home project with one repository holding a home worktree `hw` on branch `hb` (session `hs`), and
 * one attached worker whose fake link is connected and bound to `wp`, its repo `wr` mapped.
 */
function setup({
  homeLoad = { runningAgents: 3, loadavg1: 0, cpus: 4 },
  workerLoad = { runningAgents: 0, loadavg1: 0, cpus: 4 },
  readHomeLoad = () => homeLoad,
  homeLabels = { detected: ['linux'], custom: [] },
  homeReady = true,
  workerLabels = { detected: ['macos', 'xcode:27.2'], custom: [] },
  prRef = (projectId, fromPr) => ({ number: fromPr, ref: `refs/pull/${fromPr}/head` })
} = {}) {
  const hub = new TopicHub()
  let n = 0
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {}, newId: () => `id${++n}` })
  const projectId = projects.create('P', [{ registered: { id: 'reg', name: 'repo', path: '/nowhere/repo' }, name: undefined }])
  const homeRepoId = projects.require(projectId).repositories[0].id
  projects.apply(projectId, (d) => {
    d.repositories[0].worktrees.push({ id: 'hw', name: 'hb', path: '/nowhere/hb', branch: 'hb', isMain: false, loaded: false, sessions: [{ id: 'hs', name: 'claude' }] })
  })
  const made = []
  const newLink = (pid, entry, index) => {
    const link = {
      entry,
      index,
      serverId: null,
      status: { state: 'connected', load: workerLoad, labels: workerLabels },
      project: workerProject(),
      repoMap: { [homeRepoId]: 'wr' },
      boundProjectId: 'wp',
      calls: [],
      waits: [],
      /** What the next requestWithRev does: (method, params) => Promise */
      reply: async () => ({ result: null, rev: { topic: 'project:wp', rev: 7 } }),
      /** Runs when the mirror reaches a rev (before whenRev resolves) */
      onRev: () => {},
      conn: {
        requestWithRev: (method, params, opts) => {
          link.calls.push({ method, params, opts })
          return link.reply(method, params)
        }
      },
      mirror: {
        whenRev: async (topic, rev, opts) => {
          link.waits.push({ topic, rev, opts })
          link.onRev()
          return { snapshot: link.project, rev }
        }
      },
      view() {
        return { workerId: entry.id, name: entry.name, index, project: link.project, offline: link.status.state !== 'connected', repoMap: link.repoMap, status: link.status }
      },
      has: () => true,
      close() {},
      setToken() {}
    }
    made.push(link)
    return link
  }
  const workers = new WorkerHub({ projects, secrets: memorySecrets(), newLink, homeLoad: readHomeLoad, homeLabels: () => homeLabels, homeLabelsReady: () => homeReady, homeName: () => 'Home box', refreshAttention() {}, timers: fakeTimers().timers, ...(prRef ? { prRef } : {}) })
  const workerId = workers.attach(projectId, 'ws://k1.example:7000', 'tok')
  const link = made[0]
  workers.changed(projectId)
  const route = (method, params) => workers.route(method, { projectId, ...params }, sink)
  const snapshot = () => hub.subscribe(projectTopic(projectId), { send() {} }).snapshot
  return { hub, projects, projectId, homeRepoId, workers, workerId, link, route, snapshot }
}

test('a forwarded call answers the worker result after its mirror reached the response rev', async () => {
  const { route, link, projectId } = setup()
  link.reply = async () => ({ result: { files: ['a'] }, rev: { topic: 'project:wp', rev: 7 } })
  const outcome = await route('worktree.diff', { worktreeId: 'kw' })
  assert.deepEqual(outcome, { ok: true, result: { files: ['a'] } })
  assert.deepEqual(link.calls, [{ method: 'worktree.diff', params: { projectId: 'wp', worktreeId: 'kw' }, opts: { timeoutMs: undefined } }])
  assert.deepEqual(link.waits, [{ topic: 'project:wp', rev: 7, opts: { timeoutMs: REV_WAIT_MS } }])
  assert.notEqual(projectId, 'wp')
})

test("a forwarded call's response rev covers the overlay change", async () => {
  const { route, link, hub, projectId, snapshot } = setup()
  const before = hub.rev(projectTopic(projectId))
  link.reply = async () => ({ result: null, rev: { topic: 'project:wp', rev: 8 } })
  // The worker's patch reaches home's mirror at rev 8: the session is renamed there.
  link.onRev = () => {
    const p = workerProject()
    p.repositories[0].worktrees[1].sessions[0].name = 'renamed'
    link.project = p
  }
  const params = { projectId, sessionId: 'ks', name: 'renamed' }
  const outcome = await route('session.rename', params)
  assert.equal(outcome.ok, true)
  const rev = responseRev('session.rename', params, hub)
  assert.equal(rev.topic, projectTopic(projectId))
  assert.ok(rev.rev > before, 'home published the change before answering')
  assert.equal(rev.rev, hub.rev(projectTopic(projectId)))
  const row = snapshot().repositories[0].worktrees.find((w) => w.id === 'kw')
  assert.equal(row.sessions[0].name, 'renamed')
})

test('a forwarded call whose rev wait fails still answers and republishes', async () => {
  const { route, link } = setup()
  link.mirror.whenRev = async () => {
    throw new ClientError('NOT_CONNECTED', 'stale')
  }
  assert.deepEqual(await route('worktree.dirty', { worktreeId: 'kw' }), { ok: true, result: null })
})

test('a worker error passes through with code, message and details', async () => {
  const { route, link } = setup()
  link.reply = async () => {
    throw new ClientError('IN_USE', 'm', { reason: 'dirty' })
  }
  assert.deepEqual(await route('worktree.remove', { worktreeId: 'kw' }), { ok: false, error: { code: 'IN_USE', message: 'm', details: { reason: 'dirty' } } })
  link.reply = async () => {
    throw new ClientError('TIMEOUT', 'worktree.remove timed out')
  }
  assert.deepEqual(await route('worktree.remove', { worktreeId: 'kw' }), { ok: false, error: { code: 'TIMEOUT', message: 'worktree.remove timed out' } })
})

test('an offline or unbound link answers NOT_CONNECTED', async () => {
  const { route, link } = setup()
  link.status = { state: 'offline', message: 'gone' }
  const offline = await route('session.sendPrompt', { sessionId: 'ks', text: 'x' })
  assert.equal(offline.ok, false)
  assert.equal(offline.error.code, 'NOT_CONNECTED')
  link.status = { state: 'connected' }
  link.boundProjectId = null
  assert.equal((await route('session.sendPrompt', { sessionId: 'ks', text: 'x' })).error.code, 'NOT_CONNECTED')
  assert.equal(link.calls.length, 0)
})

test('other methods naming a worker worktree are refused with reason worker (2c-2b: stacks are forwarded now)', () => {
  const { route, link } = setup()
  assert.deepEqual(route('move.prepare', { worktreeId: 'kw' }), { ok: false, error: { code: 'BAD_REQUEST', message: 'not available on worker servers yet: move.prepare', details: { reason: 'worker' } } })
  // A plugin method too: a shell terminal in a worker's worktree (shell terminals run on the home server only)
  assert.deepEqual(route('shell.open', { worktreeId: 'kw' }), { ok: false, error: { code: 'BAD_REQUEST', message: 'not available on worker servers yet: shell.open', details: { reason: 'worker' } } })
  assert.equal(link.calls.length, 0)
})

test("home's own calls are not routed, synchronously", () => {
  const { route } = setup()
  assert.equal(route('worktree.load', { worktreeId: 'hw' }), undefined)
  assert.equal(route('session.sendPrompt', { sessionId: 'hs', text: 'x' }), undefined)
  assert.equal(route('project.rename', { name: 'x' }), undefined)
  assert.equal(route('sub.subscribe', { topic: 'server' }), undefined)
})

test("home first: a worker row whose id is also one of home's routes home", () => {
  const { route, link, workers, projectId } = setup()
  const p = workerProject([{ id: 'hw', name: 'dup', path: '/w/dup', branch: 'dup', isMain: false, loaded: true, sessions: [{ id: 'hs', name: 'x' }] }])
  link.project = p
  workers.changed(projectId)
  assert.equal(workers.index(projectId).worktrees.has('hw'), false, "the index leaves out a worker row with one of home's ids")
  assert.equal(workers.index(projectId).sessions.has('hs'), false)
  assert.equal(route('worktree.diff', { worktreeId: 'hw' }), undefined)
  assert.equal(route('session.close', { sessionId: 'hs' }), undefined)
  assert.equal(route('stack.up', { worktreeId: 'hw' }), undefined, 'not refused either')
})

test('worker ptys: an unknown index is NOT_FOUND, a known one goes to its link\'s relay', async () => {
  const { workers, link } = setup()
  const calls = []
  link.attachPty = async (ptyId, s) => (calls.push(['attach', ptyId, s]), { ptyId: `w${link.index}:${ptyId}`, cols: 80, rows: 24 })
  link.detachPty = async (ptyId, s) => void calls.push(['detach', ptyId, s])
  link.ptyRequest = async (method, ptyId, params, s) => (calls.push([method, ptyId, params, s]), null)
  link.dropSink = (s) => calls.push(['drop', s])
  const route = (method, params) => workers.route(method, params, sink)
  assert.equal((await route('pty.attach', { ptyId: 'w99:p9' })).error.code, 'NOT_FOUND')
  assert.equal(route('pty.write', { ptyId: 'p1', data: 'x' }), undefined, "home's own pty")
  const id = `w${link.index}:p9`
  assert.deepEqual(await route('pty.attach', { ptyId: id }), { ok: true, result: { ptyId: id, cols: 80, rows: 24 } })
  assert.deepEqual(await route('pty.write', { ptyId: id, data: 'x' }), { ok: true, result: null })
  assert.deepEqual(await route('pty.resize', { ptyId: id, cols: 90, rows: 20 }), { ok: true, result: null })
  assert.deepEqual(await route('pty.detach', { ptyId: id }), { ok: true, result: null })
  assert.equal((await route('pty.bogus', { ptyId: id })).error.code, 'NOT_FOUND')
  workers.dropSink(sink)
  assert.deepEqual(calls, [
    ['attach', 'p9', sink],
    ['pty.write', 'p9', { ptyId: id, data: 'x' }, sink],
    ['pty.resize', 'p9', { ptyId: id, cols: 90, rows: 20 }, sink],
    ['detach', 'p9', sink],
    ['drop', sink]
  ])
  link.attachPty = async () => {
    throw new ClientError('CONGESTED', 'busy')
  }
  assert.deepEqual(await route('pty.attach', { ptyId: id }), { ok: false, error: { code: 'CONGESTED', message: 'busy' } })
  link.status = { state: 'offline' }
  assert.equal((await route('pty.attach', { ptyId: id })).error.code, 'NOT_CONNECTED')
  assert.deepEqual(await route('pty.detach', { ptyId: id }), { ok: true, result: null }, 'a detach from an offline worker still answers')
  link.status = { state: 'connected' }
})

test('worktree.create auto: the least loaded eligible worker gets it, repo id rewritten, server dropped', async () => {
  const { route, link, homeRepoId, workerId } = setup()
  link.reply = async () => ({ result: { worktreeId: 'nw' }, rev: { topic: 'project:wp', rev: 9 } })
  const outcome = await route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'auto' })
  assert.deepEqual(outcome, { ok: true, result: { worktreeId: 'nw', server: workerId } })
  assert.equal(link.calls.length, 1)
  assert.equal(link.calls[0].method, 'worktree.create')
  assert.deepEqual(link.calls[0].params, { projectId: 'wp', repoId: 'wr', branch: 'new', createBranch: true })
  assert.deepEqual(link.calls[0].opts, { timeoutMs: CREATE_TIMEOUT_MS })
})

test("worktree.create auto reads home's load now, not the poll's copy, and publishes it", async () => {
  // Published (and cached) while home ran nothing; then home starts an agent, before the next poll.
  let home = { runningAgents: 0, loadavg1: 0, cpus: 4 }
  const { route, link, homeRepoId, workerId, snapshot } = setup({ readHomeLoad: () => home })
  assert.equal(snapshot().homeLoad.runningAgents, 0)
  home = { runningAgents: 1, loadavg1: 0, cpus: 4 }
  link.reply = async () => ({ result: { worktreeId: 'nw' }, rev: { topic: 'project:wp', rev: 9 } })
  const outcome = await route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'auto' })
  assert.deepEqual(outcome, { ok: true, result: { worktreeId: 'nw', server: workerId } })
  assert.equal(snapshot().homeLoad.runningAgents, 1, 'the fresh load is published')
})

test('worktree.create auto stays home when home is less loaded, the worker is not accepting or lacks the repo', () => {
  {
    const { route, homeRepoId } = setup({ homeLoad: { runningAgents: 0, loadavg1: 0, cpus: 4 } })
    assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'auto' }), undefined)
  }
  {
    const { route, homeRepoId, workers, projectId, workerId, link } = setup()
    workers.setAccepting(projectId, workerId, false)
    assert.equal(link.entry.accepting, true, "the link's copy is stale: the saved entry counts")
    assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'auto' }), undefined)
  }
  {
    const { route, homeRepoId, link } = setup()
    link.repoMap = {}
    assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'auto' }), undefined)
  }
  {
    const { route, homeRepoId, link } = setup()
    link.status = { state: 'offline', load: { runningAgents: 0, loadavg1: 0, cpus: 4 } }
    assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'auto' }), undefined)
  }
})

test('worktree.create: one branch, one place', () => {
  const { route, homeRepoId, workerId } = setup()
  const onHome = route('worktree.create', { repoId: homeRepoId, branch: 'hb', createBranch: false, server: workerId })
  assert.equal(onHome.ok, false)
  assert.equal(onHome.error.code, 'CONFLICT')
  assert.match(onHome.error.message, /hb is checked out on home already/)
  const onWorker = route('worktree.create', { repoId: homeRepoId, branch: 'feat', createBranch: false, server: 'home' })
  assert.equal(onWorker.error.code, 'CONFLICT')
  assert.match(onWorker.error.message, /feat is checked out on k1\.example:7000 already/)
  const absent = route('worktree.create', { repoId: homeRepoId, branch: 'feat', createBranch: false })
  assert.equal(absent.error.code, 'CONFLICT', 'also for clients that send no server')
})

test('worktree.create on a worker for a branch already there is the worker\'s own answer', async () => {
  const { route, homeRepoId, workerId, link } = setup()
  link.reply = async () => {
    throw new ClientError('BAD_REQUEST', 'feat is already checked out')
  }
  const outcome = await route('worktree.create', { repoId: homeRepoId, branch: 'feat', createBranch: false, server: workerId })
  assert.equal(outcome.error.message, 'feat is already checked out')
})

test('worktree.create refusals: an unknown worker, a worker without the repo, a bad server', () => {
  const { route, homeRepoId, workerId, link } = setup()
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'x', createBranch: true, server: 'nope' }).error.code, 'NOT_FOUND')
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'x', createBranch: true, server: 7 }).error.code, 'BAD_REQUEST')
  link.repoMap = {}
  const noRepo = route('worktree.create', { repoId: homeRepoId, branch: 'x', createBranch: true, server: workerId })
  assert.equal(noRepo.error.code, 'BAD_REQUEST')
  assert.match(noRepo.error.message, /has no clone of this repository/)
  assert.equal(link.calls.length, 0)
})

test("worktree.create with server absent or 'home' and no conflict dispatches as usual, synchronously", () => {
  const { route, homeRepoId } = setup()
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true }), undefined)
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, server: 'home' }), undefined)
})

test('worktree.create in a project without workers is never routed', () => {
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {}, newId: () => 'pp' })
  const projectId = projects.create('P', [{ registered: { id: 'reg', name: 'repo', path: '/nowhere/repo' }, name: undefined }])
  const workers = new WorkerHub({ projects, secrets: memorySecrets(), newLink: () => assert.fail('no links'), homeLoad: () => ({ runningAgents: 0, loadavg1: 0, cpus: 1 }), refreshAttention() {}, timers: fakeTimers().timers })
  const repoId = projects.require(projectId).repositories[0].id
  assert.equal(workers.route('worktree.create', { projectId, repoId, branch: 'b', createBranch: true }, sink), undefined)
  assert.equal(workers.route('worktree.create', { projectId, repoId, branch: 'b', createBranch: true, server: 'auto' }, sink), undefined)
  assert.equal(workers.route('worktree.create', { projectId: 'nope', repoId, branch: 'b', createBranch: true, server: 'auto' }, sink), undefined)
  assert.equal(workers.route('worktree.create', { projectId, repoId, branch: 'b', createBranch: true, server: 'k1' }, sink).error.code, 'NOT_FOUND')
})

test('a fault that is not a worker error is INTERNAL', async () => {
  const { route, link } = setup()
  link.reply = async () => {
    throw Object.assign(new Error('boom'), { code: 'ECONNRESET' })
  }
  assert.deepEqual(await route('worktree.dirty', { worktreeId: 'kw' }), { ok: false, error: { code: 'INTERNAL', message: 'boom' } })
})

test("session.start and session.restart answers carry the worker pty as home publishes it", async () => {
  const { route, link } = setup()
  link.reply = async () => ({ result: { sessionId: 'ns', ptyId: 'p5' }, rev: { topic: 'project:wp', rev: 9 } })
  assert.deepEqual(await route('session.start', { worktreeId: 'kw', agent: 'claude' }), { ok: true, result: { sessionId: 'ns', ptyId: `w${link.index}:p5` } })
  link.reply = async () => ({ result: { ptyId: 'p6' } })
  assert.deepEqual(await route('session.restart', { sessionId: 'ks', cols: 80, rows: 24 }), { ok: true, result: { ptyId: `w${link.index}:p6` } })
  link.reply = async () => ({ result: null })
  assert.deepEqual(await route('session.close', { sessionId: 'ks' }), { ok: true, result: null }, 'other results unchanged')
})

test("a forwarded worktree.remove's teardown failure keeps tornDown through the SDK", async () => {
  const { route, link } = setup()
  const server = fakeServer()
  const clock = fakeTimers()
  const conn = new ServerConnection({ url: 'ws://k1', token: 't', createSocket: server.factory, timers: clock.timers, client: 'trek-server', clientVersion: '1' })
  conn.connect()
  const sock = server.last()
  sock.open()
  sock.welcome()
  link.conn = conn
  const pending = route('worktree.remove', { worktreeId: 'kw', teardown: ['env:x'] })
  await Promise.resolve()
  const req = sock.lastReq('worktree.remove')
  assert.equal(req.params.projectId, 'wp')
  sock.fail(req, 'TOOL_ERROR', 'stack down failed', { reason: 'teardown', tornDown: ['Environment x'] })
  assert.deepEqual(await pending, { ok: false, error: { code: 'TOOL_ERROR', message: 'stack down failed', details: { reason: 'teardown', tornDown: ['Environment x'] } } })
  conn.close()
})

test('worktree.create with path: Auto picks home, a worker target is refused, name still forwards', async () => {
  const { route, homeRepoId, workerId, link } = setup()
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, path: '/x/new', server: 'auto' }), undefined)
  assert.deepEqual(route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, path: '/x/new', server: workerId }), {
    ok: false,
    error: { code: 'BAD_REQUEST', message: 'not available on worker servers yet: path', details: { reason: 'worker' } }
  })
  assert.equal(link.calls.length, 0)
  link.reply = async () => ({ result: { worktreeId: 'nw' } })
  assert.deepEqual(await route('worktree.create', { repoId: homeRepoId, branch: 'new', createBranch: true, name: 'nf', server: workerId }), { ok: true, result: { worktreeId: 'nw', server: workerId } })
  assert.equal(link.calls[0].params.name, 'nf')
})

test('without a hub: a worker id is NOT_FOUND, auto and home are home', () => {
  assert.deepEqual(createWithoutHub('worktree.create', { projectId: 'p', server: 'k1' }), { ok: false, error: { code: 'NOT_FOUND', message: 'no worker k1 in this project' } })
  assert.equal(createWithoutHub('worktree.create', { projectId: 'p', server: 7 }).error.code, 'BAD_REQUEST')
  assert.equal(createWithoutHub('worktree.create', { projectId: 'p', server: 'auto' }), undefined)
  assert.equal(createWithoutHub('worktree.create', { projectId: 'p', server: 'home' }), undefined)
  assert.equal(createWithoutHub('worktree.create', { projectId: 'p' }), undefined)
  assert.equal(createWithoutHub('worktree.load', { server: 'k1' }), undefined)
  assert.deepEqual(homeCreateAnswer('worktree.create', { server: 'auto' }, false, { ok: true, result: { worktreeId: 'w' } }), { ok: true, result: { worktreeId: 'w', server: 'home' } })
})

test('dropSink reaches every link', async () => {
  const { workers, projectId, link } = setup()
  const second = workers.attach(projectId, 'ws://k2.example:7000', 'tok')
  const other = workers.link(projectId, second)
  const dropped = []
  link.dropSink = (s) => dropped.push(['k1', s])
  other.dropSink = (s) => dropped.push(['k2', s])
  workers.dropSink(sink)
  assert.deepEqual(dropped, [['k1', sink], ['k2', sink]])
})

test('forwarded calls get a timeout fit for what the worker does', async () => {
  assert.equal(forwardTimeoutMs('worktree.create', {}), CREATE_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('worktree.remove', { teardown: ['env:x'] }), TEARDOWN_REQUEST_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('worktree.remove', { teardown: [] }), undefined)
  assert.equal(forwardTimeoutMs('worktree.remove', {}), undefined)
  assert.equal(forwardTimeoutMs('worktree.pull', {}), GIT_SYNC_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('worktree.push', {}), GIT_SYNC_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('worktree.diff', {}), undefined)
  const { route, link } = setup()
  link.reply = async () => ({ result: null })
  await route('worktree.remove', { worktreeId: 'kw', teardown: ['env:x'] })
  assert.deepEqual(link.calls[0].opts, { timeoutMs: TEARDOWN_REQUEST_TIMEOUT_MS })
})

// ── Server labels (L): worktree.create by `requires` ──

test('requires: Auto goes to the worker that has the labels even when home is less busy; requires is not forwarded', async () => {
  const { route, link, homeRepoId, workerId } = setup({ homeLoad: { runningAgents: 0, loadavg1: 0, cpus: 4 }, workerLoad: { runningAgents: 5, loadavg1: 0, cpus: 4 } })
  link.reply = async () => ({ result: { worktreeId: 'nw' }, rev: { topic: 'project:wp', rev: 9 } })
  const out = await route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['xcode>=27'] })
  assert.deepEqual(out, { ok: true, result: { worktreeId: 'nw', server: workerId } })
  assert.equal('requires' in link.calls[0].params, false)
  assert.equal('server' in link.calls[0].params, false)
})

test('requires: home when only home matches (undefined: home dispatches)', () => {
  const { route, homeRepoId } = setup({ homeLabels: { detected: ['linux', 'docker'], custom: [] } })
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, server: 'auto', requires: ['docker'] }), undefined)
})

test("requires: home's custom tags count", () => {
  const { route, homeRepoId } = setup({ homeLabels: { detected: ['linux'], custom: ['gpu'] } })
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['gpu'] }), undefined)
})

test('requires: nobody matches is NO_MATCHING_SERVER with the reasons', () => {
  const { route, homeRepoId, workerId } = setup()
  const out = route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['gpu'] })
  assert.equal(out.ok, false)
  assert.equal(out.error.code, 'NO_MATCHING_SERVER')
  assert.match(out.error.message, /^no server has gpu \(Home box: no gpu; /)
  assert.deepEqual(Object.keys(out.error.details.missing).sort(), ['home', workerId].sort())
})

test('requires: a worker that is not accepting, offline or lacks the repository is left out with why', () => {
  const { route, homeRepoId, workerId, link, workers, projectId } = setup()
  workers.setAccepting(projectId, workerId, false)
  let out = route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['macos'] })
  assert.deepEqual(out.error.details.missing[workerId], ['not accepting'])
  workers.setAccepting(projectId, workerId, true)
  link.repoMap = {}
  out = route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['macos'] })
  assert.deepEqual(out.error.details.missing[workerId], ['no clone of this repository'])
  link.status = { state: 'offline', labels: link.status.labels }
  out = route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['macos'] })
  assert.deepEqual(out.error.details.missing[workerId], ['offline'])
})

test('requires: a named server that lacks them is refused; a bad requirement is BAD_REQUEST', () => {
  const { route, homeRepoId, workerId } = setup()
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, server: workerId, requires: ['docker'] }).error.code, 'NO_MATCHING_SERVER')
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, server: 'home', requires: ['macos'] }).error.code, 'NO_MATCHING_SERVER')
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['x>='] }).error.code, 'BAD_REQUEST')
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: 'macos' }).error.code, 'BAD_REQUEST')
})

test('requires: a named worker that has them is forwarded there', async () => {
  const { route, link, homeRepoId, workerId } = setup()
  link.reply = async () => ({ result: { worktreeId: 'nw' }, rev: { topic: 'project:wp', rev: 9 } })
  const out = await route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, server: workerId, requires: ['macos'] })
  assert.deepEqual(out, { ok: true, result: { worktreeId: 'nw', server: workerId } })
  assert.equal('requires' in link.calls[0].params, false)
})

test('requires: home still detecting is left out with that reason', () => {
  const { route, homeRepoId } = setup({ homeReady: false, homeLabels: { detected: [], custom: [] } })
  const out = route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, server: 'home', requires: ['linux'] })
  assert.match(out.error.message, /still detecting labels/)
})

test('requires: an empty list is no requirement', () => {
  const { route, homeRepoId } = setup()
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: [] }), undefined)
})

test('requires: a path keeps it home, and home must match', () => {
  const { route, homeRepoId } = setup()
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, path: '/nowhere/x', requires: ['linux'] }), undefined)
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, path: '/nowhere/x', requires: ['macos'] }).error.code, 'NO_MATCHING_SERVER')
})

test('requires with no workers: checked against home', () => {
  const { route, homeRepoId, workers, projectId, workerId } = setup()
  workers.detach(projectId, workerId)
  assert.equal(route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['linux'] }), undefined)
  const out = route('worktree.create', { repoId: homeRepoId, branch: 'n', createBranch: true, requires: ['macos'] })
  assert.equal(out.error.code, 'NO_MATCHING_SERVER')
  assert.deepEqual(Object.keys(out.error.details.missing), ['home'])
})

test('createWithoutHub checks requires against the labels it is given', () => {
  const labels = { detected: ['linux'], custom: [] }
  assert.equal(createWithoutHub('worktree.create', { requires: ['linux'] }, labels, true), undefined)
  assert.equal(createWithoutHub('worktree.create', { requires: ['macos'] }, labels, true).error.code, 'NO_MATCHING_SERVER')
  assert.equal(createWithoutHub('worktree.create', { requires: 'macos' }, labels, true).error.code, 'BAD_REQUEST')
  assert.match(createWithoutHub('worktree.create', { requires: ['linux'] }, labels, false).error.message, /still detecting labels/)
  assert.equal(createWithoutHub('worktree.create', { server: 'k9', requires: ['linux'] }, labels, true).error.code, 'NOT_FOUND')
})

test("homeCreateAnswer: a create with requires (Auto) that home answered says server 'home'", () => {
  const ok = { ok: true, result: { worktreeId: 'w' } }
  assert.deepEqual(homeCreateAnswer('worktree.create', { requires: ['linux'] }, false, ok), { ok: true, result: { worktreeId: 'w', server: 'home' } })
  assert.deepEqual(homeCreateAnswer('worktree.create', { requires: [] }, false, ok), ok)
})

test('routeInternal (2c-1): a server-side call is forwarded like a wire call; pty.* and home ids are undefined', async () => {
  const s = setup()
  assert.equal(s.workers.routeInternal('session.rename', { projectId: s.projectId, sessionId: 'hs', title: 'x' }), undefined)
  assert.equal(s.workers.routeInternal('pty.write', { projectId: s.projectId, ptyId: 'w1:p1', data: 'x' }), undefined)
  const out = await s.workers.routeInternal('session.rename', { projectId: s.projectId, sessionId: 'ks', title: 'x' })
  assert.equal(out.ok, true)
  assert.equal(s.link.calls.at(-1).method, 'session.rename')
})

test('workerState (2c-1): online, offline while the link is down, gone for no such worker', () => {
  const s = setup()
  assert.equal(s.workers.workerState(s.projectId, s.workerId), 'online')
  s.link.status = { ...s.link.status, state: 'offline' }
  assert.equal(s.workers.workerState(s.projectId, s.workerId), 'offline')
  assert.equal(s.workers.workerState(s.projectId, 'nope'), 'gone')
})

test('workerState (2c-1): offline while connected before the first snapshot (no worker rows yet)', () => {
  const s = setup()
  s.link.project = null
  assert.equal(s.workers.workerState(s.projectId, s.workerId), 'offline')
})

test('the hub feeds its session watch on every change, and forgets a project silently', () => {
  const s = setup()
  const fed = []
  s.workers.setSessionWatch({ seen: (projectId, views) => fed.push([projectId, views.map((v) => v.workerId)]), forget: (projectId) => fed.push(['forget', projectId]) })
  s.workers.changed(s.projectId)
  s.workers.forgetProject(s.projectId)
  assert.deepEqual(fed, [[s.projectId, [s.workerId]], ['forget', s.projectId]])
})

test('session.requestDecision (2c-1) is forwarded to a worker that has it; an older worker gets the update message', async () => {
  const s = setup()
  s.link.has = (cap) => cap === 'sessionRequestDecision'
  const out = await s.route('session.requestDecision', { sessionId: 'ks', question: 'A or B?' })
  assert.equal(out.ok, true)
  assert.deepEqual([s.link.calls.at(-1).method, s.link.calls.at(-1).params.question], ['session.requestDecision', 'A or B?'])
  s.link.has = () => false
  const old = await s.route('session.requestDecision', { sessionId: 'ks', question: 'A or B?' })
  assert.deepEqual([old.ok, old.error.code, old.error.message], [false, 'BAD_REQUEST', `${s.link.entry.name} needs an update to ask for decisions`])
  assert.deepEqual(classify('session.requestDecision', { projectId: 'hp', sessionId: 'ks', question: 'q' }, idx, byIndex), { kind: 'forward', workerId: 'k1' })
})

test('workflow.run (2c-1) naming a worker worktree is home\'s to answer, not refused', () => {
  assert.equal(classify('workflow.run', { projectId: 'hp', workflowId: 'w', worktreeId: 'kw' }, idx, byIndex), undefined)
  assert.deepEqual(classify('workflow.save', { projectId: 'hp', worktreeId: 'kw' }, idx, byIndex), { kind: 'refuse' }, 'other methods are still refused')
})

const execParams = (s, over = {}) => ({ projectId: s.projectId, worktreeId: 'kw', command: 'pwd', env: { TREK_WF_1: 'x' }, timeoutMs: 60_000, callId: 'c1', ...over })

test('2c-2a: worktree.exec is forwarded for home\'s own callers with its timeout plus 30 s; execCancel by its worktree', async () => {
  const s = setup()
  const done = { exitCode: 0, stdout: '/w/feat\n', stderr: '', timedOut: false, stopped: false }
  s.link.reply = async () => ({ result: done })
  assert.deepEqual(await s.workers.routeInternal('worktree.exec', execParams(s)), { ok: true, result: done })
  assert.deepEqual(s.link.calls.at(-1), { method: 'worktree.exec', params: { ...execParams(s), projectId: 'wp' }, opts: { timeoutMs: 60_000 + EXEC_GRACE_MS } })
  s.link.reply = async () => ({ result: null })
  assert.deepEqual(await s.workers.routeInternal('worktree.execCancel', { projectId: s.projectId, worktreeId: 'kw', callId: 'c1' }), { ok: true, result: null })
  assert.deepEqual([s.link.calls.at(-1).method, s.link.calls.at(-1).params, s.link.calls.at(-1).opts.timeoutMs], ['worktree.execCancel', { projectId: 'wp', worktreeId: 'kw', callId: 'c1' }, undefined])
  assert.equal(forwardTimeoutMs('worktree.exec', { timeoutMs: EXEC_MAX_MS * 2 }), EXEC_MAX_MS + EXEC_GRACE_MS, 'bounded by Run command\'s maximum')
  assert.equal(forwardTimeoutMs('worktree.exec', { timeoutMs: 'x' }), EXEC_MAX_MS + EXEC_GRACE_MS)
  assert.deepEqual(classify('worktree.execCancel', { projectId: 'hp', worktreeId: 'kw', callId: 'c' }, idx, byIndex), { kind: 'forward', workerId: 'k1' })
  assert.deepEqual([...INTERNAL_ONLY].sort(), ['stack.usageInternal', 'worktree.exec', 'worktree.execCancel', 'worktree.primaryFree'], '2c-2b adds the two server-routed internal methods')
})

test("2c-2a: a client's worktree.exec naming a worker row is UNAUTHORIZED at home, and nothing is sent; a home row's is home's", async () => {
  const s = setup()
  const before = s.link.calls.length
  const out = await s.route('worktree.exec', execParams(s))
  assert.deepEqual([out.ok, out.error.code, out.error.message], [false, 'UNAUTHORIZED', "worktree.exec on a worker is the home server's own (its Run command steps)"])
  assert.equal((await s.route('worktree.execCancel', { worktreeId: 'kw', callId: 'c1' })).error.code, 'UNAUTHORIZED')
  assert.equal(s.link.calls.length, before)
  assert.equal(s.route('worktree.exec', execParams(s, { worktreeId: 'hw' })), undefined, "home's handler answers it (and refuses any token but a home link)")
})

test('2c-2a: an older worker (no worktreeExec) answers the update message; a worker that drops mid-call is NOT_CONNECTED', async () => {
  const s = setup()
  s.link.has = (cap) => cap !== 'worktreeExec'
  const before = s.link.calls.length
  assert.deepEqual(await s.workers.routeInternal('worktree.exec', execParams(s)), {
    ok: false, error: { code: 'BAD_REQUEST', message: `${s.link.entry.name} needs an update to run commands`, details: { reason: 'worker' } }
  })
  assert.equal(s.link.calls.length, before, 'nothing was sent')
  s.link.has = () => true
  s.link.reply = async () => { throw new ClientError('NOT_CONNECTED', 'the connection closed') }
  const lost = await s.workers.routeInternal('worktree.exec', execParams(s))
  assert.deepEqual([lost.ok, lost.error.code], [false, 'NOT_CONNECTED'])
})

test('2c-2a: fromPr on a worker target: home resolves the ref and forwards fromPrRef with the call\'s branch', async () => {
  const asked = []
  const s = setup({ prRef: (projectId, fromPr, prUrl) => { asked.push([projectId, fromPr, prUrl]); return { number: fromPr, ref: `refs/pull/${fromPr}/head` } } })
  s.link.reply = async () => ({ result: { worktreeId: 'k9' } })
  const out = await s.route('worktree.create', { repoId: s.homeRepoId, branch: 'feat/pr3', createBranch: false, fromPr: 3, prUrl: 'https://github.com/o/r/pull/3', server: s.workerId, name: 'pr3' })
  assert.deepEqual(out, { ok: true, result: { worktreeId: 'k9', server: s.workerId } })
  assert.deepEqual(asked, [[s.projectId, 3, 'https://github.com/o/r/pull/3']])
  assert.deepEqual(s.link.calls.at(-1).params, { projectId: 'wp', repoId: 'wr', branch: 'feat/pr3', createBranch: false, name: 'pr3', fromPrRef: { number: 3, ref: 'refs/pull/3/head' } })
})

test("2c-2a: home's PR resolution failing, an older worker, or a client's own fromPrRef: refused, nothing sent", async () => {
  const failing = setup({ prRef: () => { throw Object.assign(new Error('no single pull request provider is on in this project: pass prUrl'), { code: 'BAD_REQUEST' }) } })
  const create = (s, extra) => s.route('worktree.create', { repoId: s.homeRepoId, branch: 'pr/3', createBranch: false, server: s.workerId, ...extra })
  assert.deepEqual(await create(failing, { fromPr: 3 }), { ok: false, error: { code: 'BAD_REQUEST', message: 'no single pull request provider is on in this project: pass prUrl' } })
  const old = setup()
  old.link.has = (cap) => cap !== 'prRefCreate'
  assert.deepEqual(await create(old, { fromPr: 3 }), { ok: false, error: { code: 'BAD_REQUEST', message: `${old.link.entry.name} needs an update to check out pull requests`, details: { reason: 'worker' } } })
  const sneaky = setup()
  assert.deepEqual(await create(sneaky, { fromPrRef: { number: 3, ref: 'refs/pull/3/head' } }), { ok: false, error: { code: 'BAD_REQUEST', message: "fromPrRef is the home server's own: pass fromPr" } })
  assert.deepEqual(await sneaky.route('worktree.create', { repoId: sneaky.homeRepoId, branch: 'x', createBranch: false, fromPrRef: { number: 3, ref: 'r' } }), { ok: false, error: { code: 'BAD_REQUEST', message: "fromPrRef is the home server's own: pass fromPr" } }, 'home target too')
  const none = setup({ prRef: null })
  assert.deepEqual((await create(none, { fromPr: 3 })).error.message, 'not available on worker servers yet: fromPr')
  for (const s of [failing, old, sneaky, none]) assert.equal(s.link.calls.filter((c) => c.method === 'worktree.create').length, 0)
})

test("2c-2a: in a project with no workers (a worker's own project), fromPrRef from home's link is left to the handler", () => {
  const s = setup()
  s.workers.detach(s.projectId, s.workerId)
  assert.equal(s.route('worktree.create', { repoId: s.homeRepoId, branch: 'pr/3', createBranch: false, fromPrRef: { number: 3, ref: 'refs/pull/3/head' } }), undefined)
})

// ── 2c-2b ──

test('2c-2b: stacks and worktree.promote are forwarded by their worktree', () => {
  const index = { worktrees: new Map([['kw', { workerId: 'k1', repoId: 'wr', homeRepoId: 'hr' }]]), sessions: new Map() }
  for (const method of ['stack.status', 'stack.up', 'stack.down', 'stack.destroy', 'stack.log', 'worktree.promote']) {
    assert.deepEqual(classify(method, { projectId: 'p', worktreeId: 'kw' }, index, () => undefined), { kind: 'forward', workerId: 'k1' }, method)
  }
  assert.equal(FORWARDED.has('stack.usage'), false, 'stack.usage counts a project: the hub answers it')
})

test('2c-2b: SERVER_ROUTED methods go by `server`: home (absent too), a saved worker, or missing', () => {
  assert.deepEqual([...SERVER_ROUTED].sort(), ['stack.usageInternal', 'worktree.demote', 'worktree.primaryFree'])
  const ids = ['k1']
  assert.equal(classifyServer('worktree.demote', { repoId: 'hr' }, ids), undefined)
  assert.equal(classifyServer('worktree.demote', { repoId: 'hr', server: 'home' }, ids), undefined)
  assert.equal(classifyServer('worktree.demote', { repoId: 'hr', server: 7 }, ids), undefined, "a non-string server: home's handler answers BAD_REQUEST")
  assert.deepEqual(classifyServer('worktree.demote', { repoId: 'hr', server: 'k1' }, ids), { kind: 'forward', workerId: 'k1' })
  assert.deepEqual(classifyServer('stack.usageInternal', { server: 'k1' }, ids), { kind: 'forward', workerId: 'k1' })
  assert.deepEqual(classifyServer('worktree.primaryFree', { server: 'k9' }, ids), { kind: 'missing', server: 'k9' })
  assert.equal(classifyServer('worktree.remove', { server: 'k1' }, ids), undefined, 'not a server-routed method')
})

test("2c-2b: the internal methods are INTERNAL_ONLY; WORKER_NEEDS names each one's capability and words", () => {
  for (const m of ['worktree.exec', 'worktree.execCancel', 'stack.usageInternal', 'worktree.primaryFree']) assert.equal(INTERNAL_ONLY.has(m), true, m)
  assert.equal(INTERNAL_ONLY.has('worktree.demote'), false, "a client's Promote branch to worktree on a worker row")
  for (const m of ['stack.status', 'stack.up', 'stack.down', 'stack.destroy', 'stack.log', 'stack.usageInternal']) assert.deepEqual(WORKER_NEEDS[m], { capability: 'workerStacks', what: 'run stacks' }, m)
  for (const m of ['worktree.promote', 'worktree.demote', 'worktree.primaryFree']) assert.deepEqual(WORKER_NEEDS[m], { capability: 'workerPromote', what: 'promote' }, m)
  assert.deepEqual(WORKER_NEEDS['worktree.exec'], { capability: 'worktreeExec', what: 'run commands' })
  assert.deepEqual(WORKER_NEEDS['worktree.execCancel'], { capability: 'worktreeExec', what: 'run commands' })
})

test('2c-2b: forward timeouts: stack stops 5 minutes, a promote or demote as a teardown request, their dry runs the default', () => {
  assert.equal(STACK_STOP_TIMEOUT_MS, 5 * 60_000)
  assert.equal(forwardTimeoutMs('stack.down', {}), STACK_STOP_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('stack.destroy', {}), STACK_STOP_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('stack.status', {}), undefined)
  assert.equal(forwardTimeoutMs('stack.up', {}), undefined)
  assert.equal(forwardTimeoutMs('worktree.promote', {}), TEARDOWN_REQUEST_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('worktree.demote', {}), TEARDOWN_REQUEST_TIMEOUT_MS)
  assert.equal(forwardTimeoutMs('worktree.promote', { dryRun: true }), undefined)
  assert.equal(forwardTimeoutMs('worktree.demote', { dryRun: true }), undefined)
})

test('2c-2b: stack.status on a worker row is forwarded; stack.down gets the stop timeout; an older worker gets the update message', async () => {
  const s = setup()
  s.link.reply = async () => ({ result: { available: true, slug: 'feat', state: 'running', port: 4100 } })
  assert.deepEqual(await s.route('stack.status', { worktreeId: 'kw' }), { ok: true, result: { available: true, slug: 'feat', state: 'running', port: 4100 } })
  assert.deepEqual(s.link.calls.at(-1).params, { projectId: 'wp', worktreeId: 'kw' })
  s.link.reply = async () => ({ result: 0 })
  await s.route('stack.down', { worktreeId: 'kw' })
  assert.equal(s.link.calls.at(-1).opts.timeoutMs, STACK_STOP_TIMEOUT_MS)
  s.link.has = (cap) => cap !== 'workerStacks'
  const before = s.link.calls.length
  assert.deepEqual(await s.route('stack.up', { worktreeId: 'kw' }), {
    ok: false, error: { code: 'BAD_REQUEST', message: `${s.link.entry.name} needs an update to run stacks`, details: { reason: 'worker' } }
  })
  assert.equal(s.link.calls.length, before, 'nothing sent')
  s.link.has = (cap) => cap !== 'workerPromote'
  assert.equal((await s.route('worktree.promote', { worktreeId: 'kw' })).error.message, `${s.link.entry.name} needs an update to promote`)
  assert.equal((await s.route('worktree.demote', { repoId: s.homeRepoId, server: s.workerId })).error.message, `${s.link.entry.name} needs an update to promote`)
  s.link.has = (cap) => cap !== 'worktreeExec'
  assert.equal((await s.workers.routeInternal('worktree.primaryFree', { projectId: s.projectId, repoId: s.homeRepoId, server: s.workerId })).ok, true, 'primaryFree needs workerPromote, not worktreeExec')
  assert.equal(s.link.calls.at(-1).method, 'worktree.primaryFree')
})

test("2c-2b: stack.usage {server} counts the worker's stacks against home's limit; unknown server NOT_FOUND; none is home's", async () => {
  const s = setup()
  s.projects.apply(s.projectId, (d) => { d.settings.maxRunningStacks = 2 })
  s.link.reply = async (method) => ({ result: method === 'stack.usageInternal' ? { running: 1 } : null })
  assert.deepEqual(await s.route('stack.usage', { server: s.workerId }), { ok: true, result: { running: 1, max: 2 } })
  assert.deepEqual([s.link.calls.at(-1).method, s.link.calls.at(-1).params], ['stack.usageInternal', { projectId: 'wp' }])
  s.projects.apply(s.projectId, (d) => { delete d.settings.maxRunningStacks })
  assert.deepEqual(await s.route('stack.usage', { server: s.workerId }), { ok: true, result: { running: 1, max: null } })
  assert.deepEqual((await s.route('stack.usage', { server: 'nope' })).error, { code: 'NOT_FOUND', message: 'no worker nope in this project' })
  assert.equal(s.route('stack.usage', {}), undefined)
  assert.equal(s.route('stack.usage', { server: 'home' }), undefined)
  s.link.has = (cap) => cap !== 'workerStacks'
  assert.equal((await s.route('stack.usage', { server: s.workerId })).error.message, `${s.link.entry.name} needs an update to run stacks`)
})

test('2c-2b: SERVER_ROUTED calls go to the named worker without `server`; the internal ones are refused for clients', async () => {
  const s = setup()
  s.link.reply = async () => ({ result: { free: true } })
  assert.deepEqual(await s.workers.routeInternal('worktree.primaryFree', { projectId: s.projectId, repoId: s.homeRepoId, server: s.workerId }), { ok: true, result: { free: true } })
  assert.deepEqual(s.link.calls.at(-1).params, { projectId: 'wp', repoId: 'wr' }, 'server stripped, ids rewritten')
  s.link.reply = async () => ({ result: { running: 0 } })
  assert.deepEqual(await s.workers.routeInternal('stack.usageInternal', { projectId: s.projectId, server: s.workerId }), { ok: true, result: { running: 0 } })
  const before = s.link.calls.length
  const refused = await s.route('worktree.primaryFree', { repoId: s.homeRepoId, server: s.workerId })
  assert.equal(refused.error.code, 'UNAUTHORIZED')
  assert.equal((await s.route('stack.usageInternal', { server: s.workerId })).error.code, 'UNAUTHORIZED')
  assert.equal(s.link.calls.length, before, 'nothing sent')
  s.link.reply = async () => ({ result: { worktreeId: 'kn', moved: [], notes: [] } })
  const demoted = await s.route('worktree.demote', { repoId: s.homeRepoId, server: s.workerId, expectBranch: 'feat' })
  assert.equal(demoted.ok, true, 'a client may demote a worker\'s main checkout')
  assert.deepEqual(s.link.calls.at(-1), { method: 'worktree.demote', params: { projectId: 'wp', repoId: 'wr', expectBranch: 'feat' }, opts: { timeoutMs: TEARDOWN_REQUEST_TIMEOUT_MS } })
  assert.equal(s.route('worktree.demote', { repoId: s.homeRepoId }), undefined, "no server: home's main checkout")
  assert.equal(s.route('worktree.demote', { repoId: s.homeRepoId, server: 'home' }), undefined)
  assert.equal((await s.route('worktree.demote', { repoId: s.homeRepoId, server: 'zz' })).error.code, 'NOT_FOUND')
})

test('2c-2b: worktree.promote with a requestId is answered by home (it binds the request), whichever row it names', () => {
  const s = setup()
  assert.equal(s.route('worktree.promote', { worktreeId: 'kw', requestId: 'r1' }), undefined)
  assert.equal(s.link.calls.length, 0)
})
