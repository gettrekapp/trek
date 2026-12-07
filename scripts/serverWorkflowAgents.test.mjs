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
 * env.sessionStatus says of a session: a status (an agent runs it), 'gone' (undefined), 'stopped' (idle, no agent) or
 * `{ status, running }` as is;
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
      if (typeof v === 'object') return v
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

test("a sessions wait: a session in two runs' waits settles both", async () => {
  const s = setup([line([team()]), line([team()], { id: 'w2', name: 'Other' })], { handlers: fake })
  const a = await s.run()
  const b = await s.engine.settled('p1', s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([a.status, b.status], ['waiting', 'waiting'])
  s.engine.onSessionStatus('p1', 's2', 'done')
  assert.deepEqual([s.runs.get('p1', a.id).wait.settled, s.runs.get('p1', b.id).wait.settled], [['s2'], ['s2']])
  for (const id of ['s1', 's3']) s.engine.onSessionStatus('p1', id, 'done')
  const [da, db] = [await s.engine.settled('p1', a.id), await s.engine.settled('p1', b.id)]
  assert.deepEqual([da.status, db.status], ['succeeded', 'succeeded'])
  assert.deepEqual([da.steps[1].outputs.settled, db.steps[1].outputs.settled], [['s2', 's1', 's3'], ['s2', 's1', 's3']])
})

test("a sessions wait: a settle for another project's session with the same id is ignored", async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  for (const id of ['s1', 's2', 's3']) s.engine.onSessionStatus('p2', id, 'done')
  const stored = s.runs.get('p1', r.id)
  assert.deepEqual([stored.status, stored.wait.settled], ['waiting', []])
})

// ---- The Start agents handler (Task 3) ----

test('Start agents starts every agent, in order, before it waits; records what each got and its session', async () => {
  const s = setup([line([team({ agents: [
    { key: 'luffy', sessionTypeId: 'reviewer', prompt: '' },
    { key: 'franky', prompt: 'Docker on {{ worktree.branch }}', llm: { provider: 'codex' } },
    { key: 'nami', prompt: 'Plan it', title: "Nami's {{ worktree.branch }}" }
  ], wait: true })])])
  const r = await s.run()
  assert.equal(r.status, 'waiting', r.error)
  assert.deepEqual(s.started.map((p) => [p.worktreeId, p.sessionTypeId, p.prompt, p.title, p.llm]), [
    ['wt1', 'reviewer', undefined, undefined, undefined],
    ['wt1', undefined, 'Docker on x', 'Ship · team · franky', { provider: 'codex' }],
    ['wt1', undefined, 'Plan it', "Nami's x", undefined]
  ])
  for (const p of s.started) assert.deepEqual(p.context, { kind: 'workflow', workflowId: 'w1', runId: r.id, nodeId: 'team' })
  assert.deepEqual(r.wait, { kind: 'sessions', sessionIds: ['s1', 's2', 's3'], settled: [], timeoutAt: 1_000 + 60 * 60_000 })
  const step = r.steps[1]
  assert.deepEqual(step.inputs, { agents: {
    luffy: { prompt: 'Review it', title: 'Luffy Reviewer', sessionTypeId: 'reviewer' },
    franky: { prompt: 'Docker on x', title: 'Ship · team · franky' },
    nami: { prompt: 'Plan it', title: "Nami's x" }
  } })
  assert.deepEqual(step.outputs, { agents: { luffy: { sessionId: 's1', status: 'started' }, franky: { sessionId: 's2', status: 'started' }, nami: { sessionId: 's3', status: 'started' } } })
  assert.equal(step.sessionId, undefined)
})

test("Start agents: once all settle, each agent's status is its session's (busy again: done; gone or stopped: exited)", async () => {
  const s = setup([line([team()])])
  const r = await s.run()
  s.statuses.set('s1', 'done')
  s.engine.onSessionStatus('p1', 's1', 'done')
  s.statuses.set('s1', 'working')
  s.statuses.set('s2', 'complete')
  s.engine.onSessionStatus('p1', 's2', 'complete')
  s.statuses.set('s3', 'gone')
  s.engine.onSessionStatus('p1', 's3', 'exited')
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded', done.error)
  assert.deepEqual(done.steps[1].outputs, { agents: { luffy: { sessionId: 's1', status: 'done' }, franky: { sessionId: 's2', status: 'complete' }, nami: { sessionId: 's3', status: 'exited' } } })
})

test("Start agents: the timeout names the agents that hadn't finished; theirs is timeout", async () => {
  const s = setup([line([team(three({ timeoutMinutes: 1 }))])])
  const r = await s.run()
  s.statuses.set('s2', 'done')
  s.engine.onSessionStatus('p1', 's2', 'done')
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.error], ['failed', "team: luffy and nami didn't finish within 1 minute"])
  assert.deepEqual(ended.steps[1].outputs, { agents: { luffy: { sessionId: 's1', status: 'timeout' }, franky: { sessionId: 's2', status: 'done' }, nami: { sessionId: 's3', status: 'timeout' } } })

  const one = setup([line([team(three({ timeoutMinutes: 2 }))])])
  const r1 = await one.run()
  for (const id of ['s2', 's3']) { one.statuses.set(id, 'done'); one.engine.onSessionStatus('p1', id, 'done') }
  await one.tick(2 * 60_000)
  assert.equal((await one.engine.settled('p1', r1.id)).error, "team: luffy didn't finish within 2 minutes")

  const all = setup([line([team()])])
  const r3 = await all.run()
  await all.tick(60 * 60_000)
  assert.equal((await all.engine.settled('p1', r3.id)).error, "team: luffy, franky and nami didn't finish within 60 minutes")
})

test('Start agents without Wait goes on at once; Global starts every agent in the Global panel', async () => {
  const s = setup([line([team(three({ wait: false, where: 'global' }))])])
  const r = await s.run()
  assert.equal(r.status, 'succeeded', r.error)
  assert.deepEqual(s.started.map((p) => p.worktreeId), [null, null, null])
  assert.deepEqual(r.steps[1].outputs.agents.nami, { sessionId: 's3', status: 'started' })
  assert.equal(r.steps[1].inputs.where, 'global')
  assert.deepEqual(s.project().globalSessions.map((x) => x.id), ['s1', 's2', 's3'])
})

test("Start agents: a start that fails fails the step; the agents already started keep running and are on its record", async () => {
  const s = setup([line([team()])], { startFails: (p) => p.title === 'Ship · team · franky' })
  const r = await s.run()
  assert.deepEqual([r.status, r.error], ['failed', "team: couldn't start franky: no agent CLI"])
  assert.deepEqual(s.started.map((p) => p.title), ['Ship · team · luffy'])
  assert.deepEqual(r.steps[1].outputs, { agents: { luffy: { sessionId: 's1', status: 'started' } } })
  assert.deepEqual(s.project().repositories[0].worktrees[0].sessions.map((x) => x.id), ['s1'])

  const first = setup([line([team()])], { startFails: () => true })
  const r1 = await first.run()
  assert.deepEqual([r1.error, r1.steps[1].outputs], ["team: couldn't start luffy: no agent CLI", undefined])
})

test('Start agents: a session type gone from the project fails the step before any agent starts', async () => {
  const s = setup([line([team({ agents: [{ key: 'luffy', prompt: 'x' }, { key: 'nami', sessionTypeId: 'gone', prompt: '' }] })])])
  const r = await s.run()
  assert.deepEqual([r.status, r.error], ['failed', "team: couldn't start nami: the session type gone isn't in this project any more"])
  assert.equal(s.started.length, 0)
})

test("Start agents: a run whose worktree is gone fails the step", async () => {
  const s = setup([line([team()])])
  const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees = [] })
  const r = await s.engine.settled('p1', id)
  assert.deepEqual([r.status, r.error], ['failed', "team: this run's worktree is gone"])
  assert.equal(s.started.length, 0)
})

test("Start agents: a settled agent's status reads as the single-session wait reads it (not run by an agent and not complete: exited)", async () => {
  // Each status is read when the step resumes (at the last settle), so they are set before the settles
  const t = setup([line([team()])])
  const r2 = await t.run()
  t.statuses.set('s1', { status: 'done', running: false })
  t.statuses.set('s2', { status: 'complete', running: false })
  t.statuses.set('s3', { status: 'attention', running: true })
  for (const id of ['s1', 's2', 's3']) t.engine.onSessionStatus('p1', id, 'done')
  const done = await t.engine.settled('p1', r2.id)
  assert.deepEqual(done.steps[1].outputs, { agents: { luffy: { sessionId: 's1', status: 'exited' }, franky: { sessionId: 's2', status: 'complete' }, nami: { sessionId: 's3', status: 'done' } } })
})

test('Start agents with where Global on a run that has a worktree: Global tabs, and it waits for them', async () => {
  const s = setup([line([team(three({ where: 'global' }))])])
  const r = await s.run()
  assert.equal(r.status, 'waiting', r.error)
  assert.deepEqual(s.started.map((p) => p.worktreeId), [null, null, null])
  assert.deepEqual([s.project().repositories[0].worktrees[0].sessions, s.project().globalSessions.map((x) => x.id)], [[], ['s1', 's2', 's3']])
  assert.deepEqual(r.wait.sessionIds, ['s1', 's2', 's3'])
  for (const id of ['s1', 's2', 's3']) s.engine.onSessionStatus('p1', id, 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, done.steps[1].inputs.where, done.steps[1].outputs.agents.franky], ['succeeded', 'global', { sessionId: 's2', status: 'done' }])
})

test('Start agents: on a timeout, an agent that settled and then exited reads exited', async () => {
  const s = setup([line([team(three({ timeoutMinutes: 1 }))])])
  const r = await s.run()
  s.statuses.set('s2', 'done')
  s.engine.onSessionStatus('p1', 's2', 'done')
  s.statuses.set('s2', 'gone')
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.equal(ended.error, "team: luffy and nami didn't finish within 1 minute")
  assert.deepEqual(ended.steps[1].outputs.agents, { luffy: { sessionId: 's1', status: 'timeout' }, franky: { sessionId: 's2', status: 'exited' }, nami: { sessionId: 's3', status: 'timeout' } })
})

// ---- agent on Send prompt and Run quick button (Task 4) ----

test("Send prompt and Run quick button go to the agent's tab their `agent` names", async () => {
  const s = setup([line([
    team(three({ wait: false })),
    node('p', 'action.sendPrompt', { from: 'team', agent: 'franky', prompt: 'go on' }),
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'team', agent: 'nami', inputs: { TICKET: 'ENG-9' } })
  ])])
  const r = await s.run()
  assert.equal(r.status, 'succeeded', r.error)
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.sendPrompt').map((c) => c.params), [{ sessionId: 's2', text: 'go on' }, { sessionId: 's3', text: 'Plan ENG-9 on x' }])
  assert.deepEqual([r.steps[2].sessionId, r.steps[2].inputs], ['s2', { prompt: 'go on', agent: 'franky' }])
  assert.deepEqual([r.steps[3].sessionId, r.steps[3].inputs], ['s3', { button: 'Linear Plan', text: 'Plan ENG-9 on x', where: 'step', agent: 'nami' }])
})

test('at run time a Start agents step needs an agent it started (a check the save makes; a stored run may not)', async () => {
  const s = setup([])
  const env = { ...s.env }
  const ctx = (config) => ({
    project: s.project(), env, values: {}, node: node('p', 'action.sendPrompt', config),
    run: { id: 'r', workflowId: 'w1', workflowName: 'Ship', subject: SUBJECT, steps: [{ nodeId: 'team', kind: 'action.startAgents', status: 'succeeded', outputs: { agents: { luffy: { sessionId: 's9', status: 'started' } } }, startedAt: 0 }] }
  })
  await assert.rejects(NODE_HANDLERS['action.sendPrompt'].run(ctx({ from: 'team', agent: 'zoro', prompt: 'x' })), { message: 'step team started no agent zoro in this run' })
  await assert.rejects(NODE_HANDLERS['action.sendPrompt'].run(ctx({ from: 'team', prompt: 'x' })), { message: 'step team started several agents; choose which one this step uses' })
  const ok = await NODE_HANDLERS['action.sendPrompt'].run(ctx({ from: 'team', agent: 'luffy', prompt: 'x' }))
  assert.deepEqual([ok.sessionId, s.calls.at(-1).params], ['s9', { sessionId: 's9', text: 'x' }])
})

test('a leftover `agent` beside a Start agent source is ignored and not recorded', async () => {
  const s = setup([line([
    node('a', 'action.startAgent', { prompt: 'hi' }),
    node('p', 'action.sendPrompt', { from: 'a', agent: 'franky', prompt: 'go on' }),
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'a', agent: 'nami', inputs: { TICKET: 'ENG-9' } })
  ])])
  const r = await s.run()
  assert.equal(r.status, 'succeeded', r.error)
  assert.deepEqual([r.steps[2].sessionId, r.steps[2].inputs], ['s1', { prompt: 'go on' }])
  assert.deepEqual([r.steps[3].sessionId, r.steps[3].inputs], ['s1', { button: 'Linear Plan', text: 'Plan ENG-9 on x', where: 'step' }])
})

test("Run quick button into a Start agents agent whose session is gone fails: the step's session is gone", async () => {
  const s = setup([line([
    team(three({ wait: false })),
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'team', agent: 'nami', inputs: { TICKET: 'ENG-9' } })
  ])])
  // nami's tab is closed between the two steps
  const startSession = s.env.startSession
  s.env.startSession = (p) => {
    const id = startSession(p)
    if (id === 's3') s.projects.apply('p1', (d) => { d.repositories[0].worktrees[0].sessions = d.repositories[0].worktrees[0].sessions.filter((x) => x.id !== 's3') })
    return id
  }
  const r = await s.run()
  assert.deepEqual([r.status, r.error], ['failed', "q: step team's session is gone"])
})

test('Send prompt to an agent whose session has exited still sends it (as to a Start agent tab; the session layer decides)', async () => {
  const s = setup([line([
    team(three({ wait: false })),
    node('p', 'action.sendPrompt', { from: 'team', agent: 'luffy', prompt: 'again' })
  ])])
  s.statuses.set('s1', 'exited')
  const r = await s.run()
  assert.equal(r.status, 'succeeded', r.error)
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.sendPrompt').map((c) => c.params), [{ sessionId: 's1', text: 'again' }])
  assert.deepEqual(r.steps[2].inputs, { prompt: 'again', agent: 'luffy' })
})

// ---- MCP (Task 7) ----
import { describeRun } from '../server/src/mcp/workflows.ts'

test("get_workflow_run shows a Start agents step's agents as stored, and no sessionId of its own", async () => {
  const s = setup([line([team(three({ wait: false }))])])
  const r = await s.run()
  const step = describeRun(s.project(), r).steps.find((x) => x.nodeId === 'team')
  assert.deepEqual(step.outputs, r.steps[1].outputs)
  assert.equal(step.sessionId, undefined)
})

test('Start agents keeps what else its outputs hold (W7b adds findings) when it resumes or times out', () => {
  const s = setup([])
  const prev = { agents: { luffy: { sessionId: 's1', status: 'started' }, nami: { sessionId: 's2', status: 'started' } }, findings: ['f1'] }
  const ctx = (wait) => ({
    project: s.project(), env: s.env, values: {}, node: team(three({ timeoutMinutes: 1 })), wait,
    run: { id: 'r', workflowId: 'w1', workflowName: 'Ship', subject: SUBJECT, steps: [{ nodeId: 'team', kind: 'action.startAgents', status: 'waiting', outputs: prev, startedAt: 0 }] }
  })
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'complete')
  const done = NODE_HANDLERS['action.startAgents'].resume(ctx({ kind: 'sessions', sessionIds: ['s1', 's2'], settled: ['s1', 's2'], timeoutAt: 0 }), { kind: 'sessions' })
  assert.deepEqual(done.outputs, { agents: { luffy: { sessionId: 's1', status: 'done' }, nami: { sessionId: 's2', status: 'complete' } }, findings: ['f1'] })
  assert.throws(() => NODE_HANDLERS['action.startAgents'].resume(ctx({ kind: 'sessions', sessionIds: ['s1', 's2'], settled: ['s1'], timeoutAt: 0 }), { kind: 'timeout' }), (err) => {
    assert.equal(err.message, "nami didn't finish within 1 minute")
    assert.deepEqual(err.outputs, { agents: { luffy: { sessionId: 's1', status: 'done' }, nami: { sessionId: 's2', status: 'timeout' } }, findings: ['f1'] })
    return true
  })
})

test('W8: a sessions wait does not count a session with an open decision until it clears', async () => {
  const s = setup([line([team()])], { handlers: fake })
  s.statuses.set('s1', { status: 'done', running: true, decision: true })
  const r = await s.run()
  assert.deepEqual(r.wait.settled, [], 'already done, but deciding')
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.deepEqual(s.runs.get('p1', r.id).wait.settled, [])
  s.statuses.set('s1', 'done')
  s.engine.onSessionDecision('p1', 's1', 'dismissed')
  assert.deepEqual(s.runs.get('p1', r.id).wait.settled, ['s1'])
})

test('W8: a sessions wait: an answer waits for the turn it starts, a dismiss after viewing settles, complete settles', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  const stored = () => s.runs.get('p1', r.id)
  const to = (id, status, decision) => { s.statuses.set(id, { status, running: true, ...(decision ? { decision: true } : {}) }); s.engine.onSessionStatus('p1', id, status) }
  const clear = (id, how) => { const { decision: _d, ...rest } = s.statuses.get(id); s.statuses.set(id, rest); s.engine.onSessionDecision('p1', id, how) }
  // s1: held at done, answered while still done (input leaves done as is), then its new turn
  to('s1', 'done', true)
  clear('s1', 'answered')
  assert.deepEqual([stored().wait.settled, stored().wait.busyNeeded], [[], ['s1']])
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.deepEqual(stored().wait.settled, [], 'a done before its new turn is the old one')
  to('s1', 'working')
  assert.deepEqual([stored().wait.settled, stored().wait.busyNeeded ?? []], [[], []])
  to('s1', 'done')
  assert.deepEqual(stored().wait.settled, ['s1'])
  // s2: held at done, viewed (idle), then dismissed
  to('s2', 'done', true)
  to('s2', 'idle', true)
  assert.deepEqual(stored().wait.settled, ['s1'])
  clear('s2', 'dismissed')
  assert.deepEqual(stored().wait.settled, ['s1', 's2'])
  // s3: marked complete with its decision still open
  to('s3', 'complete', true)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.settled], ['succeeded', ['s1', 's2', 's3']])
})

test('W8: a sessions wait: answered while done, then marked complete, settles and leaves busyNeeded', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  const stored = () => s.runs.get('p1', r.id)
  s.statuses.set('s1', { status: 'done', running: true, decision: true })
  s.engine.onSessionStatus('p1', 's1', 'done')
  s.statuses.set('s1', 'done')
  s.engine.onSessionDecision('p1', 's1', 'answered')
  assert.deepEqual([stored().wait.settled, stored().wait.busyNeeded], [[], ['s1']])
  s.statuses.set('s1', 'complete')
  s.engine.onSessionStatus('p1', 's1', 'complete')
  assert.deepEqual([stored().wait.settled, stored().wait.busyNeeded], [['s1'], undefined])
  // s2: answered while done, marked complete, then a dismiss settles it as complete
  s.statuses.set('s2', 'done')
  s.engine.onSessionDecision('p1', 's2', 'answered')
  assert.deepEqual(stored().wait.busyNeeded, ['s2'])
  s.statuses.set('s2', 'complete')
  s.engine.onSessionDecision('p1', 's2', 'dismissed')
  assert.deepEqual([stored().wait.settled, stored().wait.busyNeeded], [['s1', 's2'], undefined])
})

test('W8: an answer to a sessions wait while already working needs no new busy; a dismiss while working settles nothing', async () => {
  const s = setup([line([team()])], { handlers: fake })
  const r = await s.run()
  const stored = () => s.runs.get('p1', r.id)
  s.statuses.set('s1', 'working')
  s.engine.onSessionDecision('p1', 's1', 'answered')
  s.engine.onSessionDecision('p1', 's1', 'dismissed')
  assert.deepEqual([stored().wait.settled, stored().wait.busyNeeded], [[], undefined])
  s.statuses.set('s1', 'done')
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.deepEqual(stored().wait.settled, ['s1'])
})

test('W8: a sessions wait keeps busyNeeded across a restart; arm leaves such a session unsettled while it works', async () => {
  const s = setup([line([team()])], { handlers: fake })
  s.statuses.set('s1', { status: 'done', running: true, decision: true })
  const r = await s.run()
  s.statuses.set('s1', 'done')
  s.engine.onSessionDecision('p1', 's1', 'answered')
  assert.deepEqual(s.runs.get('p1', r.id).wait.busyNeeded, ['s1'])
  s.engine.stop()
  const fresh = s.restart()
  fresh.recover()
  assert.deepEqual([s.runs.get('p1', r.id).wait.settled, s.runs.get('p1', r.id).wait.busyNeeded], [[], ['s1']], 'done, but its new turn has not run')
  fresh.stop()
  s.statuses.set('s1', 'working')
  const again = s.restart()
  again.recover()
  assert.deepEqual([s.runs.get('p1', r.id).wait.settled, s.runs.get('p1', r.id).wait.busyNeeded], [[], undefined], 'working: its new turn is under way')
  s.statuses.set('s1', 'stopped')
  again.onSessionStatus('p1', 's1', 'exited')
  assert.deepEqual([s.runs.get('p1', r.id).wait.settled, s.runs.get('p1', r.id).wait.busyNeeded], [['s1'], undefined], 'exited always settles')
})
