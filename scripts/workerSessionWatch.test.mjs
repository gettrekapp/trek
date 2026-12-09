// scripts/workerSessionWatch.test.mjs — 2c-1: home's diff of each worker's mirrored sessions
import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkerSessionWatch } from '../server/src/workers/sessionWatch.ts'

const projectOf = (sessions) => ({ id: 'wp', name: 'P', settings: {}, globalSessions: [], repositories: [{ id: 'wr', name: 'app', path: '/a', worktrees: [{ id: 'kw', name: 'k', path: '/k', branch: 'b', isMain: false, loaded: true, sessions }] }] })
const view = (sessions, { offline = false, workerId = 'wk1', project } = {}) => ({ workerId, name: 'mac-mini', index: 1, project: project === undefined ? projectOf(sessions) : project, offline, repoMap: {}, status: { state: offline ? 'offline' : 'connected' } })
const setup = () => {
  const events = []
  const watch = new WorkerSessionWatch((e) => events.push(e))
  return { events, watch, take: () => events.splice(0) }
}

test('the first snapshot is the baseline: nothing emitted; a later status change is session.status from → to', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'idle' }])])
  assert.deepEqual(s.take(), [])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [{ type: 'session.status', projectId: 'p1', workerId: 'wk1', sessionId: 'ks', worktreeId: 'kw', from: 'idle', to: 'working' }])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [], 'no change, no event')
})

test('a session new since the last snapshot starts from idle (as the manager starts one)', () => {
  const s = setup()
  s.watch.seen('p1', [view([])])
  s.watch.seen('p1', [view([{ id: 'k1', status: 'working' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.from, e.to]), [['session.status', 'idle', 'working']])
})

test('decisions: asked; cleared while busy is answered; cleared while not busy is dismissed; status comes first', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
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
  s.watch.seen('p1', [view([{ id: 'k2', status: 'idle' }])])
  assert.deepEqual(s.take(), [{ type: 'session.closed', projectId: 'p1', workerId: 'wk1', sessionId: 'ks', worktreeId: 'kw' }])
})

test('offline: worker.state offline once, nothing while down; reconnect diffs against the last snapshot, then online', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }, { id: 'k2', status: 'working' }])])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }], { offline: true })])
  s.watch.seen('p1', [view([], { offline: true })])
  assert.deepEqual(s.take(), [{ type: 'worker.state', projectId: 'p1', workerId: 'wk1', offline: true }])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'done' }])])
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId ?? e.offline]), [['session.status', 'ks'], ['session.closed', 'k2'], ['worker.state', false]])
})

test('no snapshot yet (project null) is no baseline; a worker gone from the views is session.closed for each of its sessions', () => {
  const s = setup()
  s.watch.seen('p1', [view([], { project: null })])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [], 'the first real snapshot is the baseline')
  s.watch.seen('p1', [])
  assert.deepEqual(s.take().map((e) => [e.type, e.sessionId]), [['session.closed', 'ks']])
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  assert.deepEqual(s.take(), [], 'attached again: a new baseline')
})

test('forget drops a project silently (shutdown or delete: no closed events)', () => {
  const s = setup()
  s.watch.seen('p1', [view([{ id: 'ks', status: 'working' }])])
  s.watch.forget('p1')
  s.watch.seen('p1', [])
  assert.deepEqual(s.take(), [])
})
