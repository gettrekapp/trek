// scripts/serverWorkflowFindings.test.mjs — Workflows W7b: recording findings (the engine and the run store), a step's
// findings output, and Work through findings, with a fake env (no agent CLIs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore, mergeFindings } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'
import { runValues } from '../server/src/workflows/values.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wffindings-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const wf = (nodes, edges) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0 })
const line = (steps) => {
  const nodes = [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')]
  return wf(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))
}
const team = (over = {}) => node('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'franky', prompt: 'Docker' }, { key: 'nami', prompt: 'Plan' }], wait: true, ...over })
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
const SQL = { severity: 'critical', title: 'SQL injection', file: 'src/login.ts', line: 42 }
const PORT = { severity: 'important', title: 'Port clash' }
const TYPO = { severity: 'minor', title: 'Typo' }

/** As scripts/serverWorkflowAgents.test.mjs's setup: one project, sessions s1, s2… started into wt1; statuses default working */
function setup(workflows) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows,
    settings: { terminalButtons: [], sessionTypes: [{ id: 'fixer', name: 'Fixer', initialMessage: 'Fix it' }] },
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
      started.push(p)
      const id = `s${started.length}`
      const session = { id, title: p.title ?? 'Fixer', llm: { provider: 'claude' }, status: 'idle', queue: [], agentSessionId: `agent-${id}`, context: p.context }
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
  const make = () => new WorkflowEngine({ projects, runs, env, handlers: NODE_HANDLERS, newId: () => `run${++ids}`, timers: timerApi })
  const engine = make()
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } }
  const run = async () => engine.settled('p1', engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  const report = (e, runId, nodeId, sessionId, input) => e.reportFinding('p1', runId, nodeId, sessionId, input)
  /** All three agents of `team` settle */
  const settleTeam = (e = engine) => { for (const id of ['s1', 's2', 's3']) e.onSessionStatus('p1', id, 'done') }
  return { engine, projects, runs, env, timers, tick, started, calls, statuses, run, report, settleTeam, restart: make, project: () => projects.require('p1') }
}

// ---- Task 2: recording, the store, the output ----

test('reportFinding: a Start agents agent, while the step waits: its key, the pass, the time; ids in report order', async () => {
  const s = setup([line([team()])])
  const r = await s.run()
  assert.deepEqual(s.report(s.engine, r.id, 'team', 's2', PORT), { ok: true, id: 'f1' })
  assert.deepEqual(s.report(s.engine, r.id, 'team', 's1', SQL), { ok: true, id: 'f2' })
  assert.deepEqual(s.runs.get('p1', r.id).findings, [
    { id: 'f1', nodeId: 'team', pass: 1, sessionId: 's2', agent: 'franky', severity: 'important', title: 'Port clash', at: 1000 },
    { id: 'f2', nodeId: 'team', pass: 1, sessionId: 's1', agent: 'luffy', severity: 'critical', title: 'SQL injection', file: 'src/login.ts', line: 42, at: 1000 }
  ])
})

test('reportFinding: a Start agent is named by its recorded tab title, else its node id', async () => {
  const titled = setup([line([node('one', 'action.startAgent', { prompt: 'Review', title: 'Release review', wait: true })])])
  const r = await titled.run()
  titled.report(titled.engine, r.id, 'one', 's1', TYPO)
  assert.equal(titled.runs.get('p1', r.id).findings[0].agent, 'Release review')
})

test('reportFinding refuses an ended run, a session its step has no record of, and a run at 200 findings', async () => {
  const s = setup([line([team()])])
  const r = await s.run()
  assert.deepEqual(s.report(s.engine, r.id, 'team', 's9', TYPO), { ok: false, message: "this session's step has no record in its run (the server may have stopped while starting it)" })
  assert.deepEqual(s.report(s.engine, r.id, 'other', 's1', TYPO), { ok: false, message: "this session's step has no record in its run (the server may have stopped while starting it)" })
  const stored = s.runs.get('p1', r.id)
  stored.findings = Array.from({ length: 200 }, (_, i) => ({ id: `f${i + 1}`, nodeId: 'team', pass: 1, sessionId: 's1', agent: 'luffy', severity: 'minor', title: `t${i}`, at: 1000 }))
  s.runs.save(stored)
  assert.deepEqual(s.report(s.engine, r.id, 'team', 's1', TYPO), { ok: false, message: 'this run already has 200 findings' })
  s.engine.cancel('p1', r.id)
  assert.deepEqual(s.report(s.engine, r.id, 'team', 's1', TYPO), { ok: false, message: 'the run that started this session has ended' })
  assert.deepEqual(s.report(s.engine, 'nope', 'team', 's1', TYPO), { ok: false, message: 'the run that started this session has ended' })
})

test("the run store never drops a finding: a save of an older copy keeps the stored ones", async () => {
  const s = setup([line([team()])])
  const r = await s.run()
  const older = s.runs.get('p1', r.id)
  s.report(s.engine, r.id, 'team', 's1', SQL)
  older.updatedAt = 5
  s.runs.save(older)
  assert.deepEqual(s.runs.get('p1', r.id).findings.map((f) => f.id), ['f1'])
  assert.deepEqual(mergeFindings([{ id: 'f1' }], [{ id: 'f1' }, { id: 'f2' }]).map((f) => f.id), ['f1', 'f2'])
})

test('an If reads the counts; a finding reported after Start agents ended (no Wait) still counts', async () => {
  const nodes = [
    node('t', 'trigger.manual'), team({ wait: false }), node('pause', 'logic.wait', { minutes: 1 }),
    node('if1', 'logic.if', { condition: 'steps.team.findings.critical > 0' }), node('yes', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })
  ]
  const edges = [edge('t', 'next', 'team'), edge('team', 'next', 'pause'), edge('pause', 'next', 'if1'), edge('if1', 'true', 'yes'), edge('if1', 'false', 'no')]
  const s = setup([wf(nodes, edges)])
  const r = await s.run()
  assert.equal(r.wait.kind, 'time')
  s.report(s.engine, r.id, 'team', 's1', SQL)
  await s.tick(60_000)
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, done.steps.find((x) => x.nodeId === 'if1').port], ['succeeded', 'true'])
  // Never stored in the step's outputs: computed when read
  assert.equal(Object.hasOwn(done.steps[1].outputs, 'findings'), false)
})

test("runValues: steps.<id>.findings is the shown record's pass (a loop's latest)", () => {
  const s = setup([])
  const run = {
    subject: null, inputs: {}, trigger: { kind: 'manual', by: 'user', test: false },
    steps: [
      { nodeId: 't', kind: 'trigger.manual', status: 'succeeded', startedAt: 1 },
      { nodeId: 'team', kind: 'action.startAgents', status: 'succeeded', outputs: { agents: {} }, startedAt: 1 },
      { nodeId: 'team', kind: 'action.startAgents', status: 'succeeded', outputs: { agents: {} }, startedAt: 2 }
    ],
    findings: [
      { id: 'f1', nodeId: 'team', pass: 1, sessionId: 's1', agent: 'luffy', severity: 'critical', title: 'old', at: 1 },
      { id: 'f2', nodeId: 'team', pass: 2, sessionId: 's4', agent: 'luffy', severity: 'minor', title: 'new', at: 2 }
    ]
  }
  const team2 = runValues(s.project(), run).steps.team
  assert.deepEqual([team2.findings.critical, team2.findings.minor, team2.findings.items.map((i) => i.title)], [0, 1, ['new']])
})

test('findings reported while the step waits survive the resume and the end (each saves its own copy of the run)', async () => {
  const s = setup([line([team(), node('pause', 'logic.wait', { minutes: 1 })])])
  const r = await s.run()
  s.report(s.engine, r.id, 'team', 's1', SQL)
  s.report(s.engine, r.id, 'team', 's3', TYPO)
  s.settleTeam()
  const paused = await s.engine.settled('p1', r.id)
  assert.equal(paused.wait.kind, 'time')
  assert.equal(paused.findings.length, 2)
  await s.tick(60_000)
  const done = await s.engine.settled('p1', r.id)
  assert.equal(done.status, 'succeeded')
  assert.deepEqual(done.findings.map((f) => [f.id, f.agent]), [['f1', 'luffy'], ['f2', 'nami']])
})

test("a finding reported while a step runs isn't dropped by the step loop's save of its older copy, and the next step reads it", async () => {
  const nodes = [
    node('t', 'trigger.manual'), team({ wait: false }), node('sh', 'action.shell', { command: 'true' }),
    node('if1', 'logic.if', { condition: 'steps.team.findings.critical > 0' }), node('yes', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })
  ]
  const edges = [edge('t', 'next', 'team'), edge('team', 'next', 'sh'), edge('sh', 'next', 'if1'), edge('if1', 'true', 'yes'), edge('if1', 'false', 'no')]
  const s = setup([wf(nodes, edges)])
  let runId
  s.env.shell = async () => {
    // The loop holds its copy of the run across this await; the report saves the stored one
    assert.deepEqual(s.report(s.engine, runId, 'team', 's2', SQL), { ok: true, id: 'f1' })
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
  }
  runId = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  const done = await s.engine.settled('p1', runId)
  assert.deepEqual([done.status, done.steps.find((x) => x.nodeId === 'if1').port], ['succeeded', 'true'])
  assert.deepEqual(done.findings.map((f) => [f.id, f.agent]), [['f1', 'franky']])
})

test("a finding reported during a step's ticket read counts in that step", async () => {
  const nodes = [
    node('t', 'trigger.manual'), team({ wait: false }),
    node('if1', 'logic.if', { condition: 'ticket.priority == "high" && steps.team.findings.critical > 0' }), node('yes', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })
  ]
  const edges = [edge('t', 'next', 'team'), edge('team', 'next', 'if1'), edge('if1', 'true', 'yes'), edge('if1', 'false', 'no')]
  const s = setup([wf(nodes, edges)])
  s.projects.apply('p1', (d) => { d.repositories[0].branchData = { x: { ticket: 'TOW-1' } } })
  let runId
  s.env.reads = {
    ticket: async () => {
      assert.deepEqual(s.report(s.engine, runId, 'team', 's1', SQL), { ok: true, id: 'f1' })
      return { title: 'Fix login', description: '', status: 'In Review', statusKind: 'started', assignee: null, assignedToMe: false, labels: [], priority: 'high' }
    },
    pr: async () => { throw new Error('no PR') }
  }
  runId = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  const done = await s.engine.settled('p1', runId)
  assert.deepEqual([done.status, done.steps.find((x) => x.nodeId === 'if1').port], ['succeeded', 'true'])
})

test('reportFinding stores the known fields only, with the engine\'s own after the input', async () => {
  const s = setup([line([team()])])
  const r = await s.run()
  s.report(s.engine, r.id, 'team', 's1', { ...TYPO, id: 'x', nodeId: 'evil', pass: 9, agent: 'me', at: 1, extra: true })
  assert.deepEqual(s.runs.get('p1', r.id).findings, [{ id: 'f1', nodeId: 'team', pass: 1, sessionId: 's1', agent: 'luffy', severity: 'minor', title: 'Typo', at: 1000 }])
  assert.deepEqual(s.runs.findings('p1', r.id).map((f) => f.id), ['f1'])
  assert.equal(s.runs.findings('p1', 'nope'), undefined)
})
