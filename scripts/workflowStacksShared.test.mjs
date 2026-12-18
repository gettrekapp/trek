// scripts/workflowStacksShared.test.mjs — stack slots: the shared words and checks (src/shared/stacks.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_STACK_LIMIT, stackSlotFree, stackUsageText } from '../src/shared/stacks.ts'
import { shownRunStatus, stackLines } from '../src/shared/workflows/runs.ts'
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { welcomeCapabilities } from '../server/src/capabilities.ts'
import { applySettingsPatch } from '../server/src/projects/settings.ts'
import { NODE_DEFS } from '../src/shared/workflows/registry.ts'
import { STEP_DOCS } from '../src/shared/workflows/stepDocs.ts'

test('a slot is free under the limit, always without one', () => {
  assert.equal(stackSlotFree({ running: 2, max: 3 }), true)
  assert.equal(stackSlotFree({ running: 3, max: 3 }), false)
  assert.equal(stackSlotFree({ running: 9, max: null }), true)
  assert.equal(MAX_STACK_LIMIT, 50)
})

test('usage in words', () => {
  assert.equal(stackUsageText({ running: 3, max: 3 }), '3 of 3 running')
  assert.equal(stackUsageText({ running: 1, max: null }), '1 running')
})

test('stackLimit is listed, but not on Windows', () => {
  assert.ok(welcomeCapabilities(false, false, false, [], 'darwin').includes(CAPABILITY.stackLimit))
  assert.ok(!welcomeCapabilities(false, false, false, [], 'win32').includes(CAPABILITY.stackLimit))
})

test('maxRunningStacks is a whole number from 1 to 50; null clears it', () => {
  assert.equal(applySettingsPatch({}, { maxRunningStacks: 3 }).maxRunningStacks, 3)
  assert.equal(applySettingsPatch({ maxRunningStacks: 3 }, { maxRunningStacks: null }).maxRunningStacks, undefined)
  for (const bad of [0, 51, 2.5, '3', true]) {
    assert.throws(() => applySettingsPatch({}, { maxRunningStacks: bad }), /maxRunningStacks must be a whole number from 1 to 50/)
  }
})

test('Start stack and Stop stack: worktree steps with side effects; Start stack waits', () => {
  const start = NODE_DEFS['action.startStack']
  assert.equal(start.label, 'Start stack')
  assert.equal(start.needsWorktree, true)
  assert.equal(start.sideEffects, true)
  assert.equal(start.waits({}), true)
  assert.deepEqual(Object.keys(start.outputs({})), ['slug', 'port', 'appUrl', 'apiUrl', 'state', 'started'])
  assert.deepEqual(start.check({ timeoutMinutes: 0 }).map((p) => p.field), ['timeoutMinutes'])
  assert.deepEqual(start.check({ runningTimeoutMinutes: 999 }).map((p) => p.field), ['runningTimeoutMinutes'])
  assert.deepEqual(start.check({ starter: 'yes' }).map((p) => p.field), ['starter'])
  assert.deepEqual(start.check({}), [])
  const stop = NODE_DEFS['action.stopStack']
  assert.equal(stop.label, 'Stop stack')
  assert.equal(stop.needsWorktree, true)
  assert.deepEqual(Object.keys(stop.outputs({})), ['wasRunning'])
  assert.ok(STEP_DOCS['action.startStack'].summary.includes('slot'))
})

test('a stackSlot wait shows as Waiting, with its place, and the usage when the server said it', () => {
  const run = { status: 'waiting', wait: { kind: 'stackSlot', queuedAt: 1, timeoutAt: 2, position: 2, running: 3, max: 3 } }
  assert.equal(shownRunStatus(run), 'waiting')
  assert.deepEqual(stackLines(run), ['Waiting for a dev stack slot (2nd in line · 3 of 3 running)'])
  assert.deepEqual(stackLines({ status: 'waiting', wait: { kind: 'stackSlot', queuedAt: 1, timeoutAt: 2 } }), ['Waiting for a dev stack slot'])
})

test('a run with stacks says it will stop them, or is stopping them once ended', () => {
  const s = [{ worktreeId: 'wt1', branch: 'x', at: 1 }]
  assert.deepEqual(stackLines({ status: 'running', stacks: s }), ['Stops the dev stack of x when it ends'])
  assert.deepEqual(stackLines({ status: 'running', stacks: [...s, { worktreeId: 'wt2', branch: 'y', at: 1 }] }), ['Stops 2 dev stacks when it ends'])
  assert.deepEqual(stackLines({ status: 'failed', stacks: s }), ['Stopping the dev stack of x…'])
  assert.deepEqual(stackLines({ status: 'succeeded' }), [])
})

test('workflowRun.get says a stackSlot wait\'s place and the usage the queue last saw, without storing them', async () => {
  const { workflowHandlers } = await import('../server/src/workflows/workflowHandlers.ts')
  const mk = (id, queuedAt) => ({ id, projectId: 'p1', status: 'waiting', wait: { kind: 'stackSlot', queuedAt, timeoutAt: 99 } })
  const [a, b] = [mk('r1', 1), mk('r2', 2)]
  const all = [a, b]
  const ctx = {
    projects: { require: () => ({}) },
    workflows: { stackUsage: (p) => (p === 'p1' ? { running: 3, max: 3 } : undefined) },
    workflowRuns: { get: (_p, id) => structuredClone(all.find((r) => r.id === id)), active: () => all }
  }
  const got = workflowHandlers['workflowRun.get']({ projectId: 'p1', runId: 'r2' }, ctx)
  assert.deepEqual(got.run.wait, { kind: 'stackSlot', queuedAt: 2, timeoutAt: 99, position: 2, running: 3, max: 3 })
  assert.equal(b.wait.position, undefined)
})

test('stackLines: no limit, a slot wait on a run that is not waiting, a queued run with stacks', () => {
  assert.deepEqual(
    stackLines({ status: 'waiting', wait: { kind: 'stackSlot', queuedAt: 1, timeoutAt: 2, position: 2, running: 3, max: null } }),
    ['Waiting for a dev stack slot (2nd in line · 3 running)']
  )
  assert.deepEqual(stackLines({ status: 'running', wait: { kind: 'stackSlot', queuedAt: 1, timeoutAt: 2, position: 1 } }), [])
  assert.deepEqual(stackLines({ status: 'queued', stacks: [{ worktreeId: 'wt1', branch: 'x', at: 1 }] }), ['Stops the dev stack of x when it ends'])
})

test('workflowRun.get: no usage seen leaves running and max out; a primary wait gets a position only', async () => {
  const { workflowHandlers } = await import('../server/src/workflows/workflowHandlers.ts')
  const stackRun = { id: 'r1', projectId: 'p1', status: 'waiting', wait: { kind: 'stackSlot', queuedAt: 1, timeoutAt: 99 } }
  const primaryRun = { id: 'r2', projectId: 'p1', status: 'waiting', wait: { kind: 'primary', repositoryId: 'a', queuedAt: 1, timeoutAt: 99 } }
  const all = [stackRun, primaryRun]
  const ctx = {
    projects: { require: () => ({}) },
    workflows: { stackUsage: () => undefined, blockedOf: () => undefined },
    workflowRuns: { get: (_p, id) => structuredClone(all.find((r) => r.id === id)), active: () => all }
  }
  const a = workflowHandlers['workflowRun.get']({ projectId: 'p1', runId: 'r1' }, ctx)
  assert.deepEqual(a.run.wait, { kind: 'stackSlot', queuedAt: 1, timeoutAt: 99, position: 1 })
  const b = workflowHandlers['workflowRun.get']({ projectId: 'p1', runId: 'r2' }, ctx)
  assert.deepEqual(b.run.wait, { kind: 'primary', repositoryId: 'a', queuedAt: 1, timeoutAt: 99, position: 1 })
})
