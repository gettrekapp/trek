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
  assert.deepEqual(v.worktree, { id: 'wt1', name: 'feat-x', branch: 'feat/x', path: '/repo-x', server: 'home', tag: 'review', customTags: ['urgent'], note: 'hi' })
  assert.deepEqual(v.ticket, { id: 'TOW-1' })
  assert.deepEqual(v.pr, { url: 'https://github.com/o/r/pull/3', watched: true })
  assert.deepEqual(v.inputs, { env: 'dev' })
  assert.deepEqual(v.trigger, { kind: 'manual', by: 'user', test: false }, 'a run stored before W3a reads test as false')
  assert.deepEqual(v.steps, { sh: { error: null, exitCode: 0, passes: 1 }, bad: { error: null, passes: 1 } })
})

test('runValues (W3a): a task run has task.*, and its trigger without the task', () => {
  const task = { id: 'k1', title: 'Fix', description: 'd', branch: 'feat/x' }
  const v = runValues(project, { ...baseRun, trigger: { kind: 'task', by: 'task', test: false, task } })
  assert.deepEqual(v.task, task)
  assert.deepEqual(v.trigger, { kind: 'task', by: 'task', test: false })
  assert.equal('task' in runValues(project, baseRun), false)
  const pr = runValues(project, { ...baseRun, trigger: { kind: 'pr', by: 'user', test: true, event: 'comments', checks: [], comments: 2 } })
  assert.deepEqual(pr.trigger, { kind: 'pr', by: 'user', test: true, event: 'comments', checks: [], comments: 2 })
})

test('runValues: no subject, or a subject that is gone, reads as nulls', () => {
  assert.deepEqual([runValues(project, { ...baseRun, subject: null }).worktree, runValues(project, { ...baseRun, subject: { repositoryId: 'r1', worktreeId: 'gone' } }).ticket], [null, null])
})

import { NODE_HANDLERS, StepError, worktreeFolderName } from '../server/src/workflows/nodes.ts'

function fakeEnv({ branches = {}, resolve = { url: 'https://github.com/o/r/pull/7', number: 7, label: '#7', providerId: 'github', headBranch: 'feat/pr7' } } = {}) {
  const calls = []
  const env = {
    now: () => 10_000,
    call: async (projectId, method, params, reason) => {
      calls.push([method, params, reason])
      if (method === 'worktree.create') return { worktreeId: 'wt9' }
      if (method === 'pr.resolve') return resolve
      return null
    },
    branchState: async (projectId, repositoryId, branch) => { calls.push(['branchState', repositoryId, branch]); return branches[branch] ?? 'none' },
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

// W8 review: a repository with a main checkout, a detached worktree and one Trek marks missing
const wtProject = { ...project, repositories: [{ ...project.repositories[0], worktrees: [
  ...project.repositories[0].worktrees,
  { id: 'wtm', name: 'main', path: '/repo', branch: 'main', isMain: true, loaded: true, sessions: [] },
  { id: 'wtd', name: 'detached', path: '/repo-d', branch: null, isMain: false, loaded: true, sessions: [] },
  { id: 'wtg', name: 'gone', path: '/repo-gone', branch: 'gone/branch', isMain: false, loaded: false, missing: true, sessions: [] }
] }] }
const wtCtx = (node, env) => ({ ...ctxOf(node, env), project: wtProject })
const MISSING = /gone\/branch is checked out in a worktree that is missing \(\/repo-gone\): restore it or remove it in Trek first/

const mk = (config) => ({ id: 'mk', kind: 'action.createWorktree', config: { repositoryId: 'r1', ...config } })

test('action.createWorktree: a new branch is created and becomes the subject', async () => {
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'wf/{{ inputs.env }}' }), env))
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['branchState', 'r1'], ['worktree.create', { repoId: 'r1', branch: 'wf/dev', createBranch: true, name: 'dev' }]])
  assert.deepEqual([r.subject, r.outputs, r.inputs.used], [{ repositoryId: 'r1', worktreeId: 'wt9' }, { worktreeId: 'wt9', branch: 'wf/dev', created: true, pr: null, server: 'home' }, 'new'])
})

test('action.createWorktree (W8): a branch a worktree is on is used as it is: nothing created', async () => {
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'feat/x' }), env))
  assert.deepEqual(calls, [])
  assert.deepEqual([r.subject, r.outputs, r.inputs.used], [{ repositoryId: 'r1', worktreeId: 'wt1' }, { worktreeId: 'wt1', branch: 'feat/x', created: false, pr: null, server: 'home' }, 'worktree'])
})

test('action.createWorktree (W8): a local or remote branch with no worktree is checked out, never created', async () => {
  for (const state of ['local', 'remote']) {
    const { env, calls } = fakeEnv({ branches: { 'fix/old': state } })
    const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'fix/old' }), env))
    assert.deepEqual(calls.at(-1).slice(0, 2), ['worktree.create', { repoId: 'r1', branch: 'fix/old', createBranch: false, name: 'old' }], state)
    assert.deepEqual([r.outputs.created, r.inputs.used], [true, state], state)
  }
})

test('action.createWorktree (W8): a pull request: its head branch, fetched, then linked', async () => {
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ source: 'pr', pr: '7' }), env))
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [
    ['pr.resolve', { repoId: 'r1', input: '7' }],
    ['worktree.create', { repoId: 'r1', branch: 'feat/pr7', createBranch: false, fromPr: 7, prUrl: 'https://github.com/o/r/pull/7', name: 'pr7' }],
    ['branch.setPr', { repoId: 'r1', branch: 'feat/pr7', pr: 'https://github.com/o/r/pull/7' }]
  ])
  assert.deepEqual([r.subject, r.outputs, r.inputs.used], [{ repositoryId: 'r1', worktreeId: 'wt9' }, { worktreeId: 'wt9', branch: 'feat/pr7', created: true, pr: 'https://github.com/o/r/pull/7', server: 'home' }, 'pr'])
})

test('action.createWorktree (W8): a PR with no usable head branch goes to pr/<n>; one already checked out is reused and linked', async () => {
  const none = fakeEnv({ resolve: { url: 'https://github.com/o/r/pull/8', number: 8, label: '#8', providerId: 'github', headBranch: null } })
  const a = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ source: 'pr', pr: '8' }), none.env))
  assert.equal(a.outputs.branch, 'pr/8')
  assert.equal(none.calls.find((c) => c[0] === 'worktree.create')[1].name, 'pr-8')
  const there = fakeEnv({ resolve: { url: 'https://github.com/o/r/pull/3', number: 3, label: '#3', providerId: 'github', headBranch: 'feat/x' } })
  const b = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ source: 'pr', pr: '3' }), there.env))
  assert.deepEqual(there.calls.map((c) => c[0]), ['pr.resolve', 'branch.setPr'])
  assert.deepEqual([b.outputs.worktreeId, b.outputs.created, b.inputs.used], ['wt1', false, 'worktree'])
})

test('action.createWorktree (W8 review): the main checkout is reused; a detached worktree never matches', async () => {
  const a = fakeEnv()
  const r = await NODE_HANDLERS['action.createWorktree'].run(wtCtx(mk({ branch: 'main' }), a.env))
  assert.deepEqual([a.calls, r.outputs.worktreeId, r.outputs.created, r.inputs.used], [[], 'wtm', false, 'worktree'])
  const b = fakeEnv()
  const n = await NODE_HANDLERS['action.createWorktree'].run(wtCtx(mk({ branch: 'new/one' }), b.env))
  assert.deepEqual([n.outputs.worktreeId, n.outputs.created], ['wt9', true])
})

test('action.createWorktree (W8 review): a branch checked out in a missing worktree fails the step, creating nothing', async () => {
  const a = fakeEnv()
  await assert.rejects(NODE_HANDLERS['action.createWorktree'].run(wtCtx(mk({ branch: 'gone/branch' }), a.env)), (e) => MISSING.test(e.message) && e instanceof StepError)
  assert.deepEqual(a.calls, [])
  const b = fakeEnv({ resolve: { url: 'https://github.com/o/r/pull/9', number: 9, label: '#9', providerId: 'github', headBranch: 'gone/branch' } })
  await assert.rejects(NODE_HANDLERS['action.createWorktree'].run(wtCtx(mk({ source: 'pr', pr: '9' }), b.env)), MISSING)
  assert.deepEqual(b.calls.map((c) => c[0]), ['pr.resolve'])
})

test("action.createWorktree: the worktree's folder is the branch's last part", () => {
  assert.equal(worktreeFolderName('feature/eng-3150-tester'), 'eng-3150-tester')
  assert.equal(worktreeFolderName('a/b/c'), 'c')
  assert.equal(worktreeFolderName('plain'), 'plain')
  assert.equal(worktreeFolderName('pr/8'), 'pr-8')
  assert.equal(worktreeFolderName('42'), '42')
})

test('action.createWorktree (W8): an empty pull request fails the step', async () => {
  const { env } = fakeEnv()
  await assert.rejects(NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ source: 'pr', pr: ' ' }), env)), /Pull request is empty in this run/)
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

// ——— decide.ask (W2a) ———

const choice = (over = {}) => ({ mode: 'choice', question: 'What is {{ ticket.id }}?', options: [{ key: 'bug', description: 'A defect' }, { key: 'feature', description: '' }], state: ['worktree.branch', 'inputs.env', 'steps.gone.stdout'], context: 'ctx {{ inputs.env }}', threshold: 0.6, provider: 'auto', ...over })

/**
 * A fake env's decide: `jev` answers with the queued replies (an Error rejects), `agent` with the
 * queued texts (an Error rejects); every call is recorded
 */
function decideFake({ jev = [], agent = [], status = { jev: true, agents: ['claude'], defaultAgent: 'claude' } } = {}) {
  const calls = []
  const take = async (queue, what) => {
    const next = queue.shift()
    if (next === undefined) throw new Error(`no ${what} reply queued`)
    if (next instanceof Error) throw next
    return next
  }
  const env = {
    ...fakeEnv().env,
    decide: {
      status: () => status,
      jev: (projectId, req, signal) => { calls.push(['jev', req, signal]); return take(jev, 'jev') },
      agent: (projectId, agentId, prompt, cwd, signal) => { calls.push(['agent', agentId, prompt, cwd, signal]); return take(agent, 'agent') }
    }
  }
  return { env, calls }
}

/** A decide step's context; `wired`: the ports with an edge in the run's snapshot */
const decideCtx = (config, env, { wired = ['bug', 'feature'], signal } = {}) => ({
  project,
  run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: baseRun.subject, steps: [], snapshot: { inputs: [], nodes: [], edges: wired.map((port) => ({ id: `d-${port}`, from: { node: 'd', port }, to: { node: 'end' } })) } },
  node: { id: 'd', kind: 'decide.ask', position: { x: 0, y: 0 }, config },
  values: runValues(project, baseRun),
  env,
  ...(signal ? { signal } : {})
})

const JEV_BUG = { answer: { choice: 'bug', confidence: 0.82, probabilities: { bug: 0.82, feature: 0.18 } }, usage: { inputTokens: 40, outputTokens: 2 } }
const STATE = { 'worktree.branch': 'feat/x', 'inputs.env': 'dev', 'steps.gone.stdout': null, context: 'ctx dev' }

test('decide.ask with Jev: renders the question and context, sends the state, leaves by the answer', async () => {
  const { env, calls } = decideFake({ jev: [JEV_BUG] })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env))
  assert.equal(r.port, 'bug')
  assert.deepEqual(r.inputs, { question: 'What is TOW-1?', context: 'ctx dev' })
  assert.deepEqual(r.outputs, { answer: 'bug', confidence: 0.82, reason: '', provider: 'jev' })
  assert.deepEqual(r.decision, { provider: 'jev', probabilities: { bug: 0.82, feature: 0.18 }, usage: { inputTokens: 40, outputTokens: 2 }, lowConfidence: false, state: STATE })
  assert.deepEqual(calls.map((c) => c[0]), ['jev'])
  assert.deepEqual(calls[0][1], { state: STATE, question: { type: 'choice', instructions: 'What is TOW-1?', criteria: { bug: 'A defect', feature: null } } })
})

test('decide.ask with the agent: the prompt goes to the default agent in the worktree; its reason is kept', async () => {
  const { env, calls } = decideFake({ agent: ['{"answer":"feature","confidence":0.7,"reason":"adds a page"}'], status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env))
  assert.equal(r.port, 'feature')
  assert.deepEqual(r.outputs, { answer: 'feature', confidence: 0.7, reason: 'adds a page', provider: 'agent' })
  assert.deepEqual(r.decision, { provider: 'agent', agent: 'claude', lowConfidence: false, state: STATE })
  assert.deepEqual([calls[0][0], calls[0][1], calls[0][3]], ['agent', 'claude', '/repo-x'])
  assert.match(calls[0][2], /What is TOW-1\?/)
})

test('decide.ask auto: Jev failing falls back to the agent once, and says so', async () => {
  const { env, calls } = decideFake({ jev: [new Error('TypeSafe rejected the key')], agent: ['{"answer":"bug","confidence":0.9,"reason":"r"}'] })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env))
  assert.equal(r.port, 'bug')
  assert.equal(r.outputs.provider, 'agent')
  assert.deepEqual(r.decision.fellBack, { from: 'jev', error: 'TypeSafe rejected the key' })
  assert.deepEqual(calls.map((c) => c[0]), ['jev', 'agent'])
})

test('decide.ask jev (not auto): a Jev failure fails the step, keeping the record; no key fails before calling', async () => {
  const failing = decideFake({ jev: [new Error('TypeSafe rejected the key')] })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ provider: 'jev' }), failing.env)), (err) => err.message === 'Jev: TypeSafe rejected the key' && err.decision?.provider === 'jev' && err.decision.state['inputs.env'] === 'dev')
  assert.deepEqual(failing.calls.map((c) => c[0]), ['jev'])
  const keyless = decideFake({ status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ provider: 'jev' }), keyless.env)), /^Error: Jev needs a TypeSafe key \(Settings → Plugins → TypeSafe\)$/)
  assert.deepEqual(keyless.calls, [])
})

test('decide.ask agent: an agent without the hook fails before calling', async () => {
  const { env, calls } = decideFake({ status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ provider: 'agent', agent: 'codex' }), env)), /^Error: codex can't answer decisions$/)
  assert.deepEqual(calls, [])
})

test('decide.ask agent: an invalid reply is asked once more, saying what was wrong', async () => {
  const { env, calls } = decideFake({ agent: ['{"answer":"maybe","confidence":0.9,"reason":"r"}', '{"answer":"bug","confidence":0.8,"reason":"r"}'], status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env))
  assert.equal(r.port, 'bug')
  assert.equal(calls.length, 2)
  assert.notEqual(calls[1][2], calls[0][2], 'the retry prompt says what was wrong')
  assert.ok(calls[1][2].startsWith(calls[0][2]), 'and repeats the question')
})

test('decide.ask agent: invalid twice takes low_confidence when wired, else fails the step', async () => {
  const twice = () => decideFake({ agent: ['nope', 'still nope'], status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  const wired = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), twice().env, { wired: ['bug', 'feature', 'low_confidence'] }))
  assert.equal(wired.port, 'low_confidence')
  assert.deepEqual([wired.outputs.answer, wired.outputs.confidence, wired.outputs.provider], [null, 0, 'agent'])
  assert.equal(typeof wired.outputs.reason, 'string')
  assert.equal(wired.decision.lowConfidence, true)
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), twice().env)), (err) => /^the agent gave no valid answer: /.test(err.message) && err.decision?.provider === 'agent')
})

test('decide.ask: under the threshold takes low_confidence when wired; unwired, the answer, marked low', async () => {
  const low = () => decideFake({ jev: [{ ...JEV_BUG, answer: { ...JEV_BUG.answer, confidence: 0.55, probabilities: { bug: 0.55, feature: 0.45 } } }] })
  const wired = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), low().env, { wired: ['bug', 'feature', 'low_confidence'] }))
  assert.deepEqual([wired.port, wired.outputs.answer, wired.decision.lowConfidence], ['low_confidence', 'bug', true])
  const unwired = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), low().env))
  assert.deepEqual([unwired.port, unwired.outputs.answer, unwired.decision.lowConfidence], ['bug', 'bug', true])
  const exactly = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ threshold: 0.55 }), low().env, { wired: ['bug', 'feature', 'low_confidence'] }))
  assert.equal(exactly.port, 'bug', 'at the threshold is not under it')
})

test('decide.ask yesno and score map Jev\'s answers to the step\'s ports', async () => {
  const yes = decideFake({ jev: [{ answer: { noul: 0.2 }, usage: { inputTokens: 1, outputTokens: 0 } }] })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ mode: 'yesno', options: [], yesMeans: 'ship it' }), yes.env, { wired: ['yes', 'no'] }))
  assert.deepEqual([r.port, r.outputs.confidence], ['no', 0.8])
  const score = decideFake({ jev: [{ answer: { score: 1.3, probabilities: { 0: 0.1, 1: 0.5, 2: 0.4 } }, usage: { inputTokens: 1, outputTokens: 0 } }] })
  const levels = [{ key: 'low', description: 'L' }, { key: 'mid', description: 'M' }, { key: 'high', description: 'H' }]
  const s = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ mode: 'score', options: levels, threshold: 0.4 }), score.env, { wired: ['low', 'mid', 'high'] }))
  assert.deepEqual([s.port, s.outputs.confidence, s.decision.probabilities], ['mid', 0.5, { low: 0.1, mid: 0.5, high: 0.4 }])
})

test('decide.ask: the run\'s signal reaches the provider; an empty rendered question fails', async () => {
  const { env, calls } = decideFake({ jev: [JEV_BUG] })
  const ac = new AbortController()
  await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env, { signal: ac.signal }))
  assert.equal(calls[0][2], ac.signal)
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ question: '{{ inputs.blank }}' }), decideFake().env)), /Question is empty in this run|is empty in this run/)
})

test('decide.ask: a stopped run does not fall back to the agent', async () => {
  const ac = new AbortController()
  ac.abort()
  const { env, calls } = decideFake({ jev: [new Error('aborted')], agent: ['{"answer":"bug","confidence":1,"reason":""}'] })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env, { signal: ac.signal })))
  assert.deepEqual(calls.map((c) => c[0]), ['jev'])
})

test('decide.ask auto: a malformed Jev answer falls back to the agent', async () => {
  const { env, calls } = decideFake({ jev: [{ answer: { probabilities: 'x' }, usage: { inputTokens: 1, outputTokens: 0 } }], agent: ['{"answer":"feature","confidence":0.9,"reason":"r"}'] })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env))
  assert.equal(r.port, 'feature')
  assert.deepEqual(r.decision.fellBack, { from: 'jev', error: "TypeSafe's answer has no probabilities" })
  assert.deepEqual(calls.map((c) => c[0]), ['jev', 'agent'])
})

test('decide.ask auto: a fallback agent without the hook fails, saying why Jev was skipped', async () => {
  const { env, calls } = decideFake({ jev: [new Error('TypeSafe rejected the key')], status: { jev: true, agents: [], defaultAgent: 'claude' } })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env)), (err) => err.message === "claude can't answer decisions (after Jev failed: TypeSafe rejected the key)" && err.decision?.fellBack?.error === 'TypeSafe rejected the key')
  assert.deepEqual(calls.map((c) => c[0]), ['jev'])
})

test('decide.ask: an agent call that rejects fails the step keeping the record (and the Jev reason after a fallback)', async () => {
  const agentOnly = decideFake({ agent: [new Error('Claude exited with 1: boom')], status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), agentOnly.env)), (err) => err.message === 'Claude exited with 1: boom' && err.decision?.provider === 'agent' && err.decision.agent === 'claude' && err.decision.state['inputs.env'] === 'dev' && !('fellBack' in err.decision))
  const fellBack = decideFake({ jev: [new Error('down')], agent: [new Error('Claude exited with 1: boom')] })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), fellBack.env)), (err) => err.message === 'Claude exited with 1: boom (after Jev failed: down)' && err.decision?.fellBack?.error === 'down')
})

test('decide.ask agent: a stop between the invalid reply and the retry skips the retry', async () => {
  const ac = new AbortController()
  const calls = []
  const env = {
    ...fakeEnv().env,
    decide: {
      status: () => ({ jev: false, agents: ['claude'], defaultAgent: 'claude' }),
      jev: async () => { throw new Error('not asked') },
      agent: async (...args) => { calls.push(args); ac.abort(); return 'nope' }
    }
  }
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env, { signal: ac.signal })))
  assert.equal(calls.length, 1)
})

test('decide.ask: a threshold that is not a finite number is the default; the context is trimmed', async () => {
  const low = () => decideFake({ jev: [{ ...JEV_BUG, answer: { ...JEV_BUG.answer, confidence: 0.55, probabilities: { bug: 0.55, feature: 0.45 } } }] })
  const r = await NODE_HANDLERS['decide.ask'].run(decideCtx(choice({ threshold: Number.NaN, context: '  ctx {{ inputs.env }}\n' }), low().env, { wired: ['bug', 'feature', 'low_confidence'] }))
  assert.equal(r.port, 'low_confidence', '0.55 is under the default 0.6')
  assert.equal(r.inputs.context, 'ctx dev')
  assert.equal(r.decision.state.context, 'ctx dev')
})

test('decide.ask auto: no valid answer after a fallback says why Jev was skipped', async () => {
  const { env } = decideFake({ jev: [new Error('down')], agent: ['nope', 'still nope'] })
  await assert.rejects(NODE_HANDLERS['decide.ask'].run(decideCtx(choice(), env)), (err) => /^the agent gave no valid answer: .+ \(after Jev failed: down\)$/.test(err.message) && err.decision?.fellBack?.error === 'down')
})

const requestNode = (config = {}) => ({
  id: 'ask', kind: 'decide.request',
  config: { question: 'Ship {{ ticket.id }}?', options: [{ key: 'ship', label: ' Ship it ' }, { key: 'hold', label: 'Hold' }], ...config }
})

test('decide.request waits for a decision: the question rendered, the labels trimmed, no timeout unless set', async () => {
  const { env } = fakeEnv()
  const r = await NODE_HANDLERS['decide.request'].run(ctxOf(requestNode(), env))
  assert.deepEqual(r, {
    wait: { kind: 'decision', question: 'Ship TOW-1?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }] },
    inputs: { question: 'Ship TOW-1?' }
  })
  assert.equal(Object.hasOwn(r.wait, 'timeoutAt'), false)
  const timed = await NODE_HANDLERS['decide.request'].run(ctxOf(requestNode({ timeoutMinutes: 30 }), env))
  assert.equal(timed.wait.timeoutAt, 10_000 + 30 * 60_000)
  // Only whole minutes set a time limit (a finite timeoutAt)
  for (const timeoutMinutes of [1.5, '30', Infinity, NaN, null]) {
    const r2 = await NODE_HANDLERS['decide.request'].run(ctxOf(requestNode({ timeoutMinutes }), env))
    assert.equal(Object.hasOwn(r2.wait, 'timeoutAt'), false, String(timeoutMinutes))
  }
})

test('decide.request: an empty question fails; a long one is cut to 1000 characters', async () => {
  const { env } = fakeEnv()
  await assert.rejects(NODE_HANDLERS['decide.request'].run(ctxOf(requestNode({ question: '   ' }), env)), /Question is empty in this run/)
  const long = await NODE_HANDLERS['decide.request'].run(ctxOf(requestNode({ question: 'x'.repeat(1500) }), env))
  assert.equal(long.wait.question.length, 1000)
  assert.ok(long.wait.question.endsWith('…'))
  const exact = await NODE_HANDLERS['decide.request'].run(ctxOf(requestNode({ question: 'y'.repeat(1000) }), env))
  assert.equal(exact.wait.question, 'y'.repeat(1000))
})

test('decide.request resumes by the answer, or by timeout', () => {
  const { env } = fakeEnv()
  const ctx = ctxOf(requestNode({ timeoutMinutes: 5 }), env)
  assert.deepEqual(NODE_HANDLERS['decide.request'].resume(ctx, { kind: 'decision', key: 'hold', by: 'phone' }), { port: 'hold', outputs: { answer: 'hold', answeredBy: 'phone' } })
  assert.deepEqual(NODE_HANDLERS['decide.request'].resume(ctx, { kind: 'timeout' }), { port: 'timeout', outputs: { answer: 'timeout', answeredBy: '' } })
  assert.throws(() => NODE_HANDLERS['decide.request'].resume(ctx, { kind: 'time' }), /resumed without an answer/)
})

// ---- W3b: the writes ----

function writesEnv({ setStatus, comment } = {}) {
  const { env, calls } = fakeEnv()
  const recorded = []
  env.tickets = {
    statuses: async () => ({ unsupported: 'unused here' }),
    setStatus: setStatus ?? (async (projectId, ticketId, status, signal) => { calls.push(['setStatus', projectId, ticketId, status, signal]); return { previous: 'In Progress', status, changed: true } })
  }
  env.prs = {
    comment: comment ?? (async (projectId, url, body, signal) => { calls.push(['comment', projectId, url, body, signal]); return { url: 'https://github.com/o/r/pull/3#issuecomment-1' } })
  }
  env.recordWorktree = (projectId, entry, reason) => recorded.push([projectId, entry, reason])
  return { env, calls, recorded }
}
/** The project without the branch's ticket and pull request */
const unlinked = () => {
  const p = structuredClone(project)
  delete p.repositories[0].branchData['feat/x'].ticket
  delete p.repositories[0].branchData['feat/x'].pr
  return p
}
const statusNode = (status = 'In Review') => ({ id: 'status1', kind: 'action.setTicketStatus', config: { status } })
const commentNode = (body) => ({ id: 'comment1', kind: 'action.commentOnPr', config: { body } })

test("action.setTicketStatus (W3b): sets the linked ticket's status by name; a change is a ticket.status history line", async () => {
  const { env, calls, recorded } = writesEnv()
  const ac = new AbortController()
  const r = await NODE_HANDLERS['action.setTicketStatus'].run({ ...ctxOf(statusNode(' In Review '), env), signal: ac.signal })
  assert.deepEqual(calls, [['setStatus', 'p1', 'TOW-1', 'In Review', ac.signal]])
  assert.deepEqual([r.port, r.inputs, r.outputs], ['next', { ticket: 'TOW-1', status: 'In Review' }, { status: 'In Review', previous: 'In Progress', changed: true }])
  assert.deepEqual(recorded, [['p1', { repoId: 'r1', branch: 'feat/x', kind: 'ticket.status', from: { text: 'In Progress' }, to: { text: 'In Review' } }, 'workflow Ship run run1']])
})

test('action.setTicketStatus (W3b): no change records nothing; a ticket with no status before has no from', async () => {
  const same = writesEnv({ setStatus: async (_p, _t, status) => ({ previous: status, status, changed: false }) })
  const r = await NODE_HANDLERS['action.setTicketStatus'].run(ctxOf(statusNode(), same.env))
  assert.deepEqual(r.outputs, { status: 'In Review', previous: 'In Review', changed: false })
  assert.deepEqual(same.recorded, [])
  const fresh = writesEnv({ setStatus: async (_p, _t, status) => ({ previous: '', status, changed: true }) })
  await NODE_HANDLERS['action.setTicketStatus'].run(ctxOf(statusNode(), fresh.env))
  assert.deepEqual(fresh.recorded[0][1], { repoId: 'r1', branch: 'feat/x', kind: 'ticket.status', to: { text: 'In Review' } })
})

test("action.setTicketStatus (W3b): no ticket, no worktree, or the provider's failure fails the step and records nothing", async () => {
  const { env, calls, recorded } = writesEnv()
  const h = NODE_HANDLERS['action.setTicketStatus']
  await assert.rejects(h.run({ ...ctxOf(statusNode(), env), project: unlinked() }), /^Error: this worktree has no linked ticket$/)
  await assert.rejects(h.run({ ...ctxOf(statusNode(), env), run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: null, steps: [] } }), /this run has no worktree/)
  assert.deepEqual(calls, [])
  const failing = writesEnv({ setStatus: async () => { throw new Error('ENG has no status named In Review') } })
  await assert.rejects(h.run(ctxOf(statusNode(), failing.env)), /^Error: ENG has no status named In Review$/)
  assert.deepEqual([recorded, failing.recorded], [[], []])
})

test('action.commentOnPr (W3b): renders the body, comments on the linked PR, keeps its length (not the body), records pr.comment', async () => {
  const { env, calls, recorded } = writesEnv()
  const ac = new AbortController()
  const values = { ...runValues(project, baseRun), steps: { status1: { error: null, status: 'In Review', previous: 'In Progress', changed: true } } }
  const r = await NODE_HANDLERS['action.commentOnPr'].run({ ...ctxOf(commentNode('Moved to {{ steps.status1.status }}\n\nby Trek  '), env, values), signal: ac.signal })
  assert.deepEqual(calls, [['comment', 'p1', 'https://github.com/o/r/pull/3', 'Moved to In Review\n\nby Trek', ac.signal]])
  assert.deepEqual([r.port, r.inputs, r.outputs], ['next', { pr: 'https://github.com/o/r/pull/3', bodyLength: 27 }, { url: 'https://github.com/o/r/pull/3#issuecomment-1' }])
  assert.deepEqual(recorded, [['p1', { repoId: 'r1', branch: 'feat/x', kind: 'pr.comment', to: { text: 'Moved to In Review by Trek' } }, 'workflow Ship run run1']])
})

test("action.commentOnPr (W3b): the history keeps the body's first 120 characters; no URL is ''", async () => {
  const { env, recorded } = writesEnv({ comment: async () => ({}) })
  const r = await NODE_HANDLERS['action.commentOnPr'].run(ctxOf(commentNode(`${'é'.repeat(150)}`), env))
  assert.deepEqual(r.outputs, { url: '' })
  assert.equal(recorded[0][1].to.text, 'é'.repeat(120))
})

test("action.commentOnPr (W3b): no PR, an empty or too long rendered body, and the provider's failure fail the step", async () => {
  const { env, calls, recorded } = writesEnv()
  const h = NODE_HANDLERS['action.commentOnPr']
  const withInput = (text) => ({ ...runValues(project, baseRun), inputs: { text } })
  await assert.rejects(h.run({ ...ctxOf(commentNode('Hi'), env), project: unlinked() }), /^Error: this worktree has no linked pull request$/)
  await assert.rejects(h.run(ctxOf(commentNode('{{ inputs.text }}'), env, withInput('  \n '))), /^Error: the comment is empty$/)
  await assert.rejects(h.run(ctxOf(commentNode('{{ inputs.text }}'), env, withInput('y'.repeat(10_001)))), /^Error: the comment is longer than 10000 characters$/)
  await assert.rejects(h.run(ctxOf(commentNode('{{ inputs.gone }}'), env)), /\{\{ inputs\.gone \}\} is empty in this run/)
  assert.deepEqual(calls, [])
  const signedOut = writesEnv({ comment: async () => { throw new Error('gh is not signed in on the server') } })
  await assert.rejects(h.run(ctxOf(commentNode('Hi'), signedOut.env)), /^Error: gh is not signed in on the server$/)
  assert.deepEqual([recorded, signedOut.recorded], [[], []])
})

test("action.commentOnPr (W3b): the history line never ends in a space where the cut falls after one", async () => {
  const { env, recorded } = writesEnv()
  await NODE_HANDLERS['action.commentOnPr'].run(ctxOf(commentNode(`${'a'.repeat(119)} ${'b'.repeat(30)}`), env))
  assert.equal(recorded[0][1].to.text, 'a'.repeat(119))
})

test('runValues (W8): passes counts a step\'s finished records; a running one is not counted', () => {
  const steps = [
    { nodeId: 'review', status: 'succeeded', outputs: {} }, { nodeId: 'fix', status: 'succeeded' },
    { nodeId: 'review', status: 'failed' }, { nodeId: 'fix', status: 'running' }
  ]
  const v = runValues(project, { ...baseRun, steps })
  assert.deepEqual([v.steps.review.passes, v.steps.fix.passes], [2, 1])
})

test('Start agent (W8): the findings note goes after the prompt only when a later step reads its findings', async () => {
  const reviewer = { id: 'rev', kind: 'action.startAgent', config: { prompt: 'Review {{ ticket.id }}', wait: true } }
  const snapshotOf = (nodes) => ({ inputs: [], edges: [], nodes: nodes.map((x) => ({ position: { x: 0, y: 0 }, ...x })) })
  const ctxWith = (nodes, env) => ({ ...ctxOf(reviewer, env), run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: baseRun.subject, steps: [], snapshot: snapshotOf(nodes) } })
  const used = fakeEnv()
  await NODE_HANDLERS['action.startAgent'].run(ctxWith([reviewer, { id: 'fix', kind: 'action.workFindings', config: { from: ['rev'], prompt: 'Fix' } }], used.env))
  const sent = used.calls.find((c) => c[0] === 'startSession')[1].prompt
  assert.ok(sent.startsWith('Review TOW-1\n\nThis session was started by the workflow "Ship".'), sent)
  const unused = fakeEnv()
  await NODE_HANDLERS['action.startAgent'].run(ctxWith([reviewer], unused.env))
  assert.equal(unused.calls.find((c) => c[0] === 'startSession')[1].prompt, 'Review TOW-1')
})

const NOTE = 'This session was started by the workflow "Ship". Report each problem you find with the report_finding tool (pass your $TREK_TERMINAL_ID), one call per problem, as well as anything else you were asked to write.'
/** W8: a run context whose snapshot has these nodes (a later Work through findings reading `from`), in a project with a reviewer type */
const typedCtx = (node, from, env) => ({
  ...ctxOf(node, env),
  project: { ...project, settings: { sessionTypes: [{ id: 'reviewer', name: 'Reviewer', initialMessage: 'Review it' }] } },
  run: {
    id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: baseRun.subject, steps: [],
    snapshot: { inputs: [], edges: [], nodes: [node, { id: 'fix', kind: 'action.workFindings', config: { from: [from], prompt: 'Fix' } }].map((x) => ({ position: { x: 0, y: 0 }, ...x })) }
  }
})

test('Start agent (W8): with a session type and an empty prompt, the note follows the type\'s first message; the record shows both', async () => {
  const typed = { id: 'rev', kind: 'action.startAgent', config: { sessionTypeId: 'reviewer', prompt: '', wait: true } }
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.startAgent'].run(typedCtx(typed, 'rev', env))
  const expected = `Review it\n\n${NOTE}`
  const sent = calls.find((c) => c[0] === 'startSession')[1]
  assert.deepEqual([sent.prompt, sent.sessionTypeId], [expected, 'reviewer'])
  assert.deepEqual([r.inputs.prompt, r.inputs.sessionTypeId], [expected, 'reviewer'])
})

test('Start agents (W8): when a later step reads its findings, every agent\'s first message gets the note', async () => {
  const team = {
    id: 'team', kind: 'action.startAgents',
    config: { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', sessionTypeId: 'reviewer', prompt: '' }], wait: true }
  }
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.startAgents'].run(typedCtx(team, 'team', env))
  const sent = calls.filter((c) => c[0] === 'startSession').map((c) => c[1].prompt)
  assert.deepEqual(sent, [`Review\n\n${NOTE}`, `Review it\n\n${NOTE}`])
  assert.deepEqual([r.inputs.agents.luffy.prompt, r.inputs.agents.nami.prompt], sent)
})

// ——— Read ticket ———

const READ = { title: 'Fix login', description: '', status: 'In Progress', statusKind: 'started', assignee: null, assignedToMe: false, labels: [], priority: 'none', url: 'https://linear.app/a/issue/ENG-7', branchName: 'sam/eng-7-fix-login', pullRequests: [{ url: 'https://github.com/o/r/pull/12', state: 'open' }], prCount: 1, pr: 'https://github.com/o/r/pull/12' }

test('action.readTicket reads the ticket the template names, with no worktree, and outputs the read with its id', async () => {
  const { env } = fakeEnv()
  const asked = []
  env.reads = { ticket: async (projectId, id, signal) => { asked.push([projectId, id, signal instanceof AbortSignal]); return READ } }
  const node = { id: 'read1', kind: 'action.readTicket', config: { ticket: '{{ inputs.ticket }}' } }
  const noSubject = { ...baseRun, subject: null, inputs: { ticket: 'https://x.atlassian.net/browse/ENG-7' } }
  const ctx = { ...ctxOf(node, env, runValues(project, noSubject)), signal: new AbortController().signal }
  ctx.run = { ...ctx.run, subject: null }
  const r = await NODE_HANDLERS['action.readTicket'].run(ctx)
  assert.equal(r.port, 'next')
  assert.deepEqual(r.inputs, { ticket: 'ENG-7' }, 'parsed as Set ticket parses it')
  assert.deepEqual(r.outputs, { ...READ, id: 'ENG-7' })
  assert.deepEqual(asked, [['p1', 'ENG-7', true]])
})

test('action.readTicket: an empty ticket, a failed read and a server without reads fail the step', async () => {
  const { env } = fakeEnv()
  const node = (ticket) => ({ id: 'read1', kind: 'action.readTicket', config: { ticket } })
  await assert.rejects(NODE_HANDLERS['action.readTicket'].run(ctxOf(node('  '), env)), /Ticket is empty in this run/)
  await assert.rejects(NODE_HANDLERS['action.readTicket'].run(ctxOf(node('ENG-7'), env)), /this server can't read tickets or pull requests/)
  env.reads = { ticket: async () => { throw new Error("Couldn't read ENG-7: Linear can't see it") } }
  await assert.rejects(NODE_HANDLERS['action.readTicket'].run(ctxOf(node('ENG-7'), env)), { message: "Couldn't read ENG-7: Linear can't see it" })
})

// ——— Set ticket assignee ———

const assignNode = (config) => ({ id: 'assign1', kind: 'action.setTicketAssignee', config })
function assigneeEnv(setAssignee) {
  const w = writesEnv()
  w.env.tickets.setAssignee = setAssignee ?? (async (projectId, ticketId, to, signal) => {
    w.calls.push(['setAssignee', projectId, ticketId, to, signal])
    return { previous: 'Sam', assignee: to.to === 'nobody' ? '' : to.to === 'me' ? 'Me' : to.person, changed: true }
  })
  return w
}

test("action.setTicketAssignee: me, nobody, or a person the template names; a change is a ticket.assignee history line", async () => {
  const { env, calls, recorded } = assigneeEnv()
  const ac = new AbortController()
  const h = NODE_HANDLERS['action.setTicketAssignee']
  const me = await h.run({ ...ctxOf(assignNode({ assignee: 'me' }), env), signal: ac.signal })
  assert.deepEqual([me.port, me.inputs, me.outputs], ['next', { ticket: 'TOW-1', assignee: 'me' }, { assignee: 'Me', previous: 'Sam', changed: true }])
  const values = { ...runValues(project, baseRun), inputs: { who: 'ada@acme.dev' } }
  const person = await h.run(ctxOf(assignNode({ assignee: 'person', person: '  {{ inputs.who }} ' }), env, values))
  assert.deepEqual(person.inputs, { ticket: 'TOW-1', assignee: 'person', person: 'ada@acme.dev' })
  await h.run(ctxOf(assignNode({ assignee: 'nobody', person: 'ignored' }), env))
  assert.deepEqual(calls.map((c) => c.slice(0, 4)), [
    ['setAssignee', 'p1', 'TOW-1', { to: 'me' }],
    ['setAssignee', 'p1', 'TOW-1', { to: 'person', person: 'ada@acme.dev' }],
    ['setAssignee', 'p1', 'TOW-1', { to: 'nobody' }]
  ])
  assert.equal(calls[0][4], ac.signal)
  assert.deepEqual(recorded.map((r) => r[1]), [
    { repoId: 'r1', branch: 'feat/x', kind: 'ticket.assignee', from: { text: 'Sam' }, to: { text: 'Me' } },
    { repoId: 'r1', branch: 'feat/x', kind: 'ticket.assignee', from: { text: 'Sam' }, to: { text: 'ada@acme.dev' } },
    { repoId: 'r1', branch: 'feat/x', kind: 'ticket.assignee', from: { text: 'Sam' } }
  ])
  assert.equal(recorded[0][2], 'workflow Ship run run1')
})

test('action.setTicketAssignee: no change records nothing; no ticket, no setAssignee, an empty person or the provider\'s failure fails the step', async () => {
  const same = assigneeEnv(async () => ({ previous: 'Me', assignee: 'Me', changed: false }))
  const h = NODE_HANDLERS['action.setTicketAssignee']
  assert.deepEqual((await h.run(ctxOf(assignNode({ assignee: 'me' }), same.env))).outputs, { assignee: 'Me', previous: 'Me', changed: false })
  assert.deepEqual(same.recorded, [])
  const { env, calls } = assigneeEnv()
  await assert.rejects(h.run({ ...ctxOf(assignNode({ assignee: 'me' }), env), project: unlinked() }), /^Error: this worktree has no linked ticket$/)
  await assert.rejects(h.run(ctxOf(assignNode({ assignee: 'person', person: '{{ inputs.nope }}' }), env)), /empty in this run/)
  await assert.rejects(h.run(ctxOf(assignNode({ assignee: 'person', person: 'x'.repeat(201) }), env)), /Person is longer than 200 characters/)
  await assert.rejects(h.run(ctxOf(assignNode({ assignee: 'them' }), env)), /Assign to must be me, nobody or person/)
  assert.deepEqual(calls, [])
  const old = writesEnv()
  await assert.rejects(h.run(ctxOf(assignNode({ assignee: 'me' }), old.env)), /this server can't set assignees/)
  const failing = assigneeEnv(async () => { throw new Error('ENG has no member named Grace') })
  await assert.rejects(h.run(ctxOf(assignNode({ assignee: 'person', person: 'Grace' }), failing.env)), /^Error: ENG has no member named Grace$/)
  assert.deepEqual(failing.recorded, [])
})

// ——— 2c-1: a run whose worktree is a worker's row (WorkerHub.decoratedFor's view) ———
const onWorker = { ...project, repositories: [{ ...project.repositories[0], worktrees: [{ id: 'kw', name: 'k', path: '/mac/k', branch: 'feat/mac', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] }] }
const workerSubject = { repositoryId: 'r1', worktreeId: 'kw' }
const workerCtx = (node, env) => ({ ...ctxOf(node, env), project: onWorker, run: { ...ctxOf(node, env).run, subject: workerSubject } })

test('2c-2b: Promote and Return on an offline or detached worker fail at the step\'s start, naming it, and do nothing', async () => {
  const held = { repositoryId: 'r1', branch: 'feat/mac', mainWorktreeId: 'kmain', at: 0, server: { id: 'wk1', name: 'mac-mini' } }
  for (const [state, message] of [['offline', 'mac-mini is offline'], ['gone', 'mac-mini is no longer attached to this project']]) {
    for (const kind of ['action.promote', 'action.returnFromPrimary']) {
      const { env, calls } = fakeEnv()
      env.workerState = () => state
      env.primaryFree = async () => { calls.push(['primaryFree']); return true }
      env.promote = async () => { calls.push(['promote']) }
      env.demote = async () => { calls.push(['demote']) }
      const ctx = { ...workerCtx({ id: 'x', kind, config: {} }, env), primary: { claim: () => { calls.push(['claim']); return true }, promoting: () => calls.push(['promoting']) } }
      if (kind === 'action.returnFromPrimary') ctx.run = { ...ctx.run, primary: held }
      await assert.rejects(NODE_HANDLERS[kind].run(ctx), (err) => err instanceof StepError && err.message === message, `${kind} ${state}`)
      assert.deepEqual(calls, [], `${kind} ${state}: nothing ran`)
    }
  }
})

const workerShellEnv = (answer) => {
  const { env, calls } = fakeEnv()
  env.workerState = () => 'online'
  env.workerShell = async (p) => { calls.push(['workerShell', p]); if (answer instanceof Error) throw answer; return answer }
  return { env, calls }
}
const shellNode = { id: 'sh', kind: 'action.shell', config: { command: 'pwd; echo {{ worktree.branch }}', timeoutMinutes: 3 } }

test('2c-2a: Run command on a worker worktree runs there (workerShell), never on home; outputs and the step\'s server as on home', async () => {
  const { env, calls } = workerShellEnv({ exitCode: 0, stdout: '/mac/k\nfeat/x\n', stderr: '', timedOut: false })
  const r = await NODE_HANDLERS['action.shell'].run(workerCtx(shellNode, env))
  assert.deepEqual(calls, [['workerShell', { projectId: 'p1', worktreeId: 'kw', workerName: 'mac-mini', command: 'pwd; echo "${TREK_WF_1}"', timeoutMs: 3 * 60_000, env: { TREK_WF_1: 'feat/x' } }]])
  assert.deepEqual(r, { port: 'next', inputs: { command: 'pwd; echo "${TREK_WF_1}"' }, outputs: { exitCode: 0, stdout: '/mac/k\nfeat/x\n', stderr: '' }, server: { id: 'wk1', name: 'mac-mini' } })
})

test('2c-2a: Run command on a worker: exit code, timeout and stop fail as on home, outputs kept', async () => {
  const fails = async (answer, message) => {
    const { env } = workerShellEnv(answer)
    await assert.rejects(NODE_HANDLERS['action.shell'].run(workerCtx(shellNode, env)), (err) => err instanceof StepError && err.message === message && err.outputs.exitCode === answer.exitCode)
  }
  await fails({ exitCode: 2, stdout: '', stderr: 'no', timedOut: false }, 'the command exited with 2')
  await fails({ exitCode: 137, stdout: '', stderr: '', timedOut: true }, 'the command did not finish within 3 minutes')
  await fails({ exitCode: 130, stdout: '', stderr: '', timedOut: false, stopped: true }, 'the command was stopped')
})

test('2c-2a: Run command on a worker that is offline sends nothing; one that drops mid-call fails with its message', async () => {
  const down = workerShellEnv({ exitCode: 0, stdout: '', stderr: '', timedOut: false })
  down.env.workerState = () => 'offline'
  await assert.rejects(NODE_HANDLERS['action.shell'].run(workerCtx(shellNode, down.env)), (err) => err instanceof StepError && err.message === 'mac-mini is offline')
  assert.deepEqual(down.calls, [])
  const gone = workerShellEnv({ exitCode: 0, stdout: '', stderr: '', timedOut: false })
  gone.env.workerState = () => 'gone'
  await assert.rejects(NODE_HANDLERS['action.shell'].run(workerCtx(shellNode, gone.env)), /mac-mini is no longer attached to this project/)
  const dropped = workerShellEnv(Object.assign(new Error('mac-mini went offline while the command ran'), { code: 'NOT_CONNECTED' }))
  await assert.rejects(NODE_HANDLERS['action.shell'].run(workerCtx(shellNode, dropped.env)), (err) => err instanceof StepError && err.message === 'mac-mini went offline while the command ran')
  const none = fakeEnv()
  await assert.rejects(NODE_HANDLERS['action.shell'].run(workerCtx(shellNode, none.env)), /this server can't run commands on mac-mini/)
  assert.equal(none.calls.some((c) => c[0] === 'shell'), false, 'never on home with the worker\'s path')
})

test('2c-2a: Decide in agent mode on a worker worktree asks the agent on home in a temp folder (cwd null); Jev as before', async () => {
  const agent = decideFake({ agent: ['{"answer":"feature","confidence":0.7,"reason":"r"}'], status: { jev: false, agents: ['claude'], defaultAgent: 'claude' } })
  const base = decideCtx(choice(), agent.env)
  const r = await NODE_HANDLERS['decide.ask'].run({ ...base, project: onWorker, run: { ...base.run, subject: workerSubject } })
  assert.equal(r.port, 'feature')
  assert.deepEqual([agent.calls[0][0], agent.calls[0][1], agent.calls[0][3]], ['agent', 'claude', null], "never the worker's path on home")
  const jev = decideFake({ jev: [JEV_BUG] })
  const j = decideCtx(choice(), jev.env)
  assert.equal((await NODE_HANDLERS['decide.ask'].run({ ...j, project: onWorker, run: { ...j.run, subject: workerSubject } })).port, 'bug')
})

test('2c-1: Create worktree on a worker: no home git, the existing branch first, then a new one; outputs say where', async () => {
  const { env, calls } = fakeEnv()
  env.call = async (projectId, method, params, reason) => {
    calls.push([method, params, reason])
    if (method === 'worktree.create' && params.createBranch === false) throw Object.assign(new Error('no branch named "wf/dev"'), { code: 'GIT_ERROR' })
    if (method === 'worktree.create') return { worktreeId: 'kw9', server: 'wk1' }
    return null
  }
  const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'wf/{{ inputs.env }}', server: 'auto', requires: ['xcode'] }), env))
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [
    ['worktree.create', { repoId: 'r1', branch: 'wf/dev', createBranch: false, server: 'auto', requires: ['xcode'], name: 'dev' }],
    ['worktree.create', { repoId: 'r1', branch: 'wf/dev', createBranch: true, server: 'auto', requires: ['xcode'], name: 'dev' }]
  ])
  assert.deepEqual([r.outputs, r.inputs.used, r.server], [{ worktreeId: 'kw9', branch: 'wf/dev', created: true, pr: null, server: 'wk1' }, 'new', { id: 'wk1', name: 'wk1' }], 'a worker the project does not list is named by its id')
})

test('2c-1: an existing branch on a worker is checked out there; Needs labels with Server empty means auto', async () => {
  const { env, calls } = fakeEnv()
  env.call = async (projectId, method, params) => { calls.push([method, params]); return { worktreeId: 'kw9', server: 'wk1' } }
  const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'fix/old', requires: ['macos'] }), env))
  assert.deepEqual(calls, [['worktree.create', { repoId: 'r1', branch: 'fix/old', createBranch: false, server: 'auto', requires: ['macos'], name: 'old' }]])
  assert.deepEqual([r.outputs.server, r.inputs.used], ['wk1', 'existing'])
})

test('2c-1: Server empty or home is home (saved steps unchanged); its output server is home', async () => {
  for (const server of [undefined, '', 'home']) {
    const { env, calls } = fakeEnv()
    const r = await NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'wf/x', ...(server !== undefined ? { server } : {}) }), env))
    assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['branchState', 'r1'], ['worktree.create', { repoId: 'r1', branch: 'wf/x', createBranch: true, name: 'x' }]], String(server))
    assert.deepEqual([r.outputs.server, r.server, 'server' in r.inputs], ['home', undefined, false], String(server))
  }
})

test('2c-1: a branch a worker row is on is used as it is; the step says where; a placement error fails with its message', async () => {
  const { env, calls } = fakeEnv()
  const r = await NODE_HANDLERS['action.createWorktree'].run(workerCtx(mk({ branch: 'feat/mac' }), env))
  assert.deepEqual(calls, [])
  assert.deepEqual([r.subject, r.outputs.server, r.server], [{ repositoryId: 'r1', worktreeId: 'kw' }, 'wk1', { id: 'wk1', name: 'mac-mini' }])
  const refused = fakeEnv()
  refused.env.call = async () => { throw Object.assign(new Error('no server has xcode'), { code: 'NO_MATCHING_SERVER' }) }
  await assert.rejects(NODE_HANDLERS['action.createWorktree'].run(ctxOf(mk({ branch: 'n/1', server: 'auto', requires: ['xcode'] }), refused.env)), /no server has xcode/)
})

test('2c-2a: a PR source on a worker, auto or Needs labels target: resolved and linked on home, created where the target says', async () => {
  const listed = { ...project, workers: [{ id: 'wk1', url: 'ws://x', name: 'mac-mini', accepting: true }] }
  for (const [cfg, target] of [[{ server: 'wk1' }, { server: 'wk1' }], [{ server: 'auto' }, { server: 'auto' }], [{ requires: ['macos'] }, { server: 'auto', requires: ['macos'] }]]) {
    const { env, calls } = fakeEnv()
    env.call = async (projectId, method, params) => {
      calls.push([method, params])
      if (method === 'pr.resolve') return { url: 'https://github.com/o/r/pull/7', number: 7, label: '#7', providerId: 'github', headBranch: 'feat/pr7' }
      if (method === 'worktree.create') return { worktreeId: 'kw9', server: 'wk1' }
      return null
    }
    const r = await NODE_HANDLERS['action.createWorktree'].run({ ...ctxOf(mk({ source: 'pr', pr: '7', ...cfg }), env), project: listed })
    assert.deepEqual(calls, [
      ['pr.resolve', { repoId: 'r1', input: '7' }],
      ['worktree.create', { repoId: 'r1', branch: 'feat/pr7', createBranch: false, fromPr: 7, prUrl: 'https://github.com/o/r/pull/7', ...target, name: 'pr7' }],
      ['branch.setPr', { repoId: 'r1', branch: 'feat/pr7', pr: 'https://github.com/o/r/pull/7' }]
    ], JSON.stringify(cfg))
    assert.deepEqual([r.outputs.server, r.server, r.inputs.used], ['wk1', { id: 'wk1', name: 'mac-mini' }, 'pr'])
  }
})

test('2c-1: worktree.server is the worker\'s name, or home', () => {
  assert.equal(runValues(project, baseRun).worktree.server, 'home')
  assert.equal(runValues(onWorker, { ...baseRun, subject: { repositoryId: 'r1', worktreeId: 'kw' } }).worktree.server, 'mac-mini')
})

test('2c-2a: Run quick button into a new Global tab for a worker worktree: its paths, with a line naming the worker; home as before', async () => {
  const settings = { globalTerminalButtons: [{ id: 'gb1', label: 'Ask', text: 'Look at [repo_path] and [worktree_path]' }] }
  const row = { ...onWorker.repositories[0].worktrees[0], serverRepoPath: '/mac/repo' }
  const mac = { ...onWorker, settings, repositories: [{ ...onWorker.repositories[0], worktrees: [row] }] }
  const q = { id: 'q', kind: 'action.quickButton', config: { buttonId: 'gb1', where: 'global' } }
  const a = fakeEnv()
  await NODE_HANDLERS['action.quickButton'].run({ ...workerCtx(q, a.env), project: mac })
  assert.equal(a.calls.find((c) => c[0] === 'startSession')[1].prompt, '(paths are on mac-mini)\nLook at /mac/repo and /mac/k')
  const b = fakeEnv()
  await NODE_HANDLERS['action.quickButton'].run({ ...ctxOf(q, b.env), project: { ...project, settings } })
  assert.equal(b.calls.find((c) => c[0] === 'startSession')[1].prompt, 'Look at /repo and /repo-x')
})
