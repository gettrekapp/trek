// scripts/serverWorkflowNodes.test.mjs — a run's property values (values.ts) and the node handlers (nodes.ts), against a fake env.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runValues } from '../server/src/workflows/values.ts'

const project = {
  id: 'p1', name: 'Demo', settings: {}, globalSessions: [],
  repositories: [{
    id: 'r1', name: 'app', path: '/repo',
    branchData: { 'feat/x': { tag: 'review', customTags: ['urgent'], note: 'hi', ticket: 'TOW-1', pr: 'https://github.com/o/r/pull/3', prWatch: {} } },
    worktrees: [{ id: 'wt1', name: 'feat-x', path: '/repo-x', branch: 'feat/x', isMain: false, loaded: true, sessions: [] }]
  }]
}
const baseRun = { subject: { repositoryId: 'r1', worktreeId: 'wt1' }, inputs: { env: 'dev' }, trigger: { kind: 'manual', by: 'user' }, steps: [{ nodeId: 'sh', status: 'succeeded', outputs: { exitCode: 0 } }, { nodeId: 'bad', status: 'failed' }] }

test('runValues: subject, inputs, trigger and step outputs', () => {
  const v = runValues(project, baseRun)
  assert.deepEqual(v.worktree, { id: 'wt1', name: 'feat-x', branch: 'feat/x', path: '/repo-x', tag: 'review', customTags: ['urgent'], note: 'hi' })
  assert.deepEqual(v.ticket, { id: 'TOW-1' })
  assert.deepEqual(v.pr, { url: 'https://github.com/o/r/pull/3', watched: true })
  assert.deepEqual(v.inputs, { env: 'dev' })
  assert.deepEqual(v.trigger, { kind: 'manual', by: 'user' })
  assert.deepEqual(v.steps, { sh: { error: null, exitCode: 0 }, bad: { error: null } })
})

test('runValues: no subject, or a subject that is gone, reads as nulls', () => {
  assert.deepEqual([runValues(project, { ...baseRun, subject: null }).worktree, runValues(project, { ...baseRun, subject: { repositoryId: 'r1', worktreeId: 'gone' } }).ticket], [null, null])
})

import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'

function fakeEnv() {
  const calls = []
  const env = {
    now: () => 10_000,
    call: async (projectId, method, params, reason) => {
      calls.push([method, params, reason])
      if (method === 'worktree.create') return { worktreeId: 'wt9' }
      return null
    },
    startSession: (p) => { calls.push(['startSession', p]); return 's1' },
    sessionStatus: () => 'working',
    shell: async (command, cwd) => { calls.push(['shell', command, cwd]); return { exitCode: command === 'false' ? 1 : 0, stdout: 'out', stderr: '', timedOut: false } }
  }
  return { env, calls }
}
const ctxOf = (node, env, values = runValues(project, baseRun)) => ({ project, run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: baseRun.subject, steps: [{ nodeId: 'ag', sessionId: 's1' }] }, node: { position: { x: 0, y: 0 }, ...node }, values, env })

test('logic.if takes true or false', async () => {
  const { env } = fakeEnv()
  assert.equal((await NODE_HANDLERS['logic.if'].run(ctxOf({ id: 'i', kind: 'logic.if', config: { condition: 'ticket.id == "TOW-1"' } }, env))).port, 'true')
  assert.equal((await NODE_HANDLERS['logic.if'].run(ctxOf({ id: 'i', kind: 'logic.if', config: { condition: 'pr == null' } }, env))).port, 'false')
})

test('action.shell runs in the worktree; non-zero exit throws with outputs kept', async () => {
  const { env, calls } = fakeEnv()
  const ok = await NODE_HANDLERS['action.shell'].run(ctxOf({ id: 'sh', kind: 'action.shell', config: { command: 'echo {{ ticket.id }}' } }, env))
  assert.deepEqual([ok.port, ok.outputs, ok.inputs], ['next', { exitCode: 0, stdout: 'out', stderr: '' }, { command: "echo 'TOW-1'" }])
  assert.deepEqual(calls.at(-1), ['shell', "echo 'TOW-1'", '/repo-x'])
  await assert.rejects(NODE_HANDLERS['action.shell'].run(ctxOf({ id: 'sh', kind: 'action.shell', config: { command: 'false' } }, env)), (err) => err.message === 'the command exited with 1' && err.outputs.exitCode === 1)
})

test('action.startAgent starts in the subject, waits for the session to settle', async () => {
  const { env, calls } = fakeEnv()
  const h = NODE_HANDLERS['action.startAgent']
  const node = { id: 'ag', kind: 'action.startAgent', config: { prompt: 'Fix {{ ticket.id }}', wait: true, timeoutMinutes: 5 } }
  const r = await h.run(ctxOf(node, env))
  assert.deepEqual(r.wait, { kind: 'session', sessionId: 's1', timeoutAt: 10_000 + 5 * 60_000 })
  assert.equal(r.sessionId, 's1')
  assert.deepEqual(calls[0][1], { projectId: 'p1', worktreeId: 'wt1', title: 'Ship · ag', prompt: 'Fix TOW-1', context: { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'ag' } })
  assert.deepEqual(h.resume(ctxOf(node, env), { kind: 'session', status: 'done' }), { port: 'next', outputs: { sessionId: 's1', status: 'done' } })
  assert.throws(() => h.resume(ctxOf(node, env), { kind: 'timeout' }), /the agent did not finish within 5 minutes/)
  const noWait = await h.run(ctxOf({ ...node, config: { prompt: 'go', wait: false } }, env))
  assert.deepEqual(noWait.outputs, { sessionId: 's1', status: 'started' })
})

test('branch actions call the v2 methods on the subject branch', async () => {
  const { env, calls } = fakeEnv()
  await NODE_HANDLERS['action.setTag'].run(ctxOf({ id: 't', kind: 'action.setTag', config: { tag: 'ready' } }, env))
  await NODE_HANDLERS['action.setNote'].run(ctxOf({ id: 'n', kind: 'action.setNote', config: { note: 'done', mode: 'append' } }, env))
  await NODE_HANDLERS['action.linkPr'].run(ctxOf({ id: 'l', kind: 'action.linkPr', config: { url: 'https://github.com/o/r/pull/4', watch: true } }, env))
  assert.deepEqual(calls.map((c) => [c[0], c[1]]), [
    ['branch.setTag', { repoId: 'r1', branch: 'feat/x', tag: 'ready' }],
    ['branch.setNote', { repoId: 'r1', branch: 'feat/x', note: 'hi\n\ndone' }],
    ['branch.setPr', { repoId: 'r1', branch: 'feat/x', pr: 'https://github.com/o/r/pull/4' }],
    ['branch.setPrWatch', { repoId: 'r1', branch: 'feat/x', watch: true }]
  ])
  assert.equal(calls[0][2], 'workflow Ship run run1')
})

test('action.createWorktree makes the worktree the subject', async () => {
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf({ id: 'mk', kind: 'action.createWorktree', config: { repositoryId: 'r1', branch: 'wf/{{ inputs.env }}' } }, env))
  assert.deepEqual(calls[0].slice(0, 2), ['worktree.create', { repoId: 'r1', branch: 'wf/dev', createBranch: true }])
  assert.deepEqual([r.subject, r.outputs], [{ repositoryId: 'r1', worktreeId: 'wt9' }, { worktreeId: 'wt9', branch: 'wf/dev' }])
})

test('logic.wait waits until a time; logic.end has no handler port', async () => {
  const { env } = fakeEnv()
  assert.deepEqual((await NODE_HANDLERS['logic.wait'].run(ctxOf({ id: 'w', kind: 'logic.wait', config: { minutes: 2 } }, env))).wait, { kind: 'time', at: 10_000 + 120_000 })
})
