// scripts/serverWorkflowAgents.test.mjs — Workflows W7a: the engine's `sessions` wait, the Start agents handler, and Send prompt /
// Run quick button in one agent's tab, with a fake env (no agent CLIs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfagents-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** trigger → steps in a line → end */
const line = (steps, over = {}) => {
  const nodes = [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')]
  const edges = nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id))
  return { id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over }
}
const three = (over = {}) => ({ agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'franky', prompt: 'Docker' }, { key: 'nami', prompt: 'Plan' }], wait: true, ...over })
const team = (config = three(), extra = {}) => node('team', 'action.startAgents', config, extra)
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }

/**
 * One project (worktree wt1 at /x on branch x). `startSession` records each call in `started` and adds the session (s1, s2…)
 * to its worktree or the Global panel; `startFails(p)` makes a start throw "no agent CLI". `statuses` sets what
 * env.sessionStatus says of a session: a status (an agent runs it), 'gone' (undefined) or 'stopped' (idle, no agent);
 * absent: working. `calls` records env.call.
 */
function setup(workflows, { handlers = {}, startFails = () => false } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows,
    settings: {
      terminalButtons: [{ id: 'qb1', label: 'Linear Plan', text: 'Plan {TICKET} on [branch]' }],
      sessionTypes: [{ id: 'reviewer', name: 'Luffy Reviewer', systemPrompt: 'You review', initialMessage: 'Review it' }]
    },
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const started = []
  const calls = []
  const statuses = new Map()
  const env = {
    now: () => clock,
    call: async (_p, method, params) => { calls.push({ method, params }); return null },
    startSession: (p) => {
      if (startFails(p)) throw new Error('no agent CLI')
      started.push(p)
      const id = `s${started.length}`
      const session = { id, title: p.title ?? 'Luffy Reviewer', llm: p.llm ?? { provider: 'claude' }, status: 'idle', queue: [], agentSessionId: `agent-${id}` }
      projects.apply('p1', (d) => { if (p.worktreeId === null) d.globalSessions.push(session); else d.repositories[0].worktrees.find((w) => w.id === p.worktreeId).sessions.push(session) })
      return id
    },
    sessionStatus: (_p, id) => {
      const v = statuses.has(id) ? statuses.get(id) : 'working'
      return v === 'gone' ? undefined : v === 'stopped' ? { status: 'idle', running: false } : { status: v, running: true }
    },
    shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false })
  }
  let ids = 0
  const timerApi = { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  const engine = new WorkflowEngine({ projects, runs, env, handlers: { ...NODE_HANDLERS, ...handlers }, newId: () => `run${++ids}`, timers: timerApi })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } }
  const run = async () => engine.settled('p1', engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  /** A second engine on the same store and project, as after a restart */
  const restart = () => new WorkflowEngine({ projects, runs, env, handlers: { ...NODE_HANDLERS, ...handlers }, newId: () => `run${++ids}`, timers: timerApi })
  return { engine, projects, runs, env, timers, tick, started, calls, statuses, run, restart, project: () => projects.require('p1') }
}

/** A stand-in for Start agents (Task 3 builds the real one): waits on s1–s3; its resume says what it saw */
const fake = {
  'action.startAgents': {
    run: async (ctx) => ({ wait: { kind: 'sessions', sessionIds: ['s1', 's2', 's3'], settled: [], timeoutAt: ctx.env.now() + 60_000 }, outputs: { agents: {} } }),
    resume: (ctx, event) => {
      if (event.kind === 'timeout') throw new Error(`late: ${ctx.wait.sessionIds.filter((id) => !ctx.wait.settled.includes(id)).join(',')}`)
      return { port: 'next', outputs: { event: event.kind, settled: ctx.wait.settled } }
    }
  }
}

test('a sessions wait: each settle is stored, a repeat or a busy status changes nothing, the last one resumes the step', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  assert.deepEqual([r.status, r.wait, r.steps[1].status], ['waiting', { kind: 'sessions', sessionIds: ['s1', 's2', 's3'], settled: [], timeoutAt: 61_000 }, 'waiting'])
  const stored = () => s.runs.get('p1', r.id)
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.deepEqual([stored().status, stored().wait.settled], ['waiting', ['s1']])
  s.engine.onSessionStatus('p1', 's1', 'done')
  s.engine.onSessionStatus('p1', 's2', 'attention')
  s.engine.onSessionStatus('p1', 'zz', 'done')
  s.engine.onSessionStatus('p2', 's2', 'done')
  assert.deepEqual(stored().wait.settled, ['s1'])
  s.engine.onSessionStatus('p1', 's2', 'complete')
  s.engine.onSessionStatus('p1', 's3', 'exited')
  // settled() only after the last settle: before it, nothing moves the run, so it would answer at once with the waiting run
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, done.steps[1].status, done.steps[1].outputs], ['succeeded', 'succeeded', { event: 'sessions', settled: ['s1', 's2', 's3'] }])
  assert.equal(s.timers[0].cleared, true)
})

test('a sessions wait: sessions already settled, gone or not run by an agent when it begins count at once', async () => {
  const s = setup([line([team()])], { handlers: fake })
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'gone')
  const r = await s.run()
  assert.deepEqual([r.status, r.wait.settled], ['waiting', ['s1', 's2']])
  const all = setup([line([team()])], { handlers: fake })
  all.statuses.set('s1', 'complete')
  all.statuses.set('s2', 'exited')
  all.statuses.set('s3', 'stopped')
  const done = await all.run()
  assert.deepEqual([done.status, done.steps[1].outputs], ['succeeded', { event: 'sessions', settled: ['s1', 's2', 's3'] }])
})

test('a sessions wait: the timeout resumes it with what had settled', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  s.engine.onSessionStatus('p1', 's2', 'done')
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.error], ['failed', 'team: late: s1,s3'])
})

test('a sessions wait after a restart: re-armed, the settled ones stay settled, the others are looked at again', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  s.engine.onSessionStatus('p1', 's1', 'done')
  s.engine.stop()
  // While the server was down: s1 got busy again (it stays settled), s2 finished, s3 still works
  s.statuses.set('s1', 'working')
  s.statuses.set('s2', 'done')
  const fresh = s.restart()
  fresh.recover()
  const stored = s.runs.get('p1', r.id)
  assert.deepEqual([stored.status, stored.wait.settled], ['waiting', ['s1', 's2']])
  fresh.onSessionStatus('p1', 's3', 'done')
  const done = await fresh.settled('p1', r.id)
  assert.deepEqual([done.status, done.steps[1].outputs], ['succeeded', { event: 'sessions', settled: ['s1', 's2', 's3'] }])
})

test('a sessions wait: a cancelled run ignores later settles', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  s.engine.cancel('p1', r.id)
  s.engine.onSessionStatus('p1', 's1', 'done')
  const stored = s.runs.get('p1', r.id)
  assert.deepEqual([stored.status, stored.wait], ['cancelled', undefined])
})
