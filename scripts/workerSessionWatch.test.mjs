// scripts/workerSessionWatch.test.mjs — 2c-1: home's diff of each worker's mirrored sessions
import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkerSessionWatch, routeWorkerEvent } from '../server/src/workers/sessionWatch.ts'

const projectOf = (sessions) => ({ id: 'wp', name: 'P', settings: {}, globalSessions: [], repositories: [{ id: 'wr', name: 'app', path: '/a', worktrees: [{ id: 'kw', name: 'k', path: '/k', branch: 'b', isMain: false, loaded: true, sessions }] }] })
const view = (sessions, { offline = false, workerId = 'wk1', project } = {}) => ({ workerId, name: 'mac-mini', index: 1, project: project === undefined ? projectOf(sessions) : project, offline, repoMap: {}, status: { state: offline ? 'offline' : 'connected' } })
const setup = () => {
  const events = []
  const watch = new WorkerSessionWatch((e) => events.push(e))
  return { events, watch, take: () => events.splice(0) }
}

test('the first snapshot is the baseline: online, no session events; a later status change is session.status from → to', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'idle' }])])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: false }])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [{ type: 'session.status', projectId: 'p1', workerId: 'wk1', sessionId: 'ks', worktreeId: 'kw', from: 'idle', to: 'working' }])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [], 'no change, no event')
})

test('a session new since the last snapshot starts from idle (as the manager starts one)', () => {
  const s = setup()
  s.watch.seen('p1', [view([])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'k1', status: 'working' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.from, e.to]), [['session.status', 'idle', 'working']])
})

test('decisions: asked; cleared while busy is answered; cleared while not busy is dismissed; status comes first', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done', decision: { question: 'A or B?', at: 1 } }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.state]), [['session.decision', 'asked']])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.to ?? e.state]), [['session.status', 'working'], ['session.decision', 'answered']])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done', decision: { question: 'again?', at: 2 } }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.state]), [['session.decision', 'dismissed']])
})

test('a session gone from the snapshot is session.closed', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }, { id: 'k2', status: 'idle' }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'k2', status: 'idle' }])])
  assert.deepEqual(s.take(), [{ type: 'session.closed', projectId: 'p1', workerId: 'wk1', sessionId: 'ks', worktreeId: 'kw' }])
})

test('offline: worker.state offline once, nothing while down; reconnect diffs against the last snapshot, then online', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }, { id: 'k2', status: 'working' }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }], { offline: true })])
  s.watch.seen('p1', [view([], { offline: true })])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: true }])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId ?? e.offline]), [['session.status', 'ks'], ['session.closed', 'k2'], ['worker.state', false]])
})

test('no snapshot yet (project null) is no baseline; a worker gone from the views is session.closed for each of its sessions', () => {
  const s = setup()
  s.watch.seen('p1', [view([], { project: null })])
  assert.deepEqual(s.take(), [], 'not online for the engine before a snapshot')
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: false }], 'the first real snapshot is the baseline')
  s.watch.seen('p1', [])
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId]), [['session.closed', 'ks'], ['worker.detached', undefined]])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: false }], 'attached again: a new baseline')
})

test('forget drops a project silently (shutdown or delete: no closed events)', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  s.take()
  s.watch.forget('p1')
  s.watch.seen('p1', [])
  assert.deepEqual(s.take(), [])
})

test('a home restart: offline (connecting), then connected with no snapshot yet, then the snapshot: worker.state false', () => {
  const s = setup()
  s.watch.seen('p1', [view([], { offline: true, project: null })])
  s.watch.seen('p1', [view([], { project: null })])
  assert.deepEqual(s.take(), [], 'still no snapshot: nothing to say yet')
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: false }], 'online once the snapshot is here; no baseline, no session events')
})

test('first sight with a snapshot (home just started, connected at once): worker.state false, no session events', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working', ptyId: 'p1' }])])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: false }])
})

test('2c-2b: worker.rows when a worktree row changes between online snapshots (branch, head, dirty, missing, added, gone)', () => {
  const s = setup()
  const rows = (worktrees) => view([], { project: { ...projectOf([]), repositories: [{ id: 'wr', name: 'app', path: '/a', worktrees }] } })
  const kmain = { id: 'kmain', name: 'app', path: '/a', branch: 'main', head: 'h1', isMain: true, loaded: false, sessions: [] }
  const kw = { id: 'kw', name: 'k', path: '/k', branch: 'b', isMain: false, loaded: true, sessions: [] }
  s.watch.seen('p1', [rows([kmain])])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: false }], 'the first snapshot is the baseline')
  s.watch.seen('p1', [rows([kmain])])
  assert.deepEqual(s.take(), [])
  const changed = [{ type: 'worker.rows', projectId: 'p1', workerId: 'wk1' }]
  s.watch.seen('p1', [rows([{ ...kmain, branch: 'feat' }])])
  assert.deepEqual(s.take(), changed, 'branch')
  s.watch.seen('p1', [rows([{ ...kmain, branch: 'feat', head: 'h2' }])])
  assert.deepEqual(s.take(), changed, 'head')
  s.watch.seen('p1', [rows([{ ...kmain, branch: 'feat', head: 'h2', dirty: true }])])
  assert.deepEqual(s.take(), changed, 'dirty')
  s.watch.seen('p1', [rows([{ ...kmain, branch: 'feat', head: 'h2', dirty: true, missing: true }])])
  assert.deepEqual(s.take(), changed, 'missing')
  s.watch.seen('p1', [rows([{ ...kmain, branch: 'feat', head: 'h2', dirty: true, missing: true }, kw])])
  assert.deepEqual(s.take(), changed, 'added')
  s.watch.seen('p1', [rows([kw])])
  assert.deepEqual(s.take(), changed, 'gone')
  s.watch.seen('p1', [rows([{ ...kw, loaded: false }])])
  assert.deepEqual(s.take(), [], 'a change a Promote wait does not care about')
  s.watch.seen('p1', [view([], { offline: true })])
  s.take()
  s.watch.seen('p1', [rows([kmain])])
  assert.deepEqual(s.take().map((e) => e.type), ['worker.rows', 'worker.state'], 'a change while offline is seen on the reconnect, before online')
})

test('2c-2b: routeWorkerEvent hands worker.rows to onWorkerRows and worker.detached to onWorkerDetached', () => {
  const calls = []
  const engine = {
    workerSessionOwner: () => undefined, onSessionStatus: () => calls.push('status'), onSessionDecision: () => calls.push('decision'),
    onWorkerState: (...a) => calls.push(['state', ...a]), onWorkerRows: (...a) => calls.push(['rows', ...a]), onWorkerDetached: (...a) => calls.push(['detached', ...a])
  }
  routeWorkerEvent(engine, { type: 'worker.rows', projectId: 'p1', workerId: 'wk1' })
  routeWorkerEvent(engine, { type: 'worker.detached', projectId: 'p1', workerId: 'wk1' })
  assert.deepEqual(calls, [['rows', 'p1', 'wk1'], ['detached', 'p1', 'wk1']])
})

test('a reconnect via connected-without-snapshot diffs the snapshot against the pre-offline baseline, then online', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }], { offline: true })])
  s.watch.seen('p1', [view([], { project: null })])
  assert.deepEqual(s.take().map((e) => [e.type, e.offline]), [['worker.state', true]])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.to ?? e.offline]), [['session.status', 'done'], ['worker.state', false]])
})

test('a pty dropped on the worker (unload, suspend, restart without resume) is session.stopped, before any status event', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ki', status: 'idle', ptyId: 'p1' }, { id: 'kb', status: 'working', ptyId: 'p2' }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'ki', status: 'idle' }, { id: 'kb', status: 'idle' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId, e.to]), [['session.stopped', 'ki', undefined], ['session.stopped', 'kb', undefined], ['session.status', 'kb', 'idle']])
})

test('a pty dropped as the session exits is the exited status alone; a pty started is nothing', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working', ptyId: 'p1' }, { id: 'k2', status: 'idle' }])])
  s.take()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'exited' }, { id: 'k2', status: 'idle', ptyId: 'p3' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId, e.to]), [['session.status', 'ks', 'exited']])
})

test('with the ownership index: a session the index gives to another worker (or to none) is left out of the diff', () => {
  const s = setup()
  const index = { worktrees: new Map(), sessions: new Map([['k1', 'wk1'], ['kb', 'wk2']]) }
  s.watch.seen('p1', [view([{ id: 'k1', status: 'idle' }, { id: 'kb', status: 'idle' }, { id: 'home1', status: 'idle' }])], index)
  s.take()
  s.watch.seen('p1', [view([{ id: 'k1', status: 'working' }, { id: 'kb', status: 'working' }, { id: 'home1', status: 'exited' }])], index)
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId, e.to]), [['session.status', 'k1', 'working']])
})

test('a worker gone from the views is worker.detached after its sessions close, with no sessions too (offline or before a snapshot)', () => {
  const s = setup()
  s.watch.seen('p1', [view([])])
  s.take()
  s.watch.seen('p1', [])
  assert.deepEqual(s.take(), [{ type: 'worker.detached', projectId: 'p1', workerId: 'wk1' }])
  s.watch.seen('p1', [view([], { offline: true })])
  s.take()
  s.watch.seen('p1', [])
  assert.deepEqual(s.take(), [{ type: 'worker.detached', projectId: 'p1', workerId: 'wk1' }], 'detached while offline')
  s.watch.seen('p1', [view([], { project: null })])
  s.watch.seen('p1', [])
  assert.deepEqual(s.take(), [{ type: 'worker.detached', projectId: 'p1', workerId: 'wk1' }], 'detached before its first snapshot')
})
