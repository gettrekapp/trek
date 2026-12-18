// scripts/serverWorkflowPrimary.test.mjs — Workflows W6b: the engine's Promote / Return from primary with a fake env (no git):
// the primary wait and its queue, the hold, the subject following it, the automatic return.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine, addRunNote, queuePosition } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'
import { describeRun } from '../server/src/mcp/workflows.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfprimary-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** A Request decision: the run waits there until it is answered (ok goes on, no ends) */
const ask = (id = 'ask') => node(id, 'decide.request', { question: 'Go on?', options: [{ key: 'ok', label: 'OK' }, { key: 'no', label: 'No' }] })
/** trigger → steps in a line → end */
const line = (steps, over = {}) => {
  const nodes = [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')]
  const edges = []
  nodes.slice(0, -1).forEach((n, i) => {
    const to = nodes[i + 1].id
    if (n.kind === 'decide.request') edges.push(edge(n.id, 'ok', to), edge(n.id, 'no', 'end'))
    else edges.push(edge(n.id, 'next', to))
  })
  return { id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'parallel' }, createdAt: 0, updatedAt: 0, ...over }
}
const row = (id, path, branch, isMain = false) => ({ id, name: branch, path, branch, isMain, loaded: true, sessions: [] })
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
const OTHER = { repositoryId: 'r1', worktreeId: 'wt2' }

/** Lets pending promises (checks, loops, returns) run */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
/** Waits, a few hundred turns at most, for `fn()` to be true */
const until = async (fn, what) => {
  for (let i = 0; i < 500; i++) {
    if (fn()) return
    await new Promise((r) => setImmediate(r))
  }
  assert.fail(`never: ${what}`)
}

/**
 * One project, repository r1 with its main checkout main1 (/repo, on main) and worktrees wt1 (/x, branch x) and wt2
 * (/y, branch y). `git` is the fake repository: the main checkout's branch, whether it is dirty, what failed, and what
 * was promoted and returned. The fake promote moves the worktree's sessions to main1 (a "closed…" one is closed) and
 * removes the worktree row; the fake demote adds `<branch>-back` at /wt/<branch> with main1's sessions. Repository r2
 * (main checkout main2 on `git.main2`, worktree wt3 /z branch z) has its own queue. `git.freeGate(n)`, when set, may
 * return a promise the n-th look at a main checkout waits for; `git.hold`, every promote; `git.looks` counts the looks.
 */
function setup(workflows, { env: more = {} } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows,
    settings: { terminalButtons: [{ id: 'b1', label: 'Plan', text: 'Plan [branch]' }] },
    repositories: [
      { id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [row('main1', '/repo', 'main', true), row('wt1', '/x', 'x'), row('wt2', '/y', 'y')] },
      { id: 'r2', name: 'lib', path: '/lib', branchData: {}, worktrees: [row('main2', '/lib', 'main', true), row('wt3', '/z', 'z')] }
    ]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const git = { main: 'main', main2: 'main', dirty: false, failPromote: null, failDemote: null, hold: null, freeGate: null, freeThrows: null, shellExit: 0, shellHang: false, promotes: [], demotes: [], carried: [], looks: 0 }
  const calls = []
  const shells = []
  let sessions = 0
  const env = {
    branchState: async () => 'none',
    now: () => clock,
    call: async (_p, method, params) => { calls.push([method, params]); return null },
    startSession: (p) => {
      const id = p.title === 'closing' ? `closed${++sessions}` : `s${++sessions}`
      projects.apply('p1', (d) => { d.repositories[0].worktrees.find((w) => w.id === p.worktreeId).sessions.push({ id, title: p.title ?? 'Agent', status: 'working', llm: { provider: 'claude' } }) })
      return id
    },
    sessionStatus: () => ({ status: 'done', running: true }),
    shell: async (_command, cwd) => {
      shells.push(cwd)
      if (git.shellHang) await new Promise(() => {})
      return { exitCode: git.shellExit, stdout: '', stderr: '', timedOut: false }
    },
    async primaryFree(_p, repositoryId) {
      git.looks++
      if (git.freeGate) await git.freeGate(git.looks)
      if (git.freeThrows) throw new Error(git.freeThrows)
      return repositoryId === 'r2' ? git.main2 === 'main' : git.main === 'main' && !git.dirty
    },
    async promote(_p, worktreeId, reason) {
      if (git.hold) await git.hold
      if (git.failPromote) throw new Error(git.failPromote)
      let branch = ''
      let repoId = ''
      let moved = []
      projects.apply('p1', (d) => {
        const repo = d.repositories.find((r) => r.worktrees.some((w) => w.id === worktreeId))
        repoId = repo.id
        const wt = repo.worktrees.find((w) => w.id === worktreeId)
        const main = repo.worktrees.find((w) => w.isMain)
        branch = wt.branch
        main.branch = wt.branch
        moved = wt.sessions.filter((x) => !x.id.startsWith('closed')).map((x) => x.id)
        main.sessions.push(...wt.sessions.filter((x) => !x.id.startsWith('closed')))
        repo.worktrees = repo.worktrees.filter((w) => w.id !== worktreeId)
      })
      if (repoId === 'r2') git.main2 = branch
      else git.main = branch
      git.promotes.push([worktreeId, reason])
      return { mainWorktreeId: repoId === 'r2' ? 'main2' : 'main1', branch, moved, notes: ['a note'], ignoredCount: 2 }
    },
    async demote(_p, _repositoryId, branch, reason, _signal, run) {
      git.carried.push(run)
      if (git.main !== branch) throw Object.assign(new Error(`the main checkout isn't on ${branch} any more`), { details: { reason: 'primaryMoved' } })
      if (git.failDemote) throw new Error(git.failDemote)
      const id = `${branch}-back`
      projects.apply('p1', (d) => {
        const repo = d.repositories[0]
        const main = repo.worktrees.find((w) => w.isMain)
        repo.worktrees.push({ ...row(id, `/wt/${branch}`, branch), sessions: main.sessions })
        main.sessions = []
        main.branch = 'main'
      })
      git.main = 'main'
      git.demotes.push([branch, reason])
      return { worktreeId: id, path: `/wt/${branch}`, moved: [], notes: [] }
    },
    ...more
  }
  let ids = 0
  const logs = []
  const make = () => new WorkflowEngine({
    projects, runs, env, handlers: NODE_HANDLERS, newId: () => `run${++ids}`, log: (m) => logs.push(m),
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const s = { engine: make(), projects, runs, git, calls, shells, logs, timers, project: () => projects.require('p1') }
  s.tick = async (ms) => {
    clock += ms
    for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() }
    await settle()
  }
  s.make = make
  s.restart = () => { s.engine.stop(); s.engine = make(); s.engine.recover() }
  s.run = (id) => runs.get('p1', id)
  s.start = (subject = SUBJECT) => s.engine.start('p1', 'w1', { subject, inputs: {}, by: 'user' }).id
  s.answer = (id, key = 'ok') => s.engine.answer('p1', id, s.run(id).steps.at(-1).nodeId, s.run(id).steps.length - 1, key, 'desktop')
  return s
}

test('Promote: a free main checkout is taken at once; the run holds it and acts on it', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.status, 'waiting')
  assert.equal(run.wait.kind, 'decision')
  const pr = run.steps.find((x) => x.nodeId === 'pr')
  assert.deepEqual([pr.status, pr.port, pr.inputs], ['succeeded', 'next', { branch: 'x' }])
  assert.deepEqual(pr.outputs, { branch: 'x', notes: ['a note', 'deleted 2 ignored files and folders with the worktree'] })
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'main1' })
  assert.deepEqual(run.primary, { repositoryId: 'r1', branch: 'x', mainWorktreeId: 'main1', at: 1000, moved: [] })
  assert.equal(run.concurrencyKey, 'wt1')
  assert.deepEqual(s.git.promotes, [['wt1', `workflow Ship run ${run.id}`]])
})

test('Promote waits for a busy main checkout: looked at again every 10 s and on a worktree change; one step record', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  s.git.main = 'other'
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'primary', 'the primary wait')
  assert.deepEqual(s.run(id).wait, { kind: 'primary', repositoryId: 'r1', queuedAt: 1000, timeoutAt: 1000 + 5 * 60_000 })
  assert.equal(s.run(id).steps.at(-1).status, 'waiting')
  await s.tick(10_000)
  assert.equal(s.run(id).wait?.kind, 'primary', 'still busy')
  s.git.main = 'main'
  await s.tick(10_000)
  await until(() => s.run(id).wait?.kind === 'decision', 'the promote after the poll')
  assert.equal(s.run(id).primary.branch, 'x')
  assert.equal(s.run(id).steps.filter((x) => x.nodeId === 'pr').length, 1)
  assert.equal(s.run(id).steps.find((x) => x.nodeId === 'pr').status, 'succeeded')
  // A nudge (a worktree changed) looks at once
  const t = setup([line([node('pr', 'action.promote'), ask()])])
  t.git.dirty = true
  const other = t.start()
  await until(() => t.run(other).wait?.kind === 'primary', 'the second wait')
  t.git.dirty = false
  await t.engine.onWorktreeChange('p1', 'r1')
  await until(() => t.run(other).wait?.kind === 'decision', 'the promote after the nudge')
})

test("Promote's wait times out: the step fails with the minutes", async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  s.git.main = 'other'
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'primary', 'the primary wait')
  await s.tick(5 * 60_000)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'failed')
  assert.equal(run.error, "pr: the main checkout wasn't free within 5 minutes")
  assert.equal(run.steps.at(-1).status, 'failed')
  assert.equal(run.primary, undefined)
})

test("Promote's wait of 1 minute times out: the step says 1 minute", async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 1 }), ask()])])
  s.git.main = 'other'
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'primary', 'the primary wait')
  await s.tick(60_000)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.error, "pr: the main checkout wasn't free within 1 minute")
})

test('the hold keeps the sessions the Promote moved; Return and the automatic return carry only those and the run\'s own', async () => {
  const s = setup([line([node('agent', 'action.startAgent', { prompt: 'go' }), node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'decision', 'the decision')
  assert.deepEqual(s.run(id).primary.moved, ['s1'])
  s.answer(id)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.git.carried, [{ runId: id, moved: ['s1'] }])

  const t = setup([line([node('pr', 'action.promote'), ask()])])
  const a = t.start()
  await t.engine.settled('p1', a)
  t.engine.cancel('p1', a)
  await t.engine.settled('p1', a)
  assert.deepEqual(t.git.carried, [{ runId: a, moved: [] }], 'the automatic return')
})

test('the queue: the oldest waiting run goes first; a new run queues behind the waiting ones even when it is free', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(1)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  assert.deepEqual([queuePosition(s.run(a), s.runs.active()), queuePosition(s.run(b), s.runs.active())], [1, 2])
  // Free now, but nothing has looked yet: C tries at once, can't claim (A and B are ahead) and waits; its wait's own
  // look at the queue then wakes A, the first in line
  s.git.main = 'main'
  await s.tick(1)
  const c = s.start(OTHER)
  await until(() => s.run(c).wait?.kind === 'primary', 'C waits')
  assert.equal(s.run(c).wait.queuedAt, 1002)
  await until(() => s.run(a).wait?.kind === 'decision', 'A takes it')
  assert.equal(s.run(a).primary.branch, 'x')
  assert.deepEqual([s.run(b).wait?.kind, s.run(c).wait?.kind], ['primary', 'primary'])
  assert.deepEqual([queuePosition(s.run(b), s.runs.active()), queuePosition(s.run(c), s.runs.active())], [1, 2])
  assert.equal(queuePosition(s.run(a), s.runs.active()), undefined)
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1'])
})

test('a primary wait survives a restart: re-armed with its queuedAt, then taken', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  s.git.main = 'other'
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'primary', 'the primary wait')
  await s.tick(30_000)
  s.restart()
  await settle()
  assert.deepEqual(s.run(id).wait, { kind: 'primary', repositoryId: 'r1', queuedAt: 1000, timeoutAt: 301_000 })
  s.git.main = 'main'
  await s.engine.onWorktreeChange('p1', 'r1')
  await until(() => s.run(id).wait?.kind === 'decision', 'taken after the restart')
})

test("Promote's refusals: the main checkout itself, a gone worktree, a failed promote (its turn is freed), no env", async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const onMain = await s.engine.settled('p1', s.start({ repositoryId: 'r1', worktreeId: 'main1' }))
  assert.equal(onMain.error, "pr: this run's worktree is already the main checkout")
  s.git.failPromote = 'another promote is changing /repo right now; try again once it is done'
  const failed = await s.engine.settled('p1', s.start())
  assert.equal(failed.error, 'pr: another promote is changing /repo right now; try again once it is done')
  assert.equal(failed.primary, undefined)
  s.git.failPromote = null
  const ok = await s.engine.settled('p1', s.start())
  assert.equal(ok.wait?.kind, 'decision', 'the failed run did not keep the turn')
  // wt2's run waits behind a busy main checkout; meanwhile wt2 goes away
  const t = setup([line([node('pr', 'action.promote'), ask()])])
  t.git.main = 'other'
  const gone = t.start(OTHER)
  await until(() => t.run(gone).wait?.kind === 'primary', 'the wait')
  t.projects.apply('p1', (d) => { d.repositories[0].worktrees.find((w) => w.id === 'wt2').missing = true })
  t.git.main = 'main'
  await t.engine.onWorktreeChange('p1', 'r1')
  await until(() => t.run(gone).status === 'failed', 'the gone worktree fails it')
  assert.equal(t.run(gone).error, "pr: this run's worktree is gone")
  const u = setup([line([node('pr', 'action.promote'), ask()])], { env: { promote: undefined } })
  assert.equal((await u.engine.settled('p1', u.start())).error, "pr: this server can't promote from a workflow")
})

test('Promote with On error continue: a failed promote leaves no hold and the run goes on', async () => {
  const s = setup([line([node('pr', 'action.promote', {}, { onError: 'continue' }), ask()])])
  s.git.failPromote = 'boom'
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.wait?.kind, 'decision')
  assert.deepEqual([run.steps.find((x) => x.nodeId === 'pr').status, run.steps.find((x) => x.nodeId === 'pr').error], ['failed', 'boom'])
  assert.equal(run.primary, undefined)
  assert.deepEqual(run.subject, SUBJECT)
})

/** A promise and its resolve: a gate a test opens */
const gate = () => { let open; const p = new Promise((r) => { open = r }); return { p, open } }

test('a promote that throws while woken frees its turn: the next run in line takes the main checkout', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(1)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  s.git.main = 'main'
  s.git.failPromote = 'GIT_ERROR: boom'
  await s.engine.onWorktreeChange('p1', 'r1')
  await until(() => s.run(a).status === 'failed', 'A fails')
  assert.equal(s.run(a).error, 'pr: GIT_ERROR: boom')
  // B was woken by A's released turn, and failed too (the same fake failure): nobody kept a turn
  await until(() => s.run(b).status === 'failed', 'B was woken and tried')
  s.git.failPromote = null
  const c = s.start(SUBJECT)
  assert.equal((await s.engine.settled('p1', c)).wait?.kind, 'decision', 'no stale turn: C takes it at once')
})

test('a cancelled waiting run leaves the queue: the next one takes the main checkout', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(1)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  assert.equal(queuePosition(s.run(b), s.runs.active()), 2)
  s.engine.cancel('p1', a)
  assert.equal(s.run(a).status, 'cancelled')
  assert.equal(queuePosition(s.run(b), s.runs.active()), 1)
  s.git.main = 'main'
  await s.engine.onWorktreeChange('p1', 'r1')
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes it')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt2'])
  // B's own timeout timer and the cancelled A's are gone; the poll's next look finds nobody waiting
  await s.tick(60 * 60_000)
  assert.equal(s.run(b).wait?.kind, 'decision')
})

test('a woken run cancelled while it looks again leaves no stale turn', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(1)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  s.git.main = 'main'
  // The queue's look passes; A is woken and its own look (in its Promote step, the next one) is held at the gate
  const g = gate()
  const before = s.git.looks
  s.git.freeGate = (n) => (n === before + 2 ? g.p : null)
  await s.engine.onWorktreeChange('p1', 'r1')
  await until(() => s.run(a).status === 'running' && s.git.looks === before + 2, 'A is woken and looks')
  // Woken but not promoted: a new run can't jump in
  const c = s.start(OTHER)
  await until(() => s.run(c).wait?.kind === 'primary', 'C waits behind')
  assert.equal(s.git.looks, before + 2, 'C did not even look: A has the turn')
  s.engine.cancel('p1', a)
  g.open()
  await until(() => s.run(b).wait?.kind === 'decision', 'B, next in line, takes it')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt2'])
  assert.equal(s.run(a).status, 'cancelled')
  assert.equal(s.run(a).primary, undefined)
  assert.equal(s.run(c).wait?.kind, 'primary', 'C still waits (B holds the main checkout now)')
})

test('a run woken while its loop is still winding down, then cancelled before the loop starts again, frees its turn', async () => {
  // The window between wake() and the loop re-entering is only open when the run's previous loop hasn't finished
  // (kick() then defers to `again`); timing can't reach it here, so this holds the run as still moving (engine internals)
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  s.engine.moving.add(a)
  s.git.main = 'main'
  await s.engine.onWorktreeChange('p1', 'r1')
  assert.equal(s.run(a).status, 'running', 'woken')
  assert.equal(s.engine.taking.size, 1, 'its turn is taken before its loop starts')
  s.engine.cancel('p1', a)
  assert.equal(s.engine.taking.size, 0, 'the cancel released the turn')
  assert.equal(s.engine.woken.size, 0)
  s.engine.moving.delete(a)
  s.engine.again.delete(a)
  const b = await s.engine.settled('p1', s.start(OTHER))
  assert.equal(b.wait?.kind, 'decision', 'the next run takes the main checkout at once')
})

test('a run cancelled mid-promote keeps its turn until the promote is done; nobody promotes over it', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const g = gate()
  s.git.hold = g.p
  const a = s.start(SUBJECT)
  await until(() => s.git.looks === 1, 'A looks')
  await settle()
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits behind the promote in flight')
  s.engine.cancel('p1', a)
  await s.engine.onWorktreeChange('p1', 'r1')
  await settle()
  assert.equal(s.run(b).wait?.kind, 'primary', 'the turn is still the cancelled promote\'s')
  s.git.hold = null
  g.open()
  // A's promote went through, then A (cancelled) gave the main checkout back (W6b, Task 6), so B takes it
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes it once A returned it')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1', 'wt2'])
  assert.deepEqual(s.git.demotes.map(([branch]) => branch), ['x'])
  assert.deepEqual([s.run(a).status, s.run(a).notes, s.run(a).primary], ['cancelled', ['x was promoted after the run was cancelled', 'Returned x from the main checkout to /wt/x'], undefined])
})

test('a stopped engine mid-promote: the finished promote is kept; the next engine goes on and the queue is not stuck', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const g = gate()
  s.git.hold = g.p
  const a = s.start(SUBJECT)
  await until(() => s.git.looks === 1, 'A looks')
  await settle()
  s.engine.stop()
  s.git.hold = null
  g.open()
  await settle()
  const stored = s.run(a)
  assert.equal(stored.status, 'running')
  assert.equal(stored.steps.find((x) => x.nodeId === 'pr').status, 'succeeded')
  assert.equal(stored.primary.branch, 'x')
  s.engine = s.make()
  s.engine.recover()
  await until(() => s.run(a).wait?.kind === 'decision', 'A goes on after the restart')
  // wt2's run on the same repository waits (A holds it); r2's run is not blocked by it
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  const other = s.start({ repositoryId: 'r2', worktreeId: 'wt3' })
  const run = await s.engine.settled('p1', other)
  assert.equal(run.wait?.kind, 'decision')
  assert.deepEqual(run.primary, { repositoryId: 'r2', branch: 'z', mainWorktreeId: 'main2', at: 1000, moved: [] })
})

test('two repositories have their own queues: a wait or a promote in flight on one never blocks the other', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits on r1')
  const b = await s.engine.settled('p1', s.start({ repositoryId: 'r2', worktreeId: 'wt3' }))
  assert.equal(b.wait?.kind, 'decision', 'B took r2 at once')
  assert.equal(b.primary.repositoryId, 'r2')
  assert.equal(queuePosition(s.run(a), s.runs.active()), 1)
  // A promote in flight on r1 (A woken) doesn't stop a run on r2 either
  const t = setup([line([node('pr', 'action.promote'), ask()])])
  const g = gate()
  t.git.hold = g.p
  const c = t.start(SUBJECT)
  await until(() => t.git.looks === 1, 'C looks')
  await settle()
  t.git.hold = null
  const d = await t.engine.settled('p1', t.start({ repositoryId: 'r2', worktreeId: 'wt3' }))
  assert.equal(d.wait?.kind, 'decision')
  g.open()
  await until(() => t.run(c).wait?.kind === 'decision', 'C finishes')
})

test('workflowRun.get says a waiting run\'s place in line without storing it', async () => {
  const { workflowHandlers } = await import('../server/src/workflows/workflowHandlers.ts')
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(1)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  const ctx = { projects: s.projects, workflows: s.engine, workflowRuns: s.runs }
  const got = workflowHandlers['workflowRun.get']({ projectId: 'p1', runId: b }, ctx)
  assert.equal(got.run.wait.position, 2)
  assert.equal(s.run(b).wait.position, undefined)
})

test('a blocked main checkout says why: the run summaries, the last run, workflowRun.get and .list carry it until it is free', async () => {
  const { workflowHandlers } = await import('../server/src/workflows/workflowHandlers.ts')
  let s
  const primaryBlock = async (_p, repositoryId) => {
    s.git.looks++
    if (repositoryId === 'r2') return null
    if (s.git.main !== 'main') return { reason: 'branch', branch: s.git.main, want: 'main' }
    return s.git.dirty ? { reason: 'changes', count: 3 } : null
  }
  s = setup([line([node('pr', 'action.promote'), ask()])], { env: { primaryBlock } })
  s.git.dirty = true
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(1)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  const summary = (id) => s.project().workflowRuns?.find((r) => r.id === id)
  await until(() => summary(a)?.blocked, 'the block on the summary')
  assert.deepEqual(summary(a).blocked, { reason: 'changes', count: 3 })
  assert.deepEqual(summary(b).blocked, { reason: 'changes', count: 3 }, 'every run waiting for that checkout')
  assert.deepEqual(s.project().workflows[0].lastRun.blocked, { reason: 'changes', count: 3 })
  const ctx = { projects: s.projects, workflows: s.engine, workflowRuns: s.runs }
  assert.deepEqual(workflowHandlers['workflowRun.get']({ projectId: 'p1', runId: a }, ctx).run.wait.blocked, { reason: 'changes', count: 3 })
  assert.equal(s.run(a).wait.blocked, undefined, 'never stored')
  assert.deepEqual(workflowHandlers['workflowRun.list']({ projectId: 'p1' }, ctx).runs.find((r) => r.id === a).blocked, { reason: 'changes', count: 3 })
  // Another reason: republished at the next look
  s.git.dirty = false
  s.git.main = 'hotfix'
  await s.tick(10_000)
  await until(() => summary(a)?.blocked?.reason === 'branch', 'the new reason')
  assert.deepEqual(summary(a).blocked, { reason: 'branch', branch: 'hotfix', want: 'main' })
  // Free: A goes; its summary has no block any more
  s.git.main = 'main'
  await s.tick(10_000)
  await until(() => s.run(a).wait?.kind === 'decision', 'A promoted')
  assert.equal(summary(a).blocked, undefined)
  assert.equal(workflowHandlers['workflowRun.get']({ projectId: 'p1', runId: a }, ctx).run.wait.blocked, undefined)
  // B still waits (A holds the checkout, on branch x): the queue looks again and says so
  await s.tick(10_000)
  await until(() => summary(b)?.blocked?.reason === 'branch', "B's block")
  assert.deepEqual(summary(b).blocked, { reason: 'branch', branch: 'x', want: 'main' })
  // The project forgotten: its blocks go too
  s.engine.forgetProject('p1')
  assert.equal(s.engine.blockedOf(s.run(b)), undefined)
})

test('a restart before the promote began puts the run back in line with its queuedAt; then it is taken', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  const g = gate()
  s.git.freeGate = (n) => (n === 1 ? g.p : null)
  await s.tick(500)
  const a = s.start(SUBJECT)
  await until(() => s.git.looks === 1, 'A looks (held)')
  await s.tick(20_000)
  // Busy by the restart, so the re-armed wait stays in line
  s.git.main = 'other'
  s.restart()
  g.open()
  await settle()
  const run = s.run(a)
  assert.equal(run.status, 'waiting')
  assert.deepEqual(run.wait, { kind: 'primary', repositoryId: 'r1', queuedAt: 1500, timeoutAt: 1500 + 5 * 60_000 })
  assert.equal(run.steps.length, 2)
  assert.equal(run.steps.at(-1).status, 'waiting')
  assert.equal(run.steps.at(-1).promotingAt, undefined)
  s.git.main = 'main'
  await s.engine.onWorktreeChange('p1', 'r1')
  await until(() => s.run(a).wait?.kind === 'decision', 'taken after the restart')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1'])
})

test('a restart before the promote began, after its time limit: the rebuilt wait times out at once', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  const g = gate()
  s.git.freeGate = (n) => (n === 1 ? g.p : null)
  const a = s.start(SUBJECT)
  await until(() => s.git.looks === 1, 'A looks (held)')
  await s.tick(6 * 60_000)
  s.restart()
  g.open()
  await s.tick(0)
  const run = await s.engine.settled('p1', a)
  assert.equal(run.status, 'failed')
  assert.equal(run.error, "pr: the main checkout wasn't free within 5 minutes")
  assert.deepEqual(s.git.promotes, [])
})

test('a restart once the promote began interrupts the step (promotingAt is set before env.promote)', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const g = gate()
  s.git.hold = g.p
  const a = s.start(SUBJECT)
  await until(() => s.git.looks === 1, 'A looks')
  await settle()
  assert.equal(s.run(a).steps.at(-1).promotingAt, 1000, 'stored before the promote starts')
  s.restart()
  await settle()
  const run = s.run(a)
  assert.equal(run.status, 'failed')
  assert.equal(run.error, 'pr: the server stopped during this step')
  assert.equal(run.steps.at(-1).status, 'interrupted')
  s.git.hold = null
  g.open()
  await settle()
})

test('a run cancelled while its Promote only looks frees its turn at once and never promotes', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const g = gate()
  s.git.freeGate = (n) => (n === 1 ? g.p : null)
  const a = s.start(SUBJECT)
  await until(() => s.git.looks === 1, 'A looks (held)')
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits behind A\'s turn')
  s.engine.cancel('p1', a)
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes it before A\'s look returns')
  g.open()
  await settle()
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt2'], "A's handler saw the cancel before promoting")
  assert.equal(s.run(a).status, 'cancelled')
  assert.equal(s.run(a).steps.at(-1).promotingAt, undefined)
})

test('a woken run whose own look says busy goes back in line, still first, without waking again at once', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  const before = s.git.looks
  // The queue's look sees it free; by A's own look someone has taken it again
  s.git.main = 'main'
  s.git.freeGate = (n) => { if (n === before + 2) s.git.main = 'other'; return null }
  await s.engine.onWorktreeChange('p1', 'r1')
  await until(() => s.git.looks === before + 2, 'A looked')
  // Free again at once: a re-check right after A's release would wake it again; only the poll or a nudge may
  s.git.main = 'main'
  s.git.freeGate = null
  await settle()
  assert.equal(s.git.looks, before + 2, 'no look right after the release')
  const run = s.run(a)
  assert.deepEqual(run.wait, { kind: 'primary', repositoryId: 'r1', queuedAt: 1000, timeoutAt: 301_000 })
  assert.equal(run.steps.length, 2)
  assert.equal(queuePosition(run, s.runs.active()), 1)
  await s.tick(10_000)
  await until(() => s.run(a).wait?.kind === 'decision', 'the poll wakes it')
})

test("primaryFree failing: the step waits instead of failing; the queue logs it once until a look works", async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.freeThrows = 'git status failed'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  await s.tick(10_000)
  await s.tick(10_000)
  const logged = () => s.logs.filter((m) => m.includes('git status failed')).length
  assert.equal(logged(), 1)
  s.git.freeThrows = null
  s.git.main = 'other'
  await s.tick(10_000)
  s.git.freeThrows = 'again'
  await s.tick(10_000)
  assert.equal(s.logs.filter((m) => m.includes('again')).length, 1, 'logged again after a look that worked')
  s.git.freeThrows = null
  s.git.main = 'main'
  await s.tick(10_000)
  await until(() => s.run(a).wait?.kind === 'decision', 'taken')
})

test('stop() clears the poll; forgetProject drops the project\'s woken runs, turns and failed looks', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  const poll = s.engine.poll
  assert.ok(poll)
  s.engine.stop()
  assert.equal(s.engine.poll, undefined)
  assert.equal(poll.cleared, true)
  const t = setup([line([node('pr', 'action.promote'), ask()])])
  t.git.main = 'other'
  const b = t.start(SUBJECT)
  await until(() => t.run(b).wait?.kind === 'primary', 'B waits')
  t.engine.moving.add(b)
  t.git.main = 'main'
  await t.engine.onWorktreeChange('p1', 'r1')
  assert.equal(t.engine.woken.size, 1)
  t.engine.freeFailed.add('p1\nr1')
  t.engine.freeFailed.add('p2\nr1')
  t.engine.forgetProject('p1')
  assert.equal(t.engine.woken.size, 0)
  assert.equal(t.engine.taking.size, 0)
  assert.deepEqual([...t.engine.freeFailed], ['p2\nr1'], "forgetProject drops only the project's failed looks")
})

test('a wake whose save fails takes no turn and keeps the timer: the next look wakes it', async () => {
  const s = setup([line([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])])
  s.git.main = 'other'
  const a = s.start(SUBJECT)
  await until(() => s.run(a).wait?.kind === 'primary', 'A waits')
  const save = s.runs.save.bind(s.runs)
  let failed = 0
  s.runs.save = (run) => {
    if (failed === 0 && run.id === a && run.status === 'running') { failed++; throw new Error('disk full') }
    return save(run)
  }
  s.git.main = 'main'
  await s.engine.onWorktreeChange('p1', 'r1')
  await settle()
  assert.equal(failed, 1)
  assert.equal(s.engine.taking.size, 0, 'no stale turn')
  assert.equal(s.engine.woken.size, 0)
  assert.ok(s.engine.armed.has(a), 'its time limit is still armed')
  assert.equal(s.run(a).wait?.kind, 'primary')
  assert.ok(s.logs.some((m) => m.includes('disk full')))
  await s.tick(10_000)
  await until(() => s.run(a).wait?.kind === 'decision', 'the poll wakes it')
})

test('Return from primary: the branch back in a new worktree; later steps follow the subject; a moved session is still reached', async () => {
  const s = setup([line([
    node('agent', 'action.startAgent', { prompt: 'go' }),
    node('pr', 'action.promote'),
    node('qb', 'action.quickButton', { buttonId: 'b1', where: 'step', from: 'agent' }),
    node('sh1', 'action.shell', { command: 'ls' }),
    node('ret', 'action.returnFromPrimary'),
    node('sh2', 'action.shell', { command: 'ls' })
  ])])
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.status, 'succeeded', run.error)
  const step = (id) => run.steps.find((x) => x.nodeId === id)
  // The agent's session moved to the main checkout with its id: Run quick button reached it there, [branch] its branch
  assert.equal(step('qb').sessionId, 's1')
  assert.deepEqual(s.calls.filter(([m]) => m === 'session.sendPrompt'), [['session.sendPrompt', { sessionId: 's1', text: 'Plan x' }]])
  assert.deepEqual(s.shells, ['/repo', '/wt/x'])
  assert.deepEqual([step('ret').inputs, step('ret').outputs], [{ branch: 'x' }, { worktreeId: 'x-back', notes: [] }])
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'x-back' })
  assert.equal(run.primary, undefined)
  assert.deepEqual(s.git.demotes, [['x', `workflow Ship run ${run.id}`]])
  assert.equal(run.notes, undefined, 'nothing left to return when it ended')
})

test("a session the promote closed is gone for a later step", async () => {
  const s = setup([line([
    node('agent', 'action.startAgent', { prompt: 'go', title: 'closing' }),
    node('pr', 'action.promote'),
    node('qb', 'action.quickButton', { buttonId: 'b1', where: 'step', from: 'agent' })
  ])])
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.status, 'failed')
  assert.equal(run.error, "qb: step agent's session is gone")
})

test("Return's refusals: no hold; a failed demote keeps the hold. The main checkout changed meanwhile: nothing to return, it succeeds (the hold goes)", async () => {
  const noHold = setup([line([node('pr', 'action.promote', {}, { onError: 'continue' }), node('ret', 'action.returnFromPrimary')])])
  noHold.git.failPromote = 'boom'
  const a = await noHold.engine.settled('p1', noHold.start())
  assert.equal(a.error, "ret: this run doesn't have the main checkout")

  const moved = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const id = moved.start()
  await moved.engine.settled('p1', id)
  moved.git.main = 'main' // someone put the main checkout back by hand
  moved.answer(id)
  const b = await moved.engine.settled('p1', id)
  assert.equal(b.status, 'succeeded')
  const bRet = b.steps.find((x) => x.nodeId === 'ret')
  assert.deepEqual([bRet.status, bRet.port, bRet.outputs], ['succeeded', 'next', { worktreeId: null, notes: ["the main checkout isn't on x any more; nothing to return"] }])
  assert.equal(b.primary, undefined)
  assert.deepEqual(moved.git.demotes, [])

  const stuck = setup([line([node('pr', 'action.promote'), node('ret', 'action.returnFromPrimary', {}, { onError: 'continue' }), ask('ask2')])])
  stuck.git.failDemote = '/wt/x already exists'
  const c = await stuck.engine.settled('p1', stuck.start())
  assert.equal(c.wait?.kind, 'decision')
  assert.deepEqual([c.steps.find((x) => x.nodeId === 'ret').status, c.steps.find((x) => x.nodeId === 'ret').error], ['failed', '/wt/x already exists'])
  assert.equal(c.primary?.branch, 'x', 'still held')
})

test('the queue moves on a Return: the next run in line takes the main checkout', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const a = s.start(SUBJECT)
  await s.engine.settled('p1', a)
  assert.equal(s.run(a).primary.branch, 'x')
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits behind A')
  s.answer(a)
  await until(() => s.run(a).status === 'succeeded', 'A returns and ends')
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes it')
  assert.equal(s.run(b).primary.branch, 'y')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1', 'wt2'])
})

/** Someone returned A's branch x from a window: the main checkout is back on main, x in a new worktree (`id`, or none) */
const returnedByHand = (s, id) => {
  s.git.main = 'main'
  s.projects.apply('p1', (d) => {
    const repo = d.repositories[0]
    repo.worktrees.find((w) => w.isMain).branch = 'main'
    if (id) repo.worktrees.push(row(id, '/xw', 'x'))
  })
}

test("a Return that finds the main checkout moved succeeds: the run follows its branch to its worktree; the next in line goes at once", async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary'), node('sh', 'action.shell', { command: 'ls' }), ask('after')])])
  const a = s.start(SUBJECT)
  await s.engine.settled('p1', a)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits behind A')
  returnedByHand(s, 'x-win')
  s.answer(a)
  // No timer tick, no worktree nudge: dropping the hold looks at the queue
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes the main checkout')
  const run = s.run(a)
  assert.equal(run.wait?.kind, 'decision')
  const ret = run.steps.find((x) => x.nodeId === 'ret')
  assert.deepEqual([ret.status, ret.port, ret.error], ['succeeded', 'next', undefined])
  assert.deepEqual(ret.outputs, { worktreeId: 'x-win', notes: ['x is already back in a worktree (/xw); nothing to return'] })
  assert.equal(run.primary, undefined)
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'x-win' })
  assert.equal(s.run(b).primary.branch, 'y')
  assert.deepEqual(s.shells, ['/xw'], 'the next step ran in the worktree that has the branch')
})

test("a Return that finds the main checkout moved, the branch nowhere: it succeeds with no subject; worktree steps fail, Shell never runs at the project root", async () => {
  const s = setup([line([
    node('pr', 'action.promote'), ask(),
    node('ret', 'action.returnFromPrimary', {}, { onError: 'continue' }),
    node('agent', 'action.startAgent', { prompt: 'go' }, { onError: 'continue' }),
    node('qb', 'action.quickButton', { buttonId: 'b1', where: 'new' }, { onError: 'continue' }),
    node('sh', 'action.shell', { command: 'ls' }, { onError: 'continue' }),
    node('note', 'action.setNote', { note: 'n', mode: 'replace' }, { onError: 'continue' }),
    node('pr2', 'action.promote', {}, { onError: 'continue' }),
    ask('ask2')
  ])])
  const a = s.start(SUBJECT)
  await s.engine.settled('p1', a)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits behind A')
  returnedByHand(s, null)
  s.answer(a)
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes the main checkout')
  const run = await s.engine.settled('p1', a)
  assert.equal(run.wait?.kind, 'decision')
  assert.equal(run.steps.at(-1).nodeId, 'ask2')
  const step = (id) => run.steps.find((x) => x.nodeId === id)
  assert.deepEqual([step('ret').status, step('ret').port, step('ret').outputs?.worktreeId], ['succeeded', 'next', null])
  assert.equal(run.primary, undefined)
  assert.equal(run.subject, null)
  assert.equal(step('agent').error, "this run's worktree is gone")
  assert.equal(step('qb').error, "this run's worktree is gone")
  assert.equal(step('sh').error, 'this run has no worktree (or its worktree is gone)')
  assert.equal(step('note').error, 'this run has no worktree (or its worktree is gone)')
  assert.equal(step('pr2').error, "this run's worktree is gone")
  assert.deepEqual(s.shells, [])
  assert.deepEqual(s.calls.filter(([m]) => m !== 'session.sendPrompt'), [])
  assert.equal(s.project().globalSessions.length, 0, 'no Global session started instead')
})

test('a run cancelled while its Return demotes: the queue looks at once when the demote is done', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const a = s.start(SUBJECT)
  await s.engine.settled('p1', a)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits behind A')
  let release
  const gate = new Promise((r) => { release = r })
  const demote = s.engine.deps.env.demote
  s.engine.deps.env.demote = async (...args) => { await gate; return demote(...args) }
  s.answer(a)
  await settle()
  s.engine.cancel('p1', a)
  release()
  // No timer tick, no worktree nudge
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes the main checkout')
})

// ——— Task 6: the automatic return, run notes and recovery ———

const RETURNED = 'Returned x from the main checkout to /wt/x'
const LATE = 'x was promoted after the run was cancelled'

test('the automatic return: a run that ends holding the main checkout gives it back (succeeded, failed)', async () => {
  const s = setup([line([node('pr', 'action.promote')])])
  const ok = await s.engine.settled('p1', s.start())
  assert.equal(ok.status, 'succeeded')
  assert.deepEqual(ok.notes, [RETURNED])
  assert.equal(ok.primary, undefined)
  assert.deepEqual(ok.subject, { repositoryId: 'r1', worktreeId: 'x-back' })
  assert.deepEqual(s.git.demotes, [['x', `workflow Ship run ${ok.id}`]])

  const t = setup([line([node('pr', 'action.promote'), node('sh', 'action.shell', { command: 'false' })])])
  t.git.shellExit = 1
  const failed = await t.engine.settled('p1', t.start())
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'sh: the command exited with 1')
  assert.deepEqual(failed.notes, [RETURNED])
})

test('the automatic return on cancel; and its notes when the checkout moved or the demote failed (the hold goes either way)', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const id = s.start()
  await s.engine.settled('p1', id)
  s.engine.cancel('p1', id)
  const run = await s.engine.settled('p1', id)
  assert.deepEqual([run.status, run.notes, run.primary], ['cancelled', [RETURNED], undefined])

  const moved = setup([line([node('pr', 'action.promote'), ask()])])
  const m = moved.start()
  await moved.engine.settled('p1', m)
  moved.git.main = 'main'
  moved.engine.cancel('p1', m)
  const mr = await moved.engine.settled('p1', m)
  assert.deepEqual([mr.notes, mr.primary, moved.git.demotes], [["the main checkout isn't on x any more; nothing to return"], undefined, []])

  const broken = setup([line([node('pr', 'action.promote'), ask()])])
  broken.git.failDemote = 'boom'
  const b = broken.start()
  await broken.engine.settled('p1', b)
  broken.engine.cancel('p1', b)
  const br = await broken.engine.settled('p1', b)
  assert.deepEqual([br.status, br.notes, br.primary], ['cancelled', ["Couldn't return x from the main checkout: boom"], undefined])
  assert.deepEqual(br.subject, { repositoryId: 'r1', worktreeId: 'main1' }, 'the branch stays in the main checkout')
})

test('the queue moves after an automatic return', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const a = s.start(SUBJECT)
  await s.engine.settled('p1', a)
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  s.engine.cancel('p1', a)
  await until(() => s.run(b).wait?.kind === 'decision', 'B takes it after A returned')
  assert.equal(s.run(b).primary.branch, 'y')
})

test('a run cancelled while its Promote runs keeps what the promote did, then gives it back', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  let release
  s.git.hold = new Promise((r) => { release = r })
  const id = s.start()
  await settle()
  assert.deepEqual(s.run(id).primary, { repositoryId: 'r1', branch: 'x', mainWorktreeId: 'main1', at: 1000, promoting: true }, 'a provisional hold, stored before the promote')
  const waiting = s.engine.settled('p1', id)
  s.engine.cancel('p1', id)
  assert.equal(s.run(id).status, 'cancelled')
  assert.deepEqual(s.git.demotes, [], 'no return while the promote is in flight')
  release()
  const run = await waiting
  assert.deepEqual([run.status, run.notes, run.primary], ['cancelled', [LATE, RETURNED], undefined])
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'x-back' })
  assert.deepEqual([s.git.promotes.length, s.git.demotes.length], [1, 1])
})

test('a run cancelled while its Promote runs, the promote then failing: no hold, nothing given back', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  let release
  s.git.hold = new Promise((r) => { release = r })
  s.git.failPromote = 'another promote is changing it right now'
  const id = s.start()
  await settle()
  s.engine.cancel('p1', id)
  release()
  const run = await s.engine.settled('p1', id)
  await settle()
  assert.deepEqual([run.status, run.primary, run.notes, s.git.demotes], ['cancelled', undefined, undefined, []])
  assert.equal(s.run(id).primary, undefined)
})

test('a promote that throws drops its provisional hold (the step fails as before)', async () => {
  const s = setup([line([node('pr', 'action.promote', {}, { onError: 'continue' }), ask()])])
  s.git.failPromote = 'nope'
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.wait?.kind, 'decision')
  assert.equal(run.primary, undefined)
  assert.equal(run.steps.find((x) => x.nodeId === 'pr').error, 'nope')
})

test('a run cancelled while its Return demotes: the success clears the hold and moves the subject; no second return', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const a = s.start()
  await s.engine.settled('p1', a)
  let release
  const gate = new Promise((r) => { release = r })
  const demote = s.engine.deps.env.demote
  s.engine.deps.env.demote = async (...args) => { await gate; return demote(...args) }
  s.answer(a)
  await settle()
  const waiting = s.engine.settled('p1', a)
  s.engine.cancel('p1', a)
  release()
  const run = await waiting
  await settle()
  assert.deepEqual([run.status, run.primary, run.notes], ['cancelled', undefined, undefined])
  assert.deepEqual(s.run(a).subject, { repositoryId: 'r1', worktreeId: 'x-back' })
  assert.deepEqual(s.git.demotes.map(([b]) => b), ['x'])
})

test("a run cancelled while its Return demotes, the checkout having moved: the hold goes, the run follows its branch", async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const a = s.start()
  await s.engine.settled('p1', a)
  let release
  const gate = new Promise((r) => { release = r })
  const demote = s.engine.deps.env.demote
  s.engine.deps.env.demote = async (...args) => { await gate; return demote(...args) }
  s.answer(a)
  await settle()
  s.engine.cancel('p1', a)
  // Someone returned it from a window meanwhile: the branch is in worktree x-win
  s.git.main = 'main'
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees.push(row('x-win', '/win/x', 'x')) })
  release()
  await until(() => s.run(a).primary === undefined, 'the hold dropped')
  await settle()
  assert.deepEqual(s.run(a).subject, { repositoryId: 'r1', worktreeId: 'x-win' })
  assert.deepEqual([s.run(a).notes, s.git.demotes], [undefined, []])
})

test('a run cancelled while its Return demotes, the demote failing: the automatic return tries again', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const a = s.start()
  await s.engine.settled('p1', a)
  let release
  const gate = new Promise((r) => { release = r })
  const demote = s.engine.deps.env.demote
  let tries = 0
  s.engine.deps.env.demote = async (...args) => {
    if (++tries === 1) { await gate; throw new Error('/wt/x already exists') }
    return demote(...args)
  }
  s.answer(a)
  await settle()
  const waiting = s.engine.settled('p1', a)
  s.engine.cancel('p1', a)
  release()
  const run = await waiting
  assert.deepEqual([run.status, run.notes, run.primary, tries], ['cancelled', [RETURNED], undefined, 2])
})

test('a stop while a cancelled run promotes: the hold is stored on the ended run and the next engine gives it back', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  let release
  s.git.hold = new Promise((r) => { release = r })
  const id = s.start()
  await settle()
  s.engine.cancel('p1', id)
  s.engine.stop()
  release()
  await settle()
  assert.deepEqual([s.run(id).status, s.run(id).primary?.branch, s.git.demotes], ['cancelled', 'x', []], 'stored, not returned by a stopped engine')
  s.engine = s.make()
  s.engine.recover()
  assert.deepEqual(s.run(id).notes, [LATE])
  await until(() => s.run(id).notes?.length === 2, 'returned on recovery')
  assert.deepEqual([s.run(id).notes, s.run(id).primary], [[LATE, RETURNED], undefined])
})

test('a server that stops during the promote itself: the provisional hold is returned on recovery (or noted when nothing moved)', async () => {
  // The promote went through but the server stopped before its result was saved
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.git.hold = new Promise(() => {})
  const id = s.start()
  await settle()
  s.git.main = 'x'
  s.restart()
  await until(() => s.run(id).notes?.length === 1, 'returned after the interrupt')
  assert.deepEqual([s.run(id).status, s.run(id).error, s.run(id).notes, s.run(id).primary], ['failed', 'pr: the server stopped during this step', [RETURNED], undefined])

  // It stopped before the promote changed anything: nothing to give back
  const t = setup([line([node('pr', 'action.promote'), ask()])])
  t.git.hold = new Promise(() => {})
  const h = t.start()
  await settle()
  t.restart()
  await until(() => t.run(h).notes?.length === 1, 'settled after the interrupt')
  assert.deepEqual([t.run(h).notes, t.run(h).primary, t.git.demotes], [["the promote of x didn't go through; nothing to return (the server stopped during it)"], undefined, []])
  assert.deepEqual(t.run(h).subject, SUBJECT, 'the run follows its branch, still in its worktree')
})

test('recovery: an ended run that still holds the main checkout is returned; an interrupted holder too', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const id = s.start()
  await s.engine.settled('p1', id)
  // The server stopped during its automatic return: the store has it ended, still holding
  s.engine.stop()
  const stored = s.run(id)
  Object.assign(stored, { status: 'cancelled', endedAt: 2_000 })
  delete stored.wait
  s.runs.save(stored)
  s.restart()
  await until(() => s.run(id).notes?.length === 1, 'returned on recovery')
  assert.deepEqual([s.run(id).status, s.run(id).notes, s.run(id).primary], ['cancelled', [RETURNED], undefined])

  const t = setup([line([node('pr', 'action.promote'), node('sh', 'action.shell', { command: 'sleep 9' })])])
  t.git.shellHang = true
  const h = t.start()
  await until(() => t.run(h).steps.at(-1)?.nodeId === 'sh', 'in the shell step, holding')
  t.restart()
  await until(() => t.run(h).notes?.length === 1, 'returned after the interrupt')
  assert.deepEqual([t.run(h).status, t.run(h).error, t.run(h).notes], ['failed', 'sh: the server stopped during this step', [RETURNED]])
})

test('recovery: a Return interrupted by a restart keeps the hold, which the automatic return settles', async () => {
  // The demote went through before the stop: nothing left to give back
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const a = s.start()
  await s.engine.settled('p1', a)
  const demote = s.engine.deps.env.demote
  let done
  s.engine.deps.env.demote = async (...args) => { const r = await demote(...args); await new Promise((res) => { done = res }); return r }
  s.answer(a)
  await until(() => s.git.demotes.length === 1, 'the demote went through')
  s.engine.deps.env.demote = demote
  s.restart()
  await until(() => s.run(a).notes?.length === 1, 'settled on recovery')
  assert.deepEqual([s.run(a).status, s.run(a).error, s.run(a).primary], ['failed', 'ret: the server stopped during this step', undefined])
  assert.deepEqual(s.run(a).notes, ['x is already back in a worktree (/wt/x); nothing to return'])
  assert.deepEqual(s.run(a).subject, { repositoryId: 'r1', worktreeId: 'x-back' }, 'it follows its branch to the new worktree')
  assert.equal(typeof done, 'function')

  // It stopped before the demote began: the automatic return gives it back
  const t = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary')])])
  const b = t.start()
  await t.engine.settled('p1', b)
  const tdemote = t.engine.deps.env.demote
  t.engine.deps.env.demote = () => new Promise(() => {})
  t.answer(b)
  await settle()
  t.engine.deps.env.demote = tdemote
  t.restart()
  await until(() => t.run(b).notes?.length === 1, 'returned on recovery')
  assert.deepEqual([t.run(b).status, t.run(b).notes, t.run(b).primary], ['failed', [RETURNED], undefined])
})

test('settled() waits for the automatic return; a return that throws still settles it and frees the queue', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  const a = s.start(SUBJECT)
  await s.engine.settled('p1', a)
  let release
  const gate = new Promise((r) => { release = r })
  const demote = s.engine.deps.env.demote
  const get = s.runs.get.bind(s.runs)
  s.engine.deps.env.demote = async (...args) => {
    await gate
    const r = await demote(...args)
    // The store fails once, as the return reads the run back
    s.runs.get = () => { s.runs.get = get; throw new Error('disk gone') }
    return r
  }
  s.engine.cancel('p1', a)
  let resolved = false
  const waiting = s.engine.settled('p1', a).then((r) => { resolved = true; return r })
  await settle()
  assert.equal(resolved, false, 'still returning')
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  release()
  const run = await waiting
  assert.equal(run.status, 'cancelled')
  assert.ok(s.logs.some((m) => m.includes('could not give its main checkout back: disk gone')))
  await until(() => s.run(b).wait?.kind === 'decision', 'B goes after the return')
})

test('addRunNote: at most 20 notes (the newest kept), each at most 500 characters', () => {
  const run = {}
  for (let i = 0; i < 25; i++) addRunNote(run, `n${i}`)
  assert.equal(run.notes.length, 20)
  assert.deepEqual([run.notes[0], run.notes.at(-1)], ['n5', 'n24'])
  addRunNote(run, 'é'.repeat(600))
  assert.equal(Array.from(run.notes.at(-1)).length, 500)
})

test('only a Promote or Return in flight holds the return back: a run cancelled in a step that ignores the abort gives the checkout back at once', async () => {
  const s = setup([line([node('pr', 'action.promote'), node('sh', 'action.shell', { command: 'sleep 9' })])])
  s.git.shellHang = true
  const a = s.start(SUBJECT)
  await until(() => s.run(a).steps.at(-1)?.nodeId === 'sh', 'in the shell step, holding')
  const b = s.start(OTHER)
  await until(() => s.run(b).wait?.kind === 'primary', 'B waits')
  s.engine.cancel('p1', a)
  await until(() => s.run(a).notes?.length === 1, 'returned while the shell step still hangs')
  assert.deepEqual([s.run(a).status, s.run(a).notes, s.run(a).primary], ['cancelled', [RETURNED], undefined])
  await until(() => s.run(b).primary?.branch === 'y', 'the queue moved')
})

test('a run that holds a main checkout can\'t Promote again: the step fails, no turn taken, the first hold is still returned', async () => {
  const call = async (_p, method, params) => {
    if (method !== 'worktree.create') return null
    s.projects.apply('p1', (d) => { d.repositories.find((r) => r.id === params.repoId).worktrees.push(row('wt9', '/n', params.branch)) })
    return { worktreeId: 'wt9' }
  }
  const s = setup([line([node('pr', 'action.promote'), node('cw', 'action.createWorktree', { repositoryId: 'r2', branch: 'n' }), node('pr2', 'action.promote')])], { env: { call } })
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.status, 'failed')
  assert.equal(run.error, 'pr2: this run already has a main checkout; return it first')
  assert.equal(s.git.looks, 1, 'the second Promote never looked (no turn taken)')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1'])
  assert.deepEqual([run.notes, run.primary, s.git.demotes.map(([b]) => b)], [[RETURNED], undefined, ['x']])
  // r2's queue is free: a run there takes its main checkout at once
  const id = s.engine.start('p1', 'w1', { subject: { repositoryId: 'r2', worktreeId: 'wt3' }, inputs: {}, by: 'user' }).id
  await until(() => s.git.promotes.length === 2, 'r2 promoted')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1', 'wt3'])
  assert.ok(id)
})

test('a Promote whose repository has no main checkout in the project fails before promoting', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()])])
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees = d.repositories[0].worktrees.filter((w) => !w.isMain) })
  const run = await s.engine.settled('p1', s.start())
  assert.equal(run.error, "pr: the repository's main checkout is missing")
  assert.deepEqual([s.git.looks, s.git.promotes, run.primary], [0, [], undefined])
})

test('a queued run of the same workflow starts only once the automatic return is done', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()], { settings: { concurrency: 'queue' } })])
  let release
  s.git.hold = new Promise((r) => { release = r })
  const a = s.start()
  await settle()
  const b = s.start()
  assert.equal(s.run(b).status, 'queued')
  s.git.hold = null
  release()
  await until(() => s.run(a).wait?.kind === 'decision', 'A holds the checkout')
  assert.deepEqual(s.run(b).subject, { repositoryId: 'r1', worktreeId: 'main1' }, 'B follows A to the main checkout')
  let open
  const gate = new Promise((r) => { open = r })
  const demote = s.engine.deps.env.demote
  s.engine.deps.env.demote = async (...args) => { await gate; return demote(...args) }
  s.engine.cancel('p1', a)
  await settle()
  assert.equal(s.run(b).status, 'queued', 'still queued while A gives the checkout back')
  open()
  await until(() => s.run(b).status !== 'queued', 'B starts after the return')
  assert.deepEqual(s.run(a).notes, [RETURNED])
  // B starts on the worktree A's branch went back to, and runs normally
  await until(() => s.run(b).wait?.kind === 'decision', 'B promotes and asks')
  assert.equal(s.run(b).concurrencyKey, 'wt1', 'its concurrency key is unchanged')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1', 'x-back'])
  assert.deepEqual(s.run(b).primary.branch, 'x')
})

test('a queued run follows its holder through a Return step to the new worktree', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask(), node('ret', 'action.returnFromPrimary'), ask('ask2')], { settings: { concurrency: 'queue' } })])
  let release
  s.git.hold = new Promise((r) => { release = r })
  const a = s.start()
  await settle()
  const b = s.start()
  s.git.hold = null
  release()
  await until(() => s.run(a).wait?.kind === 'decision', 'A holds the checkout')
  s.answer(a)
  await until(() => s.run(a).steps.at(-1)?.nodeId === 'ask2' && s.run(a).status === 'waiting', 'A returned')
  assert.deepEqual([s.run(a).subject, s.run(b).subject], [{ repositoryId: 'r1', worktreeId: 'x-back' }, { repositoryId: 'r1', worktreeId: 'x-back' }])
  assert.equal(s.run(b).status, 'queued')
  s.answer(a)
  await until(() => s.run(b).wait?.kind === 'decision', 'B runs on x-back')
  assert.deepEqual(s.git.promotes.map(([w]) => w), ['wt1', 'x-back'])
})

test('recovery leaves a queued run queued while its ended holder gives the checkout back', async () => {
  const s = setup([line([node('pr', 'action.promote'), ask()], { settings: { concurrency: 'queue' } })])
  let release
  s.git.hold = new Promise((r) => { release = r })
  const a = s.start()
  await settle()
  const b = s.start()
  s.git.hold = null
  release()
  await until(() => s.run(a).wait?.kind === 'decision', 'A holds the checkout')
  // The server stopped during A's automatic return
  s.engine.stop()
  const stored = s.run(a)
  Object.assign(stored, { status: 'cancelled', endedAt: 2_000 })
  delete stored.wait
  s.runs.save(stored)
  let open
  const gate = new Promise((r) => { open = r })
  const demote = s.engine.deps.env.demote
  s.engine.deps.env.demote = async (...args) => { await gate; return demote(...args) }
  s.engine = s.make()
  s.engine.recover()
  await settle()
  assert.equal(s.run(b).status, 'queued', 'not started while A gives the checkout back')
  open()
  await until(() => s.run(b).wait?.kind === 'decision', 'B starts after the return, on the returned worktree')
  assert.deepEqual(s.run(a).notes, [RETURNED])
})

test('get_workflow_run shows the hold (promoting while it is provisional) and the notes', () => {
  const project = { id: 'p1', repositories: [{ id: 'r1', worktrees: [{ id: 'main1', branch: 'x', path: '/repo', isMain: true }] }] }
  const run = {
    id: 'run1', workflowId: 'w1', workflowName: 'Ship', status: 'waiting', trigger: { kind: 'manual', by: 'user' }, subject: { repositoryId: 'r1', worktreeId: 'main1' },
    inputs: {}, steps: [], startedAt: 0, updatedAt: 0,
    primary: { repositoryId: 'r1', branch: 'x', mainWorktreeId: 'main1', at: 0 }, notes: ['Returned y from the main checkout to /wt/y']
  }
  const d = describeRun(project, run)
  assert.deepEqual(d.primary, { repositoryId: 'r1', branch: 'x', mainWorktreeId: 'main1', at: '1970-01-01T00:00:00.000Z' })
  assert.deepEqual(d.notes, ['Returned y from the main checkout to /wt/y'])
  const moving = describeRun(project, { ...run, primary: { ...run.primary, promoting: true } })
  assert.equal(moving.primary.promoting, true)
  const plain = describeRun(project, { ...run, primary: undefined, notes: undefined })
  assert.deepEqual(['primary' in plain, 'notes' in plain], [false, false])
})

test('W7a: a run holding the main checkout, waiting on its Start agents, is cancelled: the automatic return happens, the agents keep running', async () => {
  const agents = { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', prompt: 'Plan' }], wait: true }
  const s = setup([line([node('pr', 'action.promote'), node('team', 'action.startAgents', agents)])], { env: { sessionStatus: () => ({ status: 'working', running: true }) } })
  const id = s.start()
  const waiting = await s.engine.settled('p1', id)
  assert.deepEqual([waiting.status, waiting.wait?.kind, waiting.wait?.sessionIds], ['waiting', 'sessions', ['s1', 's2']])
  assert.deepEqual(s.project().repositories[0].worktrees.find((w) => w.id === 'main1').sessions.map((x) => x.id), ['s1', 's2'])
  s.engine.cancel('p1', id)
  const run = await s.engine.settled('p1', id)
  assert.deepEqual([run.status, run.notes, run.primary, run.wait], ['cancelled', [RETURNED], undefined, undefined])
  // The agents' sessions went back with the branch and were never stopped
  assert.deepEqual(s.project().repositories[0].worktrees.find((w) => w.id === 'x-back').sessions.map((x) => x.id), ['s1', 's2'])
  assert.deepEqual(s.calls.filter(([m]) => /session\.(stop|close|kill)/.test(m)), [])
  assert.deepEqual(run.steps.at(-1).outputs, { agents: { luffy: { sessionId: 's1', status: 'started' }, nami: { sessionId: 's2', status: 'started' } } })
})

test('W7b: a run whose Work through findings ran again for its next finding, then whose Promote is woken from its wait: each runs in its own record', async () => {
  const statuses = new Map()
  const s = setup([line([
    node('one', 'action.startAgent', { prompt: 'Review', wait: true }),
    node('fix', 'action.workFindings', { from: ['one'], where: 'new', prompt: 'Fix {{ finding.title }}' }),
    node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()
  ])], { env: { sessionStatus: (_p, id) => ({ status: statuses.get(id) ?? 'working', running: true }) } })
  s.git.main = 'other'
  const id = s.start()
  await until(() => s.run(id).wait?.kind === 'session', 'the reviewer wait')
  for (const title of ['A', 'B']) assert.equal(s.engine.reportFinding('p1', id, 'one', 's1', { severity: 'critical', title }).ok, true)
  // The fixer has settled before its wait is armed: the step runs again at once for B
  statuses.set('s2', 'done')
  s.engine.onSessionStatus('p1', 's1', 'done')
  await until(() => s.run(id).steps.find((x) => x.nodeId === 'fix')?.progress?.index === 1 && s.run(id).status === 'waiting', 'the second finding sent')
  assert.deepEqual(s.calls.filter(([m]) => m === 'session.sendPrompt').map(([, p]) => p.text), ['Fix B'])
  s.engine.onSessionStatus('p1', 's2', 'working')
  s.engine.onSessionStatus('p1', 's2', 'done')
  await until(() => s.run(id).wait?.kind === 'primary', 'the primary wait')
  s.git.main = 'main'
  await s.tick(10_000)
  await until(() => s.run(id).wait?.kind === 'decision', 'the promote after the poll')
  const run = s.run(id)
  assert.deepEqual(run.steps.map((x) => [x.nodeId, x.status]), [['t', 'succeeded'], ['one', 'succeeded'], ['fix', 'succeeded'], ['pr', 'succeeded'], ['ask', 'waiting']])
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'fix').outputs, { done: 2, total: 2, sessionId: 's2' })
  assert.equal(run.primary.branch, 'x')
  assert.equal(s.git.promotes.length, 1)
})
