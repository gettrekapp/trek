// scripts/serverWorkflowSubruns.test.mjs — Run workflow: the handler (fake context), then the engine (Task 3)
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine, runChain } from '../server/src/workflows/engine.ts'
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

// ——— the engine (Task 3) ———

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfsub-')); dirs.push(d); return d }
const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const ask = (id = 'ask') => node(id, 'decide.request', { question: 'Go on?', options: [{ key: 'ok', label: 'OK' }, { key: 'no', label: 'No' }] })
/** A workflow: trigger → steps in a line → End (a Request decision's ok goes on, no ends) */
const wf = (id, name, steps, over = {}) => {
  const nodes = [node('t', 'trigger.manual', over.trigger ?? {}), ...steps, node('end', 'logic.end')]
  const edges = []
  nodes.slice(0, -1).forEach((n, i) => {
    const to = nodes[i + 1].id
    if (n.kind === 'decide.request') edges.push(edge(n.id, 'ok', to), edge(n.id, 'no', 'end'))
    else edges.push(edge(n.id, 'next', to))
  })
  return { id, name, enabled: true, version: 1, inputs: over.inputs ?? [], nodes, edges, settings: { concurrency: over.concurrency ?? 'parallel' }, createdAt: 0, updatedAt: 0 }
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
const until = async (fn, what) => { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise((r) => setImmediate(r)) } assert.fail(`never: ${what}`) }
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }

const row = (id, path, branch, isMain = false) => ({ id, name: branch, path, branch, isMain, loaded: true, sessions: [] })

/** `env(projects)`: more of the fake env (a promote and demote) */
function setup(workflows, { env: more } = {}) {
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows, settings: {},
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [row('main1', '/repo', 'main', true), row('wt1', '/x', 'x')] }]
  }
  const projects = new ProjectState({ hub: new TopicHub(), store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const shells = []
  const env = {
    now: () => clock, branchState: async () => 'none', call: async () => null, startSession: () => 's1',
    sessionStatus: () => ({ status: 'done', running: true }),
    shell: async (_command, cwd) => { shells.push(cwd); return { exitCode: 0, stdout: '', stderr: '', timedOut: false } },
    ...(more ? more(projects) : {})
  }
  let ids = 0
  const make = () => new WorkflowEngine({
    projects, runs, env, handlers: NODE_HANDLERS, newId: () => `run${++ids}`, log: () => {},
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const s = { engine: make(), runs, env, projects, shells }
  s.tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } await settle() }
  s.restart = () => { s.engine.stop(); s.engine = make(); s.engine.recover() }
  s.run = (id) => runs.get('p1', id)
  s.all = () => runs.list('p1')
  s.start = (workflowId = 'w1', subject = SUBJECT) => s.engine.start('p1', workflowId, { subject, inputs: {}, by: 'user' }).id
  s.answer = (id, key = 'ok') => s.engine.answer('p1', id, s.run(id).steps.at(-1).nodeId, s.run(id).steps.length - 1, key, 'desktop')
  s.childOf = (id) => s.run(id).steps.find((x) => x.kind === 'action.runWorkflow')?.outputs?.runId
  return s
}

const CHILD_INPUTS = [{ key: 'focus', label: 'Focus', type: 'string', required: true }]

test('engine: without wait the child starts on the same worktree, linked to its parent, and the parent ends', async () => {
  const s = setup([wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', inputs: { focus: 'on {{ worktree.branch }}' } })]), wf('w2', 'Review', [ask()], { inputs: CHILD_INPUTS })])
  const id = s.start()
  const parent = await s.engine.settled('p1', id)
  assert.equal(parent.status, 'succeeded')
  const child = s.run(s.childOf(id))
  assert.deepEqual([child.workflowId, child.trigger.by, child.subject, child.inputs, child.status], ['w2', 'workflow', SUBJECT, { focus: 'on x' }, 'waiting'])
  assert.deepEqual(child.startedByRun, { runId: id, nodeId: 'run1', workflowId: 'w1', workflowName: 'Triage' })
})

test('engine: with wait the parent waits, then goes on with how the child ended', async () => {
  const s = setup([
    wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', inputs: { focus: 'a' }, wait: true }), ask('after')]),
    wf('w2', 'Review', [ask()], { inputs: CHILD_INPUTS })
  ])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  const childId = s.childOf(id)
  assert.equal(s.run(id).wait.runId, childId)
  await until(() => s.run(childId).wait?.kind === 'decision', 'the child waits')
  s.answer(childId, 'no')
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  assert.deepEqual(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs, { runId: childId, status: 'succeeded', error: null })
})

test('engine: a child that ends before the wait is stored settles it at once (arm)', async () => {
  // The child is trigger → End: its loop ends it while the parent's step is still returning its wait
  const s = setup([wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask('after')]), wf('w2', 'Quick', [])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  const childId = s.childOf(id)
  assert.equal(s.run(childId).status, 'succeeded')
  assert.deepEqual(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs, { runId: childId, status: 'succeeded', error: null })
})

test('engine: a failed child → status failed with its error; the parent goes on', async () => {
  const s = setup([
    wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask('after')]),
    wf('w2', 'Broken', [node('sh', 'action.shell', { command: 'false' })])
  ])
  s.env.shell = async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false })
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  const out = s.run(id).steps.find((x) => x.nodeId === 'run1').outputs
  assert.equal(out.status, 'failed')
  assert.match(out.error, /^sh: /)
})

test('engine: the time limit fails the step (timedOut); the child keeps going', async () => {
  const s = setup([wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true, timeoutMinutes: 1 })]), wf('w2', 'Review', [ask()])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  await s.tick(60_000)
  await until(() => s.run(id).status === 'failed', 'the parent failed')
  assert.equal(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs.status, 'timedOut')
  assert.equal(s.run(s.childOf(id)).status, 'waiting')
})

test('engine: cancelling a waiting parent cancels its child, with a note; an unwaited child keeps going', async () => {
  const s = setup([
    wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true })]),
    wf('w3', 'Fire', [node('run1', 'action.runWorkflow', { workflowId: 'w2' }), ask()]),
    wf('w2', 'Review', [ask()])
  ])
  const id = s.start('w1')
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  const childId = s.childOf(id)
  s.engine.cancel('p1', id)
  assert.equal(s.run(id).status, 'cancelled')
  assert.equal(s.run(childId).status, 'cancelled')
  assert.deepEqual(s.run(childId).notes, ['Cancelled with its Triage run'])
  const fire = s.start('w3')
  await until(() => s.run(fire).wait?.kind === 'decision', 'the fire-and-forget parent goes on')
  const other = s.childOf(fire)
  s.engine.cancel('p1', fire)
  assert.equal(s.run(other).status, 'waiting')
})

test('engine: cancelling the child wakes its waiting parent with cancelled', async () => {
  const s = setup([wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask('after')]), wf('w2', 'Review', [ask()])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  s.engine.cancel('p1', s.childOf(id))
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  assert.equal(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs.status, 'cancelled')
})

test('engine: after a restart a waiting parent picks up a child that ended meanwhile', async () => {
  const s = setup([wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask('after')]), wf('w2', 'Review', [ask()])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  const childId = s.childOf(id)
  s.engine.stop()
  // The child ended while the server was down
  const child = s.run(childId)
  delete child.wait
  s.runs.save({ ...child, status: 'succeeded', endedAt: 2_000 })
  s.restart()
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on after the restart')
  assert.equal(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs.status, 'succeeded')
})

test('engine: after a restart a parent whose child is gone fails its step', async () => {
  const s = setup([wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true })]), wf('w2', 'Review', [ask()])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  s.engine.stop()
  const parent = s.run(id)
  s.runs.save({ ...parent, wait: { ...parent.wait, runId: 'nope' } })
  s.restart()
  await until(() => s.run(id).status === 'failed', 'the parent failed')
  assert.match(s.run(id).error, /the workflow run it started is gone/)
})

test('engine: a workflow already in the chain is refused', async () => {
  const s = setup([
    wf('w1', 'A', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true })]),
    wf('w2', 'B', [node('run1', 'action.runWorkflow', { workflowId: 'w1', wait: true })])
  ])
  const id = s.start('w1')
  await until(() => s.all().some((r) => r.workflowId === 'w2' && r.status === 'failed'), 'B refused to start A')
  const b = s.all().find((r) => r.workflowId === 'w2')
  assert.match(b.steps.find((x) => x.nodeId === 'run1').error, /^couldn't start A: A is already running in this chain of workflows \(A → B\)/)
  await until(() => s.run(id).status === 'succeeded', 'A goes on (B failed) and ends')
  assert.equal(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs.status, 'failed')
})

test('engine: a chain at the limit is refused', async () => {
  // w0 → w1 → … → w10, each waiting on the next: the eleventh can't start
  const flows = Array.from({ length: 11 }, (_, i) => wf(`w${i}`, `W${i}`, i < 10 ? [node('run1', 'action.runWorkflow', { workflowId: `w${i + 1}`, wait: true })] : [ask()]))
  const s = setup(flows)
  s.start('w0')
  await until(() => s.all().some((r) => r.workflowId === 'w9' && r.status === 'failed'), 'the tenth refused')
  const tenth = s.all().find((r) => r.workflowId === 'w9')
  assert.match(tenth.steps.find((x) => x.nodeId === 'run1').error, /too many workflows started one another \(at most 10 in a chain\)/)
  assert.ok(!s.all().some((r) => r.workflowId === 'w10'))
})

test('runChain: this run first, then up through its parents', () => {
  const byId = { a: { workflowId: 'w1' }, b: { workflowId: 'w2', startedByRun: { runId: 'a', workflowId: 'w1' } } }
  assert.deepEqual(runChain({ workflowId: 'w3', startedByRun: { runId: 'b', workflowId: 'w2' } }, (id) => byId[id]), ['w3', 'w2', 'w1'])
  assert.deepEqual(runChain({ workflowId: 'w3' }, () => undefined), ['w3'])
})

test('engine: a waiting step refuses while the run holds a main checkout', async () => {
  const s = setup([wf('w1', 'Triage', [ask('hold'), node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true })]), wf('w2', 'Review', [ask()])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'decision', 'the hold step')
  const r = s.run(id)
  s.runs.save({ ...r, primary: { repositoryId: 'r1', branch: 'x', mainWorktreeId: 'wt1', at: 1, moved: [] } })
  s.answer(id)
  await until(() => s.run(id).status === 'failed', 'the step refused')
  assert.match(s.run(id).error, /Return from primary first/)
  assert.equal(s.childOf(id), undefined)
})

/**
 * A fake git for Promote / Return (as serverWorkflowPrimary.test.mjs's): promote removes the worktree and puts its
 * branch in main1; demote, once `gate` resolves, adds `<branch>-back` at /wt/<branch>
 */
function promoteEnv(git) {
  return (projects) => ({
    primaryFree: async () => git.main === 'main',
    async promote(_p, worktreeId) {
      let branch = ''
      projects.apply('p1', (d) => {
        const repo = d.repositories[0]
        branch = repo.worktrees.find((w) => w.id === worktreeId).branch
        repo.worktrees.find((w) => w.isMain).branch = branch
        repo.worktrees = repo.worktrees.filter((w) => w.id !== worktreeId)
      })
      git.main = branch
      return { mainWorktreeId: 'main1', branch, moved: [], notes: [] }
    },
    async demote(_p, _repositoryId, branch) {
      git.demoting = true
      await git.gate
      const id = `${branch}-back`
      projects.apply('p1', (d) => {
        const repo = d.repositories[0]
        repo.worktrees.push(row(id, `/wt/${branch}`, branch))
        repo.worktrees.find((w) => w.isMain).branch = 'main'
      })
      git.main = 'main'
      return { worktreeId: id, path: `/wt/${branch}`, moved: [], notes: [] }
    }
  })
}

test('engine: a child that promotes the worktree: its waiting parent goes on after the return, in the returned worktree', async () => {
  let open
  const git = { main: 'main', demoting: false, gate: new Promise((r) => { open = r }) }
  const s = setup([
    wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), node('sh', 'action.shell', { command: 'ls' }), ask('after')]),
    wf('w2', 'Ship', [node('pr', 'action.promote')])
  ], { env: promoteEnv(git) })
  const id = s.start()
  await until(() => git.demoting, 'the child gives the main checkout back')
  const childId = s.childOf(id)
  assert.equal(s.run(childId).status, 'succeeded')
  await settle()
  // The child ended, but it is still returning: the parent waits
  assert.equal(s.run(id).wait?.kind, 'run')
  open()
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  assert.deepEqual(s.run(childId).subject, { repositoryId: 'r1', worktreeId: 'x-back' })
  assert.deepEqual(s.run(id).subject, { repositoryId: 'r1', worktreeId: 'x-back' })
  assert.equal(s.run(id).concurrencyKey, 'wt1')
  assert.deepEqual(s.shells, ['/wt/x'])
  assert.equal(s.run(id).steps.filter((x) => x.nodeId === 'run1').length, 1)
  assert.equal(s.run(id).steps.find((x) => x.nodeId === 'run1').outputs.status, 'succeeded')
})

test('engine: a parent whose worktree is still there stays on it whatever worktree its child ended on', async () => {
  const s = setup([
    wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), node('sh', 'action.shell', { command: 'ls' }), ask('after')]),
    wf('w2', 'Review', [ask()])
  ])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  const childId = s.childOf(id)
  await until(() => s.run(childId).wait?.kind === 'decision', 'the child waits')
  // As if the child had moved to a worktree it created
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees.push(row('wt2', '/y', 'y')) })
  s.runs.save({ ...s.run(childId), subject: { repositoryId: 'r1', worktreeId: 'wt2' } })
  s.answer(childId, 'no')
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  assert.deepEqual(s.run(id).subject, SUBJECT)
  assert.deepEqual(s.shells, ['/x'])
})

test('engine: cancelling a grandparent cancels down the chain of waited runs, each with its note', async () => {
  const s = setup([
    wf('w1', 'Top', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true })]),
    wf('w2', 'Middle', [node('run1', 'action.runWorkflow', { workflowId: 'w3', wait: true })]),
    wf('w3', 'Bottom', [ask()])
  ])
  const id = s.start('w1')
  await until(() => s.all().some((r) => r.workflowId === 'w3' && r.wait?.kind === 'decision'), 'the grandchild waits')
  const mid = s.childOf(id)
  const low = s.childOf(mid)
  s.engine.cancel('p1', id)
  assert.deepEqual([id, mid, low].map((r) => s.run(r).status), ['cancelled', 'cancelled', 'cancelled'])
  assert.deepEqual(s.run(mid).notes, ['Cancelled with its Top run'])
  assert.deepEqual(s.run(low).notes, ['Cancelled with its Middle run'])
})

test('engine: recover(): a child interrupted on restart wakes its waiting parent listed after it, once', async () => {
  const s = setup([
    wf('w1', 'Triage', [node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask('after')]),
    wf('w2', 'Review', [ask(), node('sh', 'action.shell', { command: 'ls' })])
  ])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'run', 'the run wait')
  const childId = s.childOf(id)
  await until(() => s.run(childId).wait?.kind === 'decision', 'the child waits')
  s.engine.stop()
  // The child was in its shell step when the server stopped, and is listed first
  const child = s.run(childId)
  delete child.wait
  child.steps.at(-1).status = 'succeeded'
  child.steps.at(-1).port = 'ok'
  child.steps.push({ nodeId: 'sh', kind: 'action.shell', status: 'running', startedAt: 500 })
  s.runs.save({ ...child, status: 'running', startedAt: 500 })
  s.restart()
  await until(() => s.run(id).wait?.kind === 'decision', 'the parent went on')
  assert.equal(s.run(childId).status, 'failed')
  const parent = s.run(id)
  assert.equal(parent.steps.filter((x) => x.nodeId === 'run1').length, 1)
  assert.deepEqual(parent.steps.map((x) => x.nodeId), ['t', 'run1', 'after'])
  assert.equal(parent.steps.find((x) => x.nodeId === 'run1').outputs.status, 'failed')
})
