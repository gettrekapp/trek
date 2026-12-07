// scripts/serverWorkflowSubruns.test.mjs — Run workflow: the handler (fake context), then the engine (Task 3)
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_HANDLERS, StepError } from '../server/src/workflows/nodes.ts'

const h = NODE_HANDLERS['action.runWorkflow']
const target = { id: 'w2', name: 'Review', enabled: true, inputs: [{ key: 'focus', label: 'Focus', type: 'string', required: true }], nodes: [], edges: [] }
const ctxOf = (config, over = {}) => {
  const started = []
  const ctx = {
    project: { id: 'p1', workflows: [target] },
    run: { id: 'r1', workflowId: 'w1', workflowName: 'Triage', subject: null, steps: [] },
    node: { id: 'run1', kind: 'action.runWorkflow', config },
    values: { worktree: { branch: 'x' } },
    env: { now: () => 1000 },
    subruns: { start: (workflowId, inputs) => { started.push([workflowId, inputs]); return { id: 'child1', status: over.childStatus ?? 'running' } } },
    ...over.ctx
  }
  return { ctx, started }
}

test('Run workflow without wait: starts the child with rendered inputs and goes on', async () => {
  const { ctx, started } = ctxOf({ workflowId: 'w2', inputs: { focus: 'on {{ worktree.branch }}' } })
  const r = await h.run(ctx)
  assert.deepEqual(started, [['w2', { focus: 'on x' }]])
  assert.deepEqual(r, { port: 'next', inputs: { workflowId: 'w2', workflowName: 'Review', inputs: { focus: 'on x' } }, outputs: { runId: 'child1', status: 'started', error: null } })
})

test('a queued child reads queued', async () => {
  const { ctx } = ctxOf({ workflowId: 'w2', inputs: { focus: 'a' } }, { childStatus: 'queued' })
  assert.equal((await h.run(ctx)).outputs.status, 'queued')
})

test('with wait: a run wait with its time limit', async () => {
  const { ctx } = ctxOf({ workflowId: 'w2', inputs: { focus: 'a' }, wait: true, timeoutMinutes: 5 })
  const r = await h.run(ctx)
  assert.deepEqual(r.wait, { kind: 'run', runId: 'child1', timeoutAt: 1000 + 5 * 60_000 })
  assert.deepEqual(r.outputs, { runId: 'child1', status: 'started', error: null })
})

test('refusals fail the step', async () => {
  await assert.rejects(h.run(ctxOf({ workflowId: 'gone' }).ctx), /the workflow it starts isn't in this project any more/)
  const held = ctxOf({ workflowId: 'w2', wait: true }, { ctx: { run: { id: 'r1', workflowId: 'w1', workflowName: 'Triage', subject: null, steps: [], primary: { repositoryId: 'r', branch: 'b' } } } }).ctx
  await assert.rejects(h.run(held), /Return from primary first/)
  const throwing = ctxOf({ workflowId: 'w2', inputs: { focus: 'a' } }).ctx
  throwing.subruns = { start: () => { throw new Error('Review is already running on this worktree') } }
  await assert.rejects(h.run(throwing), (e) => e instanceof StepError && e.message === "couldn't start Review: Review is already running on this worktree")
})

test('resume: the child ended (any way) → next with its status; gone or timed out → the step fails', () => {
  const steps = [{ nodeId: 'run1', outputs: { runId: 'child1', status: 'started', error: null } }]
  const { ctx } = ctxOf({ workflowId: 'w2', wait: true, timeoutMinutes: 2 }, { ctx: { run: { id: 'r1', workflowId: 'w1', workflowName: 'Triage', subject: null, steps } } })
  assert.deepEqual(h.resume(ctx, { kind: 'run', status: 'failed', error: 's1: boom' }), { port: 'next', outputs: { runId: 'child1', status: 'failed', error: 's1: boom' } })
  assert.deepEqual(h.resume(ctx, { kind: 'run', status: 'succeeded' }), { port: 'next', outputs: { runId: 'child1', status: 'succeeded', error: null } })
  assert.throws(() => h.resume(ctx, { kind: 'timeout' }), (e) => e.message === "the workflow run didn't finish within 2 minutes" && e.outputs.status === 'timedOut')
  assert.throws(() => h.resume(ctx, { kind: 'run', status: 'gone' }), /the workflow run it started is gone/)
})
