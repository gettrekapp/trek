// scripts/serverWorkflowStacks.test.mjs — stack slots: Start stack / Stop stack (fake env, no docker) and, below, the engine's
// stackSlot queue, the run's stacks and their stop when it ends
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'

const row = (id, branch) => ({ id, name: branch, path: `/${id}`, branch, isMain: false, loaded: true, sessions: [] })
const PROJECT = { id: 'p1', name: 'Demo', globalSessions: [], settings: {}, repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [row('wt1', 'x'), row('nostack', 'n')] }] }

/** The fake machine: worktreeId → 'stopped' | 'starting' | 'running' | 'stopping'; `usage` what stack.usage answers */
function fakeStacks() {
  const m = { state: {}, calls: [], usage: { running: 0, max: 1 }, upTo: 'running', downCode: 0, onSleep: null, clock: 1000 }
  const status = (id) => {
    const s = m.state[id] ?? 'stopped'
    return { available: id !== 'nostack', slug: id, port: 4100, containers: s === 'running' ? 1 : 0, upRunning: s === 'starting' || s === 'running', stopping: s === 'stopping', hasAdmin: false, created: true }
  }
  m.env = {
    now: () => m.clock,
    sleep: async () => { m.clock += 3000; m.onSleep?.() },
    call: async (_p, method, params) => {
      m.calls.push(method)
      if (method === 'stack.status') return status(params.worktreeId)
      if (method === 'stack.up') { m.state[params.worktreeId] = m.upTo; return null }
      if (method === 'stack.down') { m.state[params.worktreeId] = 'stopped'; return m.downCode }
      if (method === 'stack.usage') return m.usage
      return null
    }
  }
  return m
}
/** A StackSlots that records what the handler asked */
function fakeSlots(claims = true) {
  const s = { log: [], claim: (q) => (s.log.push(['claim', q]), claims), record: (x) => s.log.push(['record', x.worktreeId]), release: () => s.log.push(['release']), forget: (id) => s.log.push(['forget', id]) }
  return s
}
const ctxFor = (m, config = {}, extra = {}) => ({
  project: PROJECT, run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: { repositoryId: 'r1', worktreeId: 'wt1' }, steps: [] },
  node: { id: 'stack1', kind: 'action.startStack', position: { x: 0, y: 0 }, config }, values: {}, env: m.env, signal: new AbortController().signal, ...extra
})

test('Start stack: a free slot starts the stack, records it, releases the turn and waits until running', async () => {
  const m = fakeStacks()
  m.upTo = 'starting'
  m.onSleep = () => { m.state.wt1 = 'running' }
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks }))
  assert.equal(r.port, 'next')
  assert.deepEqual(r.outputs, { slug: 'wt1', port: 4100, appUrl: 'http://wt1.localhost:4100', apiUrl: 'http://localhost:4101', state: 'running', started: true })
  assert.deepEqual(stacks.log.map((e) => e[0]), ['claim', 'record', 'release'])
  assert.deepEqual(m.calls, ['stack.status', 'stack.usage', 'stack.up', 'stack.status', 'stack.status'])
})

test('Start stack: no free slot waits (stackSlot, queued at the step start, default 60 min)', async () => {
  const m = fakeStacks()
  m.usage = { running: 1, max: 1 }
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks: fakeSlots() }))
  assert.deepEqual(r.wait, { kind: 'stackSlot', queuedAt: 1000, timeoutAt: 1000 + 60 * 60_000 })
  assert.ok(!m.calls.includes('stack.up'))
})

test('Start stack: not its turn waits without looking', async () => {
  const m = fakeStacks()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, { timeoutMinutes: 5 }, { stacks: fakeSlots(false) }))
  assert.equal(r.wait.kind, 'stackSlot')
  assert.equal(r.wait.timeoutAt, 1000 + 5 * 60_000)
  assert.deepEqual(m.calls, ['stack.status'])
})

test('Start stack: a stack already up succeeds at once, started false, nothing recorded', async () => {
  const m = fakeStacks()
  m.state.wt1 = 'running'
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks }))
  assert.equal(r.outputs.started, false)
  assert.deepEqual(stacks.log, [])
})

test('Start stack: keepRunning starts it without recording it; waitUntilRunning false goes on while starting', async () => {
  const m = fakeStacks()
  m.upTo = 'starting'
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, { keepRunning: true, waitUntilRunning: false }, { stacks }))
  assert.equal(r.outputs.state, 'starting')
  assert.deepEqual(stacks.log.map((e) => e[0]), ['claim', 'release'])
})

test('Start stack: fails without stack.sh, while stopping, when up ends without containers, after its running limit, without slots', async () => {
  const m = fakeStacks()
  await assert.rejects(NODE_HANDLERS['action.startStack'].run({ ...ctxFor(m, {}, { stacks: fakeSlots() }), run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: { repositoryId: 'r1', worktreeId: 'nostack' }, steps: [] } }), /no docker\/stack\/stack.sh/)
  m.state.wt1 = 'stopping'
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks: fakeSlots() })), /is stopping/)
  m.state.wt1 = 'stopped'
  m.upTo = 'starting'
  m.onSleep = () => { m.state.wt1 = 'stopped' }
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks: fakeSlots() })), /stopped before it was running/)
  m.state.wt1 = 'stopped'
  m.onSleep = null
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, { runningTimeoutMinutes: 1 }, { stacks: fakeSlots() })), /wasn't running within 1 minute/)
  m.state.wt1 = 'stopped'
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, {})), /can't start dev stacks from a workflow/)
})

test('Start stack: its time limit fails it', () => {
  assert.throws(() => NODE_HANDLERS['action.startStack'].resume(ctxFor(fakeStacks(), { timeoutMinutes: 2 }), { kind: 'timeout' }), /no dev stack slot was free within 2 minutes/)
})

test('Stop stack: stops a running stack and forgets it; a stopped one succeeds; a non-zero exit fails', async () => {
  const m = fakeStacks()
  m.state.wt1 = 'running'
  const stacks = fakeSlots()
  const stop = (extra) => NODE_HANDLERS['action.stopStack'].run({ ...ctxFor(m, {}, extra), node: { id: 'stop1', kind: 'action.stopStack', position: { x: 0, y: 0 }, config: {} } })
  assert.deepEqual((await stop({ stacks })).outputs, { wasRunning: true })
  assert.deepEqual(stacks.log, [['forget', 'wt1']])
  assert.deepEqual((await stop({ stacks })).outputs, { wasRunning: false })
  m.state.wt1 = 'running'
  m.downCode = 3
  await assert.rejects(stop({ stacks }), /stack.sh down exited with code 3/)
})
