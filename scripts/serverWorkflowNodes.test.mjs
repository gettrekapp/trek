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
    sessionStatus: () => ({ status: 'working', running: true }),
    parseTicket: (projectId, text) => text.replace(/^.*\/browse\//, ''),
    pullRequestUrl: (projectId, repoId, text) => (/^\d+$/.test(text) ? `https://github.com/o/r/pull/${text}` : text),
    shell: async (command, cwd, timeoutMs, shellEnv) => { calls.push(['shell', command, cwd, shellEnv]); return { exitCode: command === 'false' ? 1 : 0, stdout: 'out', stderr: '', timedOut: command === 'slow' } }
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
  assert.deepEqual([ok.port, ok.outputs, ok.inputs], ['next', { exitCode: 0, stdout: 'out', stderr: '' }, { command: 'echo "${TREK_WF_1}"' }])
  assert.deepEqual(calls.at(-1), ['shell', 'echo "${TREK_WF_1}"', '/repo-x', { TREK_WF_1: 'TOW-1' }])
  await assert.rejects(NODE_HANDLERS['action.shell'].run(ctxOf({ id: 'sh', kind: 'action.shell', config: { command: 'false' } }, env)), (err) => err.message === 'the command exited with 1' && err.outputs.exitCode === 1)
})

test('action.startAgent starts in the subject, waits for the session to settle', async () => {
  const { env, calls } = fakeEnv()
  const h = NODE_HANDLERS['action.startAgent']
  const node = { id: 'ag', kind: 'action.startAgent', config: { prompt: 'Fix {{ ticket.id }}', wait: true, timeoutMinutes: 5 } }
  const r = await h.run(ctxOf(node, env))
  assert.deepEqual(r.wait, { kind: 'session', sessionId: 's1', timeoutAt: 10_000 + 5 * 60_000 })
  assert.equal(r.sessionId, 's1')
  assert.deepEqual(calls[0][1], { projectId: 'p1', worktreeId: 'wt1', title: 'Ship · ag', prompt: 'Fix TOW-1', context: { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'ag' }, reason: 'workflow Ship run run1' })
  assert.deepEqual(h.resume(ctxOf(node, env), { kind: 'session', status: 'done' }), { port: 'next', outputs: { sessionId: 's1', status: 'done' } })
  assert.throws(() => h.resume(ctxOf(node, env), { kind: 'timeout' }), /the agent did not finish within 5 minutes/)
  const noWait = await h.run(ctxOf({ ...node, config: { prompt: 'go', wait: false } }, env))
  assert.deepEqual(noWait.outputs, { sessionId: 's1', status: 'started' })
})

test('action.startAgent: a rendered title has its newlines and tabs collapsed to single spaces', async () => {
  const { env, calls } = fakeEnv()
  const node = { id: 'ag', kind: 'action.startAgent', config: { prompt: 'go', title: ' Fix\n\t{{ ticket.id }} \r\n now\t' } }
  await NODE_HANDLERS['action.startAgent'].run(ctxOf(node, env))
  assert.equal(calls[0][1].title, 'Fix TOW-1 now')
})

test('branch actions call the v2 methods on the subject branch', async () => {
  const { env, calls } = fakeEnv()
  await NODE_HANDLERS['action.setTag'].run(ctxOf({ id: 't', kind: 'action.setTag', config: { tag: 'ready' } }, env))
  await NODE_HANDLERS['action.setNote'].run(ctxOf({ id: 'n', kind: 'action.setNote', config: { note: 'done', mode: 'append' } }, env))
  await NODE_HANDLERS['action.linkPr'].run(ctxOf({ id: 'l', kind: 'action.linkPr', config: { url: 'https://github.com/o/r/pull/4', watch: true } }, env))
  assert.deepEqual(calls.map((c) => [c[0], c[1]]), [
    ['branch.setTag', { repoId: 'r1', branch: 'feat/x', tag: 'ready' }],
    ['branch.setNote', { repoId: 'r1', branch: 'feat/x', note: 'hi\n\ndone', expected: 'hi' }],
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

const run = (node, env, over = {}) => NODE_HANDLERS[node.kind].run({ ...ctxOf(node, env), ...over })
const noSubject = (node, env) => ({ ...ctxOf(node, env), run: { ...ctxOf(node, env).run, subject: null } })
const goneSubject = (node, env) => ({ ...ctxOf(node, env), run: { ...ctxOf(node, env).run, subject: { repositoryId: 'r1', worktreeId: 'gone' } } })

test('shell: a timeout keeps outputs; needs only the worktree, not a branch', async () => {
  const { env } = fakeEnv()
  await assert.rejects(run({ id: 'sh', kind: 'action.shell', config: { command: 'slow', timeoutMinutes: 2 } }, env), (e) => /did not finish within 2 minutes/.test(e.message) && e.outputs.exitCode === 0)
  const detached = structuredClone(project)
  detached.repositories[0].worktrees[0].branch = null
  const node = { id: 'sh', kind: 'action.shell', config: { command: 'echo hi' } }
  const r = await NODE_HANDLERS['action.shell'].run({ ...ctxOf(node, env), project: detached })
  assert.equal(r.port, 'next')
})

test('branch actions with no subject throw a StepError', async () => {
  const { env } = fakeEnv()
  await assert.rejects(NODE_HANDLERS['action.setTag'].run(noSubject({ id: 't', kind: 'action.setTag', config: { tag: 'x' } }, env)), /this run has no worktree/)
  await assert.rejects(NODE_HANDLERS['action.shell'].run(noSubject({ id: 's', kind: 'action.shell', config: { command: 'x' } }, env)), /this run has no worktree/)
})

test('startAgent: a gone worktree fails, a null subject is Global, a custom title is rendered and cut by code points', async () => {
  const { env, calls } = fakeEnv()
  const node = { id: 'ag', kind: 'action.startAgent', config: { prompt: 'go', wait: false } }
  await assert.rejects(NODE_HANDLERS['action.startAgent'].run(goneSubject(node, env)), /this run's worktree is gone/)
  await NODE_HANDLERS['action.startAgent'].run(noSubject(node, env))
  assert.equal(calls.at(-1)[1].worktreeId, null)
  await NODE_HANDLERS['action.startAgent'].run(ctxOf({ ...node, config: { prompt: 'go', title: 'Fix {{ ticket.id }}' } }, env))
  assert.equal(calls.at(-1)[1].title, 'Fix TOW-1')
  await NODE_HANDLERS['action.startAgent'].run(ctxOf({ ...node, config: { prompt: 'go', title: '😀'.repeat(100) } }, env))
  assert.equal(Array.from(calls.at(-1)[1].title).length, 80)
  assert.ok(!calls.at(-1)[1].title.includes('\ud83d�'))
})

test('startAgent resume: timeout keeps the session id; no session id is an error', () => {
  const { env } = fakeEnv()
  const node = { id: 'ag', kind: 'action.startAgent', config: { prompt: 'go', wait: true, timeoutMinutes: 5 } }
  assert.throws(() => NODE_HANDLERS['action.startAgent'].resume(ctxOf(node, env), { kind: 'timeout' }), (e) => e.outputs.sessionId === 's1' && e.outputs.status === 'timeout')
  const bare = { ...ctxOf(node, env), run: { ...ctxOf(node, env).run, steps: [] } }
  assert.throws(() => NODE_HANDLERS['action.startAgent'].resume(bare, { kind: 'session', status: 'done' }), /this step started no session/)
})

test('sendPrompt: no wait, wait (needs the session busy first), missing from session', async () => {
  const { env, calls } = fakeEnv()
  const h = NODE_HANDLERS['action.sendPrompt']
  const node = { id: 'sp', kind: 'action.sendPrompt', config: { from: 'ag', prompt: 'more {{ ticket.id }}', wait: false } }
  const r = await h.run(ctxOf(node, env))
  assert.deepEqual([r.port, r.outputs, r.sessionId], ['next', { status: 'started' }, 's1'])
  assert.deepEqual(calls.at(-1).slice(0, 2), ['session.sendPrompt', { sessionId: 's1', text: 'more TOW-1' }])
  const w = await h.run(ctxOf({ ...node, config: { ...node.config, wait: true, timeoutMinutes: 3 } }, env))
  assert.deepEqual(w.wait, { kind: 'session', sessionId: 's1', timeoutAt: 10_000 + 3 * 60_000, needsBusy: true })
  assert.deepEqual(h.resume(ctxOf(node, env), { kind: 'session', status: 'complete' }), { port: 'next', outputs: { status: 'complete' } })
  await assert.rejects(h.run(ctxOf({ ...node, config: { ...node.config, from: 'zz' } }, env)), /step zz started no session in this run/)
})

test('setNote replace and append with no note; setTag null; setTicket and linkPr normalise; empty values refuse', async () => {
  const { env, calls } = fakeEnv()
  const bare = structuredClone(project)
  bare.repositories[0].branchData['feat/x'].note = undefined
  const note = (config, p = project) => NODE_HANDLERS['action.setNote'].run({ ...ctxOf({ id: 'n', kind: 'action.setNote', config }, env), project: p })
  await note({ note: 'new', mode: 'replace' })
  await note({ note: 'first', mode: 'append' }, bare)
  assert.deepEqual(calls.slice(-2).map((c) => c[1]), [
    { repoId: 'r1', branch: 'feat/x', note: 'new' },
    { repoId: 'r1', branch: 'feat/x', note: 'first', expected: null }
  ])
  await run({ id: 't', kind: 'action.setTag', config: {} }, env)
  assert.deepEqual(calls.at(-1)[1], { repoId: 'r1', branch: 'feat/x', tag: null })
  await run({ id: 'k', kind: 'action.setTicket', config: { ticket: 'https://x.atlassian.net/browse/TOW-9' } }, env)
  assert.deepEqual(calls.at(-1)[1], { repoId: 'r1', branch: 'feat/x', ticket: 'TOW-9' })
  await run({ id: 'l', kind: 'action.linkPr', config: { url: '7' } }, env)
  assert.equal(calls.at(-1)[1].pr, 'https://github.com/o/r/pull/7')
  await assert.rejects(run({ id: 'k', kind: 'action.setTicket', config: { ticket: '  ' } }, env), /Ticket is empty in this run/)
  await assert.rejects(run({ id: 'l', kind: 'action.linkPr', config: { url: '' } }, env), /Pull request link is empty in this run/)
  await assert.rejects(run({ id: 'mk', kind: 'action.createWorktree', config: { repositoryId: 'r1', branch: ' ' } }, env), /Branch is empty in this run/)
})

test('logic.end returns port ""', async () => {
  const { env } = fakeEnv()
  assert.equal((await run({ id: 'end', kind: 'logic.end', config: {} }, env)).port, '')
})
