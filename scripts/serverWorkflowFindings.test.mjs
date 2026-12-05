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

// ---- Task 4: Work through findings ----

const PROMPT = 'Fix {{ finding.title }} ({{ finding.severity }} from {{ finding.agent }}) at {{ finding.location }}'
const fix = (over = {}) => node('fix', 'action.workFindings', { from: ['team'], where: 'new', prompt: PROMPT, ...over })
const sent = (s) => s.calls.filter((c) => c.method === 'session.sendPrompt').map((c) => [c.params.sessionId, c.params.text])
/** team waits; three findings reported (important, critical, minor); the agents settle; the run is at the fix step */
async function atFix(s) {
  const r = await s.run()
  s.report(s.engine, r.id, 'team', 's2', PORT)
  s.report(s.engine, r.id, 'team', 's1', SQL)
  s.report(s.engine, r.id, 'team', 's3', TYPO)
  s.settleTeam()
  return { r, now: await s.engine.settled('p1', r.id) }
}
const fixStep = (run) => run.steps.find((x) => x.nodeId === 'fix')

test('no findings to fix: the step succeeds at once, done 0 of 0, no session', async () => {
  const s = setup([line([team(), fix()])])
  const r = await s.run()
  s.settleTeam()
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).outputs, fixStep(done).progress, s.started.length], ['succeeded', { done: 0, total: 0, sessionId: null }, { index: 0, total: 0, ids: [] }, 3])
})

test('a new fixer: the most severe first as its first message, then each next one once it settles; minor left out by default', async () => {
  const s = setup([line([team(), fix()])])
  const { r, now } = await atFix(s)
  assert.deepEqual([now.status, now.wait.kind, now.wait.sessionId, now.wait.needsBusy], ['waiting', 'session', 's4', undefined])
  assert.deepEqual([s.started[3].prompt, s.started[3].title, s.started[3].context.nodeId], ['Fix SQL injection (critical from luffy) at src/login.ts:42', 'Ship · fix', 'fix'])
  assert.deepEqual(fixStep(now).progress, { index: 0, total: 2, ids: ['f2', 'f1'] })
  s.engine.onSessionStatus('p1', 's4', 'done')
  const second = await s.engine.settled('p1', r.id)
  assert.deepEqual([second.status, second.wait.needsBusy, fixStep(second).progress, fixStep(second).outputs], ['waiting', true, { index: 1, total: 2, ids: ['f2', 'f1'] }, { done: 1, total: 2, sessionId: 's4' }])
  assert.deepEqual(sent(s), [['s4', 'Fix Port clash (important from franky) at ']])
  // One record for the step, however many findings
  assert.equal(second.steps.filter((x) => x.nodeId === 'fix').length, 1)
  s.engine.onSessionStatus('p1', 's4', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).status, fixStep(done).outputs, fixStep(done).progress, fixStep(done).inputs], ['succeeded', 'succeeded', { done: 2, total: 2, sessionId: 's4' }, { index: 2, total: 2, ids: ['f2', 'f1'] }, { where: 'new', total: 2 }])
})

test("in an earlier step's tab: every finding is a prompt to that agent, each waiting for it to be busy then settle", async () => {
  const s = setup([line([team(), fix({ where: 'step', stepFrom: 'team', agent: 'franky', severities: ['critical', 'important', 'minor'] })])])
  const { r, now } = await atFix(s)
  assert.deepEqual([now.wait.sessionId, now.wait.needsBusy, s.started.length], ['s2', true, 3])
  s.engine.onSessionStatus('p1', 's2', 'done')
  await s.engine.settled('p1', r.id)
  s.engine.onSessionStatus('p1', 's2', 'done')
  await s.engine.settled('p1', r.id)
  s.engine.onSessionStatus('p1', 's2', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual(sent(s).map(([id, text]) => [id, text.split(' (')[0]]), [['s2', 'Fix SQL injection'], ['s2', 'Fix Port clash'], ['s2', 'Fix Typo']])
  assert.deepEqual([done.status, fixStep(done).inputs, fixStep(done).outputs], ['succeeded', { where: 'step', total: 3, agent: 'franky' }, { done: 3, total: 3, sessionId: 's2' }])
})

test('a finding that takes too long fails the step: "finding 1 of 2 didn\'t finish within 60 minutes"', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  await s.tick(60 * 60_000)
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).error, fixStep(done).outputs], ['failed', "finding 1 of 2 didn't finish within 60 minutes", { done: 0, total: 2, sessionId: 's4' }])
})

test('the fixer exiting fails the step at its finding', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  s.engine.onSessionStatus('p1', 's4', 'done')
  await s.engine.settled('p1', r.id)
  s.engine.onSessionStatus('p1', 's4', 'exited')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).error, fixStep(done).outputs.done], ['failed', 'the fixer session ended at finding 2 of 2', 1])
})

test('a fixer no agent runs any more before the next finding: the step fails there instead of prompting it', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  s.statuses.set('s4', { status: 'done', running: false })
  s.engine.onSessionStatus('p1', 's4', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).error, sent(s)], ['failed', 'the fixer session ended at finding 2 of 2', []])
})

test('after a restart the step keeps its place and fails there (no agent runs the fixer to re-send to)', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  s.engine.onSessionStatus('p1', 's4', 'done')
  await s.engine.settled('p1', r.id)
  s.statuses.set('s4', 'stopped')
  const fresh = s.restart()
  fresh.recover()
  const done = await fresh.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).error, fixStep(done).progress], ['failed', 'the fixer session ended at finding 2 of 2', { index: 1, total: 2, ids: ['f2', 'f1'] }])
})

test('a cancel while it waits ends the run: no more prompts', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  s.engine.cancel('p1', r.id)
  s.engine.onSessionStatus('p1', 's4', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, sent(s)], ['cancelled', []])
})

test('a finding reported after the step began is not in its list', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  await s.tick(5)
  s.report(s.engine, r.id, 'team', 's1', { severity: 'critical', title: 'Late' })
  s.engine.onSessionStatus('p1', 's4', 'done')
  await s.engine.settled('p1', r.id)
  s.engine.onSessionStatus('p1', 's4', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).outputs.total, sent(s).length], ['succeeded', 2, 1])
})

test('a fixer of a session type, with a title; a run with no worktree starts it in Global', async () => {
  const s = setup([line([team(), fix({ sessionTypeId: 'fixer', title: 'Fixer · {{ worktree.branch }}' })])])
  await atFix(s)
  assert.deepEqual([s.started[3].sessionTypeId, s.started[3].title, s.started[3].worktreeId], ['fixer', 'Fixer · x', 'wt1'])
})

test('a fixer already settled when its wait is armed: the step goes on to the next finding at once (again while the loop is still moving)', async () => {
  const s = setup([line([team(), fix()])])
  s.statuses.set('s4', 'done')
  const { r, now } = await atFix(s)
  // The first wait resumed inside arm; the next loop ran the same record and sent the second finding
  assert.deepEqual([now.status, now.wait.kind, now.wait.needsBusy, fixStep(now).progress, fixStep(now).status], ['waiting', 'session', true, { index: 1, total: 2, ids: ['f2', 'f1'] }, 'waiting'])
  assert.deepEqual(sent(s), [['s4', 'Fix Port clash (important from franky) at ']])
  assert.equal(now.steps.filter((x) => x.nodeId === 'fix').length, 1)
  s.engine.onSessionStatus('p1', 's4', 'working')
  s.engine.onSessionStatus('p1', 's4', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).outputs], ['succeeded', { done: 2, total: 2, sessionId: 's4' }])
})

test("a cancel between the fixer settling and the next finding's prompt (during the step's ticket read): nothing more is sent", async () => {
  const s = setup([line([team(), fix({ prompt: `${PROMPT} [{{ ticket.priority }}]` })])])
  s.projects.apply('p1', (d) => { d.repositories[0].branchData = { x: { ticket: 'TOW-1' } } })
  let release
  let reads = 0
  s.env.reads = {
    ticket: async () => {
      // The first pass reads at once; the second (the step running again) waits until released
      if (++reads > 1) await new Promise((res) => { release = res })
      return { title: 'Fix login', description: '', status: 'In Review', statusKind: 'started', assignee: null, assignedToMe: false, labels: [], priority: 'high' }
    },
    pr: async () => { throw new Error('no PR') }
  }
  const { r, now } = await atFix(s)
  assert.deepEqual([now.wait.kind, s.started[3].prompt], ['session', 'Fix SQL injection (critical from luffy) at src/login.ts:42 [high]'])
  // Past the 30 s read cache, so the second pass reads again
  await s.tick(31_000)
  s.engine.onSessionStatus('p1', 's4', 'done')
  for (let i = 0; i < 50 && !release; i++) await new Promise((res) => setImmediate(res))
  assert.ok(release, 'the second pass is reading its ticket')
  s.engine.cancel('p1', r.id)
  release()
  const done = await s.engine.settled('p1', r.id)
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res))
  assert.deepEqual([done.status, sent(s), fixStep(s.runs.get('p1', r.id)).status], ['cancelled', [], 'cancelled'])
})

test('a cancel while the next finding is being sent: that prompt goes, then nothing more', async () => {
  const s = setup([line([team(), fix({ severities: ['critical', 'important', 'minor'] })])])
  let release
  s.env.call = async (_p, method, params) => {
    s.calls.push({ method, params })
    if (method === 'session.sendPrompt') await new Promise((res) => { release = res })
    return null
  }
  const { r } = await atFix(s)
  s.engine.onSessionStatus('p1', 's4', 'done')
  for (let i = 0; i < 50 && !release; i++) await new Promise((res) => setImmediate(res))
  s.engine.cancel('p1', r.id)
  release()
  const done = await s.engine.settled('p1', r.id)
  s.engine.onSessionStatus('p1', 's4', 'done')
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res))
  assert.deepEqual([done.status, sent(s).length, s.runs.get('p1', r.id).status], ['cancelled', 1, 'cancelled'])
})

test('the list is fixed by id on the first pass: a report in the same millisecond afterwards shifts neither its total nor its order', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  // No tick: the clock still reads the step's start
  s.report(s.engine, r.id, 'team', 's3', { severity: 'critical', title: 'Late critical' })
  s.engine.onSessionStatus('p1', 's4', 'done')
  const second = await s.engine.settled('p1', r.id)
  assert.deepEqual([fixStep(second).progress, sent(s)], [{ index: 1, total: 2, ids: ['f2', 'f1'] }, [['s4', 'Fix Port clash (important from franky) at ']]])
  s.engine.onSessionStatus('p1', 's4', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).outputs], ['succeeded', { done: 2, total: 2, sessionId: 's4' }])
})

test('a cancel while the next finding is being sent: the step is cancelled where it was, no wait left, one prompt', async () => {
  const s = setup([line([team(), fix()])])
  let release
  const { r } = await atFix(s)
  const orig = s.env.call
  s.env.call = (...a) => { orig(...a); return new Promise((res) => { release = res }) }
  s.engine.onSessionStatus('p1', 's4', 'done')
  await new Promise((res) => setImmediate(res))
  const mid = s.runs.get('p1', r.id)
  assert.deepEqual([mid.status, fixStep(mid).status, fixStep(mid).progress.index], ['running', 'running', 1])
  s.engine.cancel('p1', r.id)
  release(null)
  await s.engine.settled('p1', r.id)
  await new Promise((res) => setImmediate(res))
  const fin = s.runs.get('p1', r.id)
  assert.deepEqual([fin.status, fixStep(fin).status, fixStep(fin).progress.index, fin.wait, sent(s).length], ['cancelled', 'cancelled', 1, undefined, 1])
})

test('a restart while the next finding was being sent (stored running): the step is interrupted, its place and outputs kept', async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  s.env.call = () => new Promise(() => {})
  s.engine.onSessionStatus('p1', 's4', 'done')
  await new Promise((res) => setImmediate(res))
  s.engine.stop()
  const fresh = s.restart()
  fresh.recover()
  const done = await fresh.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).status, fixStep(done).error, fixStep(done).progress, fixStep(done).outputs], [
    'failed', 'interrupted', 'the server stopped during this step', { index: 1, total: 2, ids: ['f2', 'f1'] }, { done: 1, total: 2, sessionId: 's4' }
  ])
})

test("in an earlier step's tab no agent runs on the first pass: the step fails at finding 1, its place kept", async () => {
  const s = setup([line([team(), fix({ where: 'step', stepFrom: 'team', agent: 'franky' })])])
  const r = await s.run()
  s.report(s.engine, r.id, 'team', 's1', SQL)
  s.statuses.set('s2', 'stopped')
  s.settleTeam()
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).error, fixStep(done).outputs, fixStep(done).progress, sent(s)], [
    'failed', 'the fixer session ended at finding 1 of 1', { done: 0, total: 1, sessionId: 's2' }, { index: 0, total: 1, ids: ['f1'] }, []
  ])
})

test('a first pass that fails before any session (worktree gone, session type gone): done 0, no session, its place kept', async () => {
  const s = setup([line([team(), fix()])])
  const r = await s.run()
  s.report(s.engine, r.id, 'team', 's1', SQL)
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees = [] })
  s.settleTeam()
  const gone = await s.engine.settled('p1', r.id)
  assert.deepEqual([gone.status, fixStep(gone).error, fixStep(gone).outputs, fixStep(gone).progress], [
    'failed', "this run's worktree is gone", { done: 0, total: 1, sessionId: null }, { index: 0, total: 1, ids: ['f1'] }
  ])
  const t = setup([line([team(), fix({ sessionTypeId: 'deleted' })])])
  const r2 = await t.run()
  t.report(t.engine, r2.id, 'team', 's1', SQL)
  t.settleTeam()
  const typeGone = await t.engine.settled('p1', r2.id)
  assert.deepEqual([typeGone.status, fixStep(typeGone).error, fixStep(typeGone).outputs, t.started.length], [
    'failed', "the session type deleted isn't in this project any more", { done: 0, total: 1, sessionId: null }, 3
  ])
})

test("a finding id the step works through that is missing from the run fails it at its place (the handler alone)", async () => {
  const progress = { index: 1, total: 2, ids: ['f1', 'f9'] }
  const ctx = {
    project: { id: 'p1' }, node: fix(), values: {}, env: { now: () => 1 },
    run: { id: 'r', workflowId: 'w1', workflowName: 'Ship', subject: null, findings: [{ id: 'f1', nodeId: 'team', pass: 1, sessionId: 's1', agent: 'luffy', severity: 'minor', title: 'T', at: 1 }], steps: [{ nodeId: 'fix', kind: 'action.workFindings', status: 'running', sessionId: 's4', progress, startedAt: 1 }] }
  }
  await assert.rejects(NODE_HANDLERS['action.workFindings'].run(ctx), (e) =>
    e.message === 'a finding this step works through is missing from the run' && JSON.stringify([e.outputs, e.progress]) === JSON.stringify([{ done: 1, total: 2, sessionId: 's4' }, progress]))
})

test("a Work through findings fixer can't report findings", async () => {
  const s = setup([line([team(), fix()])])
  const { r } = await atFix(s)
  assert.deepEqual(s.report(s.engine, r.id, 'fix', 's4', TYPO), { ok: false, message: "a Work through findings fixer can't report findings; only the agents of Start agent and Start agents steps can" })
  assert.equal(s.runs.get('p1', r.id).findings.length, 3)
})

test("in an earlier step's tab, a first prompt that fails to send fails the step at finding 1, its place kept", async () => {
  const s = setup([line([team(), fix({ where: 'step', stepFrom: 'team', agent: 'franky' })])])
  s.env.call = async (_p, method) => { if (method === 'session.sendPrompt') throw new Error('That session is not running'); return null }
  const r = await s.run()
  s.report(s.engine, r.id, 'team', 's1', SQL)
  s.settleTeam()
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fixStep(done).error, fixStep(done).outputs, fixStep(done).progress], [
    'failed', 'That session is not running', { done: 0, total: 1, sessionId: 's2' }, { index: 0, total: 1, ids: ['f1'] }
  ])
})
