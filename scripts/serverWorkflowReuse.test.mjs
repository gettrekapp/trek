// scripts/serverWorkflowReuse.test.mjs — session reuse: Start agent / Start agents prompt the sessions they started on an
// earlier pass (reuse, reusePrompt), and the Close sessions step, with a fake env (no agent CLIs).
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
import { findingsNote } from '../src/shared/workflows/findings.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfreuse-')); dirs.push(d); return d }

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
      const session = { id, title: p.title ?? 'Luffy Reviewer', llm: p.llm ?? { provider: 'claude' }, status: 'idle', queue: [], agentSessionId: `agent-${id}`, ...(p.context ? { context: p.context } : {}) }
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

/** t → team → again (If: steps.team.passes < 2) — true → wait (1 min) → team; false → end */
const loop = (config) => {
  const nodes = [node('t', 'trigger.manual'), node('team', 'action.startAgents', config), node('again', 'logic.if', { condition: 'steps.team.passes < 2' }), node('pause', 'logic.wait', { minutes: 1 }), node('end', 'logic.end')]
  const edges = [edge('t', 'next', 'team'), edge('team', 'next', 'again'), edge('again', 'true', 'pause'), edge('pause', 'next', 'team'), edge('again', 'false', 'end')]
  return { id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0 }
}
const two = (over = {}) => ({ agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', prompt: 'Plan' }], wait: true, reuse: true, ...over })
/** Settles every listed session as done */
const settle = (s, ids) => { for (const id of ids) { s.statuses.set(id, 'done'); s.engine.onSessionStatus('p1', id, 'done') } }
/** Settles them, then lets the run move on to its next wait (the steps after a resume run asynchronously) */
const settleAndMove = async (s, r, ids) => { settle(s, ids); await s.engine.settled('p1', r.id) }
const teamPasses = (r) => r.steps.filter((x) => x.nodeId === 'team')

test('reuse: the second pass sends the reusePrompt into the same sessions, starts none, and waits for them to be busy first', async () => {
  const s = setup([loop(two({ reusePrompt: 'Check the fixes on {{ worktree.branch }}' }))])
  const r = await s.run()
  await settleAndMove(s, r, ['s1', 's2'])
  await s.tick(60_000) // the Wait
  const p2 = await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  assert.equal(s.started.length, 2, 'no new session')
  assert.deepEqual(s.calls.map((c) => [c.method, c.params]), [
    ['session.sendPrompt', { sessionId: 's1', text: 'Check the fixes on x' }],
    ['session.sendPrompt', { sessionId: 's2', text: 'Check the fixes on x' }]
  ])
  const second = teamPasses(p2)[1]
  assert.deepEqual(second.outputs, { agents: { luffy: { sessionId: 's1', status: 'started' }, nami: { sessionId: 's2', status: 'started' } } })
  assert.deepEqual(second.inputs.reused, ['luffy', 'nami'])
  assert.equal(second.inputs.agents.luffy.prompt, 'Check the fixes on x')
  assert.deepEqual(p2.wait, { kind: 'sessions', sessionIds: ['s1', 's2'], settled: [], busyNeeded: ['s1', 's2'], timeoutAt: p2.wait.timeoutAt })
  // Still done from the last pass: no settle until busy
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.deepEqual(s.runs.get('p1', r.id).wait.settled, [])
  for (const id of ['s1', 's2']) { s.statuses.set(id, 'working'); s.engine.onSessionStatus('p1', id, 'working') }
  settle(s, ['s1', 's2'])
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded', done.error)
})

test('reuse with no reusePrompt sends the agent\'s own prompt again', async () => {
  const s = setup([loop(two())])
  const r = await s.run()
  await settleAndMove(s, r, ['s1', 's2'])
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  assert.deepEqual(s.calls.map((c) => c.params.text), ['Review', 'Plan'])
  assert.equal(teamPasses(s.runs.get('p1', r.id))[1].inputs.agents.nami.prompt, 'Plan')
})

test('reuse: an agent whose session ended gets a fresh one with its first prompt; the others are reused', async () => {
  const s = setup([loop(two({ reusePrompt: 'Again' }))])
  const r = await s.run()
  settle(s, ['s1'])
  s.statuses.set('s2', 'gone')
  s.engine.onSessionStatus('p1', 's2', 'exited')
  await s.engine.settled('p1', r.id)
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  assert.deepEqual(s.started.map((p) => p.prompt), ['Review', 'Plan', 'Plan'])
  assert.deepEqual(s.calls.map((c) => [c.method, c.params.sessionId]), [['session.sendPrompt', 's1']])
  const second = teamPasses(s.runs.get('p1', r.id))[1]
  assert.deepEqual(second.outputs.agents, { luffy: { sessionId: 's1', status: 'started' }, nami: { sessionId: 's3', status: 'started' } })
  assert.deepEqual(second.inputs.reused, ['luffy'])
  assert.deepEqual(s.runs.get('p1', r.id).wait.busyNeeded, ['s1'])
})

test('reuse: a session still busy from its last pass fails the step and nothing is sent', async () => {
  // The first pass doesn't wait, so the loop comes back while luffy works
  const s = setup([loop(two({ wait: false }))])
  s.statuses.set('s2', 'done')
  const r = await s.run()
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.error], ['failed', 'team: luffy is still working on its last pass'])
  assert.deepEqual(s.calls, [])
  assert.equal(s.started.length, 2)
})

test('reuse off: every pass starts new sessions (unchanged)', async () => {
  const s = setup([loop(two({ reuse: false }))])
  const r = await s.run()
  await settleAndMove(s, r, ['s1', 's2'])
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  assert.equal(s.started.length, 4)
  assert.equal(s.runs.get('p1', r.id).wait.busyNeeded, undefined)
})

test('reuse: a finding reported after the second pass started counts for that pass only', async () => {
  const s = setup([loop(two())])
  const r = await s.run()
  assert.deepEqual(s.engine.reportFinding('p1', r.id, 'team', 's1', { severity: 'critical', title: 'Old' }).ok, true)
  await settleAndMove(s, r, ['s1', 's2'])
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  s.engine.reportFinding('p1', r.id, 'team', 's1', { severity: 'minor', title: 'New' })
  const run = s.runs.get('p1', r.id)
  const passes = run.steps.map((x, i) => [x.nodeId, i]).filter(([id]) => id === 'team').map(([, i]) => i)
  assert.deepEqual(run.findings.map((f) => [f.title, f.pass]), [['Old', passes[0]], ['New', passes[1]]])
})

const loopOne = (config) => {
  const w = loop({})
  w.nodes[1] = node('team', 'action.startAgent', config)
  return w
}

test('Start agent reuse: the second pass prompts the same session and its wait needs it busy first', async () => {
  const s = setup([loopOne({ prompt: 'Review', wait: true, reuse: true, reusePrompt: 'Again' })])
  const r = await s.run()
  await settleAndMove(s, r, ['s1'])
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  assert.equal(s.started.length, 1)
  assert.deepEqual(s.calls.map((c) => [c.method, c.params]), [['session.sendPrompt', { sessionId: 's1', text: 'Again' }]])
  const run = s.runs.get('p1', r.id)
  assert.deepEqual([teamPasses(run)[1].sessionId, teamPasses(run)[1].inputs.reused, teamPasses(run)[1].inputs.prompt], ['s1', true, 'Again'])
  assert.deepEqual(run.wait, { kind: 'session', sessionId: 's1', timeoutAt: run.wait.timeoutAt, needsBusy: true })
})

test('Start agent reuse: a gone session starts a fresh one; a busy one fails the step', async () => {
  const s = setup([loopOne({ prompt: 'Review', wait: true, reuse: true })])
  const r = await s.run()
  s.statuses.set('s1', 'gone')
  s.engine.onSessionStatus('p1', 's1', 'exited')
  await s.engine.settled('p1', r.id)
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  assert.deepEqual(s.started.map((p) => p.prompt), ['Review', 'Review'])
  assert.equal(teamPasses(s.runs.get('p1', r.id))[1].sessionId, 's2')

  const b = setup([loopOne({ prompt: 'Review', wait: false, reuse: true })])
  const rb = await b.run()
  await b.tick(60_000)
  assert.equal((await b.engine.settled('p1', rb.id)).error, 'team: the agent is still working on its last pass')
  assert.deepEqual(b.calls, [])
  assert.equal(b.started.length, 1)
})

test('Close sessions closes every session the steps started, across passes, once each; one already gone is skipped', async () => {
  const w = loop(two({ reuse: false }))
  w.nodes.push(node('close', 'action.closeSessions', { from: ['team'] }))
  w.edges = w.edges.map((e) => (e.from.node === 'again' && e.from.port === 'false' ? edge('again', 'false', 'close') : e))
  w.edges.push(edge('close', 'next', 'end'))
  const s = setup([w])
  const r = await s.run()
  await settleAndMove(s, r, ['s1', 's2'])
  await s.tick(60_000)
  await s.engine.settled('p1', r.id) // the second pass has run (settled answers once the run waits or ends)
  // s1 was closed by the user meanwhile: gone from the project
  s.projects.apply('p1', (d) => { const wt = d.repositories[0].worktrees[0]; wt.sessions = wt.sessions.filter((x) => x.id !== 's1') })
  settle(s, ['s3', 's4'])
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded', done.error)
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.close').map((c) => c.params.sessionId), ['s2', 's3', 's4'])
  assert.deepEqual(done.steps.find((x) => x.nodeId === 'close').outputs, { closed: 3 })
})

test('Close sessions: a close that fails fails the step with the count so far', async () => {
  const w = line([node('team', 'action.startAgents', two({ reuse: false })), node('close', 'action.closeSessions', { from: ['team'] })])
  const s = setup([w])
  const realCall = s.env.call
  s.env.call = async (p, method, params) => { if (method === 'session.close' && params.sessionId === 's2') throw new Error('nope'); return realCall(p, method, params) }
  const r = await s.run()
  settle(s, ['s1', 's2'])
  const done = await s.engine.settled('p1', r.id)
  assert.match(done.error, /^close: couldn't close .+: nope$/)
  assert.deepEqual(done.steps.find((x) => x.nodeId === 'close').outputs, { closed: 1 })
})

// ---- Review fixes ----

/** Moves a session into another worktree (wt2) or, with `to` null, into the Global panel */
const moveSession = (s, id, to) => s.projects.apply('p1', (d) => {
  const repo = d.repositories[0]
  if (!repo.worktrees.some((w) => w.id === 'wt2')) repo.worktrees.push({ id: 'wt2', name: 'y', path: '/y', branch: 'y', isMain: false, loaded: true, sessions: [] })
  const all = [d.globalSessions, ...repo.worktrees.map((w) => w.sessions)]
  const list = all.find((l) => l.some((x) => x.id === id))
  const session = list.splice(list.findIndex((x) => x.id === id), 1)[0]
  if (to === null) d.globalSessions.push(session)
  else repo.worktrees.find((w) => w.id === to).sessions.push(session)
})

test('reuse: a pass that failed (an agent busy) and was continued past leaves the sessions to the pass after it', async () => {
  const w = loop(two({ wait: false }))
  w.nodes[1].onError = 'continue'
  w.nodes[2].config.condition = 'steps.team.passes < 3'
  const s = setup([w])
  s.statuses.set('s2', 'done')
  const r = await s.run()
  await s.tick(60_000)
  const second = await s.engine.settled('p1', r.id)
  assert.deepEqual(teamPasses(second).map((x) => [x.status, x.error]), [['succeeded', undefined], ['failed', 'luffy is still working on its last pass']])
  s.statuses.set('s1', 'done')
  await s.tick(60_000)
  const third = await s.engine.settled('p1', r.id)
  assert.equal(s.started.length, 2, 'no new session')
  assert.deepEqual(s.calls.map((c) => c.params.sessionId), ['s1', 's2'])
  assert.deepEqual(teamPasses(third)[2].inputs.reused, ['luffy', 'nami'])
})

test('Start agent reuse: a failed pass in between leaves the session to the pass after it', async () => {
  const w = loopOne({ prompt: 'Review', wait: false, reuse: true })
  w.nodes[1].onError = 'continue'
  w.nodes[2].config.condition = 'steps.team.passes < 3'
  const s = setup([w])
  const r = await s.run()
  await s.tick(60_000)
  await s.engine.settled('p1', r.id)
  s.statuses.set('s1', 'done')
  await s.tick(60_000)
  const third = await s.engine.settled('p1', r.id)
  assert.equal(s.started.length, 1)
  assert.deepEqual(teamPasses(third).map((x) => [x.status, x.sessionId]), [['succeeded', 's1'], ['failed', undefined], ['succeeded', 's1']])
})

test('reuse: a session now in another worktree than the run\'s is not reused: a fresh one starts', async () => {
  const s = setup([loop(two({ wait: false }))])
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'done')
  const r = await s.run()
  moveSession(s, 's1', 'wt2')
  await s.tick(60_000)
  const run = await s.engine.settled('p1', r.id)
  assert.deepEqual(s.started.map((p) => [p.prompt, p.worktreeId]), [['Review', 'wt1'], ['Plan', 'wt1'], ['Review', 'wt1']])
  assert.deepEqual(s.calls.map((c) => c.params.sessionId), ['s2'])
  assert.deepEqual(teamPasses(run)[1].outputs.agents, { luffy: { sessionId: 's3', status: 'started' }, nami: { sessionId: 's2', status: 'started' } })
})

test('reuse with where global: only a session still in the Global panel is reused', async () => {
  const s = setup([loop(two({ wait: false, where: 'global' }))])
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'done')
  const r = await s.run()
  assert.deepEqual(s.started.map((p) => p.worktreeId), [null, null])
  moveSession(s, 's1', 'wt1')
  await s.tick(60_000)
  await s.engine.settled('p1', r.id)
  assert.deepEqual(s.started.map((p) => p.worktreeId), [null, null, null])
  assert.deepEqual(s.calls.map((c) => c.params.sessionId), ['s2'])
})

test('Start agent reuse: a session now in another worktree starts a fresh one', async () => {
  const s = setup([loopOne({ prompt: 'Review', wait: false, reuse: true })])
  s.statuses.set('s1', 'done')
  const r = await s.run()
  moveSession(s, 's1', 'wt2')
  await s.tick(60_000)
  const run = await s.engine.settled('p1', r.id)
  assert.deepEqual([s.started.length, s.calls.length, teamPasses(run)[1].sessionId], [2, 0, 's2'])
})

test('reuse: a complete session is reused, even with an open decision; a done one with an open decision is busy', async () => {
  const s = setup([loop(two({ wait: false }))])
  s.statuses.set('s1', { status: 'complete', running: true, decision: true })
  s.statuses.set('s2', 'complete')
  const r = await s.run()
  await s.tick(60_000)
  const run = await s.engine.settled('p1', r.id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.calls.map((c) => c.params.sessionId), ['s1', 's2'])

  const b = setup([loop(two({ wait: false }))])
  b.statuses.set('s1', 'done')
  b.statuses.set('s2', { status: 'done', running: true, decision: true })
  const rb = await b.run()
  await b.tick(60_000)
  const ended = await b.engine.settled('p1', rb.id)
  assert.deepEqual([ended.error, b.calls.length, b.started.length], ['team: nami is still working on its last pass', 0, 2])
})

test('reuse: the findings note follows the reusePrompt when a later Work through findings reads the step', async () => {
  const w = loop(two({ wait: false, reusePrompt: 'Again' }))
  w.nodes.push(node('fix', 'action.workFindings', { from: ['team'], where: 'new', prompt: 'Fix {{ finding.title }}' }))
  w.edges = w.edges.map((e) => (e.from.node === 'again' && e.from.port === 'false' ? edge('again', 'false', 'fix') : e))
  w.edges.push(edge('fix', 'next', 'end'))
  const s = setup([w])
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'done')
  const r = await s.run()
  await s.tick(60_000)
  const run = await s.engine.settled('p1', r.id)
  assert.equal(run.status, 'succeeded', run.error)
  const text = `Again\n\n${findingsNote('Ship')}`
  assert.deepEqual(s.calls.map((c) => c.params.text), [text, text])
  assert.equal(teamPasses(run)[1].inputs.agents.luffy.prompt, text)
})

test("reuse: a prompt that fails fails the step with the agents handled before it on its record", async () => {
  const s = setup([loop(two({ wait: false }))])
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'done')
  const realCall = s.env.call
  s.env.call = async (p, method, params) => { if (method === 'session.sendPrompt' && params.sessionId === 's2') throw new Error('nope'); return realCall(p, method, params) }
  const r = await s.run()
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.equal(ended.error, "team: couldn't prompt nami: nope")
  assert.deepEqual(teamPasses(ended)[1].outputs, { agents: { luffy: { sessionId: 's1', status: 'started' } } })
})

test("Start agent reuse: a prompt that fails is the step's error", async () => {
  const s = setup([loopOne({ prompt: 'Review', wait: false, reuse: true })])
  s.statuses.set('s1', 'done')
  s.env.call = async () => { throw new Error('nope') }
  const r = await s.run()
  await s.tick(60_000)
  assert.equal((await s.engine.settled('p1', r.id)).error, "team: couldn't prompt the agent: nope")
})

test('Close sessions: a session the close finds gone (NOT_FOUND) is skipped, not counted', async () => {
  const w = line([node('team', 'action.startAgents', two({ reuse: false })), node('close', 'action.closeSessions', { from: ['team'] })])
  const s = setup([w])
  const realCall = s.env.call
  s.env.call = async (p, method, params) => {
    if (method === 'session.close' && params.sessionId === 's1') throw Object.assign(new Error('No session with id "s1"'), { code: 'NOT_FOUND' })
    return realCall(p, method, params)
  }
  const r = await s.run()
  settle(s, ['s1', 's2'])
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded', done.error)
  assert.deepEqual(done.steps.find((x) => x.nodeId === 'close').outputs, { closed: 1 })
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.close').map((c) => c.params.sessionId), ['s2'])
})

test("Close sessions closes a Work through findings fixer's session with the agents'", async () => {
  const w = line([
    node('team', 'action.startAgents', two({ reuse: false })),
    node('fix', 'action.workFindings', { from: ['team'], where: 'new', prompt: 'Fix {{ finding.title }}', severities: ['critical'] }),
    node('close', 'action.closeSessions', { from: ['team', 'fix'] })
  ])
  const s = setup([w])
  const r = await s.run()
  assert.equal(s.engine.reportFinding('p1', r.id, 'team', 's1', { severity: 'critical', title: 'SQL' }).ok, true)
  await settleAndMove(s, r, ['s1', 's2'])
  assert.equal(s.started[2].prompt.startsWith('Fix SQL'), true)
  s.statuses.set('s3', 'done')
  s.engine.onSessionStatus('p1', 's3', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded', done.error)
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.close').map((c) => c.params.sessionId), ['s1', 's2', 's3'])
  assert.deepEqual(done.steps.find((x) => x.nodeId === 'close').outputs, { closed: 3 })
})

test('Close sessions closes only sessions this run started: a Global tab the user opened, used by Work through findings in its tab, stays open', async () => {
  const w = line([
    node('team', 'action.startAgents', two({ reuse: false })),
    node('qb', 'action.quickButton', { buttonId: 'rc', where: 'globalTab', tabTitle: 'Claude', wait: false }),
    node('fix', 'action.workFindings', { from: ['team'], where: 'step', stepFrom: 'qb', prompt: 'Fix {{ finding.title }}', severities: ['critical'] }),
    node('close', 'action.closeSessions', { from: ['team', 'fix'] })
  ])
  const s = setup([w])
  s.projects.apply('p1', (d) => {
    d.settings.globalTerminalButtons = [{ id: 'rc', label: 'Request Changes', text: 'Request changes on [session_title]' }]
    d.globalSessions.push({ id: 'mine', title: 'Claude', llm: { provider: 'claude' }, status: 'idle', queue: [] })
  })
  const r = await s.run()
  assert.equal(s.engine.reportFinding('p1', r.id, 'team', 's1', { severity: 'critical', title: 'SQL' }).ok, true)
  await settleAndMove(s, r, ['s1', 's2'])
  assert.deepEqual(s.calls.map((c) => [c.method, c.params.sessionId]), [['session.sendPrompt', 'mine'], ['session.sendPrompt', 'mine']])
  assert.equal(s.runs.get('p1', r.id).steps.find((x) => x.nodeId === 'fix').sessionId, 'mine')
  s.engine.onSessionStatus('p1', 'mine', 'working')
  s.statuses.set('mine', 'done')
  s.engine.onSessionStatus('p1', 'mine', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded', done.error)
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.close').map((c) => c.params.sessionId), ['s1', 's2'])
  assert.deepEqual(done.steps.find((x) => x.nodeId === 'close').outputs, { closed: 2 })
})

test('Close sessions (handler): a session started by another run, or with no context, is left open', async () => {
  const s = setup([])
  s.projects.apply('p1', (d) => {
    const own = { kind: 'workflow', workflowId: 'w1', runId: 'r', nodeId: 'team' }
    d.globalSessions.push(
      { id: 'a', title: 'A', llm: { provider: 'claude' }, status: 'idle', queue: [], context: own },
      { id: 'b', title: 'B', llm: { provider: 'claude' }, status: 'idle', queue: [], context: { ...own, runId: 'other' } },
      { id: 'c', title: 'C', llm: { provider: 'claude' }, status: 'idle', queue: [] },
      { id: 'd', title: 'D', llm: { provider: 'claude' }, status: 'idle', queue: [], context: { kind: 'automation', automationId: 'x' } }
    )
  })
  const ctx = {
    project: s.project(), node: node('close', 'action.closeSessions', { from: ['team'] }), values: {}, env: s.env,
    run: { id: 'r', workflowId: 'w1', workflowName: 'Ship', subject: null, steps: [{ nodeId: 'team', kind: 'action.startAgent', status: 'succeeded', sessionId: 'a', startedAt: 1 }, { nodeId: 'team', kind: 'action.startAgent', status: 'succeeded', sessionId: 'b', startedAt: 2 }, { nodeId: 'team', kind: 'action.startAgent', status: 'succeeded', sessionId: 'c', startedAt: 3 }, { nodeId: 'team', kind: 'action.startAgent', status: 'succeeded', sessionId: 'd', startedAt: 4 }] }
  }
  const result = await NODE_HANDLERS['action.closeSessions'].run(ctx)
  assert.deepEqual(result.outputs, { closed: 1 })
  assert.deepEqual(s.calls.map((c) => c.params.sessionId), ['a'])
})

test('reuse: an agent with nothing to send on a later pass (typed, no prompt, a type with no first message) fails the step before anything is sent', async () => {
  const w = loop({ agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', prompt: '', sessionTypeId: 'quiet' }], wait: false, reuse: true })
  const s = setup([w])
  s.projects.apply('p1', (d) => { d.settings.sessionTypes.push({ id: 'quiet', name: 'Quiet', systemPrompt: 'Hush', initialMessage: '' }) })
  s.statuses.set('s1', 'done')
  s.statuses.set('s2', 'done')
  const r = await s.run()
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.error], ['failed', 'team: nami has nothing to send on a later pass: set Prompt on later passes'])
  assert.deepEqual([s.calls.length, s.started.length], [0, 2])
})

test('Start agent reuse: nothing to send on a later pass fails the step', async () => {
  const s = setup([loopOne({ prompt: '', sessionTypeId: 'quiet', wait: false, reuse: true })])
  s.projects.apply('p1', (d) => { d.settings.sessionTypes.push({ id: 'quiet', name: 'Quiet', systemPrompt: 'Hush', initialMessage: '' }) })
  s.statuses.set('s1', 'done')
  const r = await s.run()
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.error, s.calls.length], ['team: the agent has nothing to send on a later pass: set Prompt on later passes', 0])
})
