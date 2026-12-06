// scripts/serverWorkflowExtras.test.mjs — Workflows W7c on the engine with a fake env (no agent CLIs): Run quick button
// into an open Global tab; any-ticket runs (no subject, trigger.ticket values, the scope check, concurrency by ticket id).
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
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfextras-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const line = (trigger, steps, over = {}) => {
  const nodes = [trigger, ...steps, node('end', 'logic.end')]
  const edges = nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id))
  return { id: 'w1', name: 'Review', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over }
}
const manualNone = () => node('t', 'trigger.manual', { allowNoWorktree: true })
const qbTab = (over = {}) => node('qb', 'action.quickButton', { buttonId: 'rc', where: 'globalTab', tabTitle: 'Claude', wait: true, ...over })
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
const g = (id, title, status = 'idle') => ({ id, title, llm: { provider: 'claude' }, status, queue: [], agentSessionId: `agent-${id}` })

/**
 * One project: worktree wt1 at /x on branch x; Global sessions `globals`; the Global button rc ("Request changes on
 * [session_title] ([branch])"). `statuses` as serverWorkflowAgents.test.mjs's (absent: working, an agent runs it).
 */
function setup(workflows, { globals = [] } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: globals, workflows,
    settings: {
      terminalButtons: [{ id: 'wt-only', label: 'Worktree', text: 'x' }],
      globalTerminalButtons: [{ id: 'rc', label: 'Request Changes', text: 'Request changes on [session_title] ([branch])' }]
    },
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const calls = []
  const statuses = new Map()
  const env = {
    now: () => clock,
    call: async (_p, method, params) => { calls.push({ method, params }); return null },
    startSession: () => { throw new Error('no new session in these tests') },
    sessionStatus: (_p, id) => {
      const v = statuses.has(id) ? statuses.get(id) : 'working'
      return v === 'gone' ? undefined : v === 'stopped' ? { status: 'idle', running: false } : { status: v, running: true }
    },
    shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false })
  }
  let ids = 0
  const timerApi = { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  const engine = new WorkflowEngine({ projects, runs, env, newId: () => `run${++ids}`, timers: timerApi, handlers: NODE_HANDLERS })
  const start = (req = {}) => engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user', ...req })
  return { engine, projects, runs, calls, statuses, start }
}

test('globalTab: the newest open Global tab with that title gets the button, as a prompt; the step waits busy then settled', async () => {
  const s = setup([line(manualNone(), [qbTab()])], {
    globals: [g('g1', 'Claude'), g('g2', ' Claude '), g('g3', 'claude'), g('g4', 'Claude', 'exited'), g('g5', 'Codex')]
  })
  const r = s.start({ subject: SUBJECT })
  const waiting = await s.engine.settled('p1', r.id)
  // g4 exited; g3's case differs; g2 is the newest match (titles trimmed)
  assert.deepEqual(s.calls, [{ method: 'session.sendPrompt', params: { sessionId: 'g2', text: 'Request changes on  Claude  (x)' } }])
  assert.deepEqual([waiting.status, waiting.wait.kind, waiting.wait.sessionId, waiting.wait.needsBusy], ['waiting', 'session', 'g2', true])
  assert.deepEqual(waiting.steps[1].inputs, { button: 'Request Changes', text: 'Request changes on  Claude  (x)', where: 'globalTab', tab: 'Claude' })
  s.engine.onSessionStatus('p1', 'g2', 'working')
  s.engine.onSessionStatus('p1', 'g2', 'done')
  const done = await s.engine.settled('p1', r.id)
  assert.deepEqual([done.status, done.steps[1].sessionId, done.steps[1].outputs], ['succeeded', 'g2', { sessionId: 'g2', status: 'done' }])
})

test('globalTab: the title is a template; a run with no worktree leaves the worktree builtins empty', async () => {
  const s = setup([line(manualNone(), [qbTab({ tabTitle: '{{ trigger.kind }} tab', wait: false })])], { globals: [g('g1', 'manual tab')] })
  const done = await s.engine.settled('p1', s.start().id)
  assert.equal(done.status, 'succeeded')
  assert.deepEqual(s.calls.map((c) => c.params), [{ sessionId: 'g1', text: 'Request changes on manual tab ()' }])
  assert.deepEqual(done.steps[1].outputs, { sessionId: 'g1', status: 'started' })
})

test('globalTab: none open, only exited ones, none run by an agent, a title empty in the run', async () => {
  const TAB_INPUT = [{ key: 'tab', label: 'Tab', type: 'string', required: false }]
  const fails = async (globals, { config = {}, statuses = {}, inputs = {} } = {}) => {
    const s = setup([line(manualNone(), [qbTab(config)], { inputs: TAB_INPUT })], { globals })
    for (const [id, v] of Object.entries(statuses)) s.statuses.set(id, v)
    const ended = await s.engine.settled('p1', s.start({ inputs }).id)
    return [ended.status, ended.steps[1].error, s.calls.length]
  }
  assert.deepEqual(await fails([]), ['failed', 'no open Global tab named Claude', 0])
  assert.deepEqual(await fails([g('g1', 'Claude', 'exited')]), ['failed', 'no open Global tab named Claude', 0])
  assert.deepEqual(await fails([g('g1', 'Claude'), g('g2', 'Claude')], { statuses: { g1: 'stopped', g2: 'stopped' } }), ['failed', 'the Global tab Claude has no agent running: restart it', 0])
  // An optional input left out is a hole empty in the run (the template's own error); one of spaces renders an empty title
  assert.deepEqual(await fails([g('g1', 'Claude')], { config: { tabTitle: '{{ inputs.tab }}' } }), ['failed', '{{ inputs.tab }} is empty in this run', 0])
  assert.deepEqual(await fails([g('g1', 'Claude')], { config: { tabTitle: '{{ inputs.tab }}' }, inputs: { tab: '   ' } }), ['failed', 'the tab title is empty in this run', 0])
})

test('globalTab: the newest tab an agent runs, past a newer one no agent runs', async () => {
  const s = setup([line(manualNone(), [qbTab({ wait: false })])], { globals: [g('g1', 'Claude'), g('g2', 'Claude')] })
  s.statuses.set('g2', 'stopped')
  const done = await s.engine.settled('p1', s.start().id)
  assert.deepEqual([done.status, s.calls[0].params.sessionId], ['succeeded', 'g1'])
})

test('globalTab: the button comes from the Global list, never the worktree one', async () => {
  const s = setup([line(manualNone(), [qbTab({ buttonId: 'wt-only' })])], { globals: [g('g1', 'Claude')] })
  const ended = await s.engine.settled('p1', s.start({ subject: SUBJECT }).id)
  assert.deepEqual([ended.status, ended.steps[1].error, s.calls.length], ['failed', "the quick button wt-only isn't in this project any more", 0])
})

// ---- Any-ticket runs ----

const anyTicket = (over = {}) => node('t', 'trigger.ticket', { scope: 'any', provider: 'linear', statuses: ['In Review'], ...over })
const ENTERED = (id = 'ENG-1') => ({ kind: 'ticket', test: false, scope: 'any', event: 'entered', ticket: { id, status: 'In Review', title: 'Fix login', url: 'https://t/ENG-1' } })

test('an any-ticket run: no subject, trigger.ticket and trigger.event in its values, keyed on the ticket for concurrency', async () => {
  const iff = line(anyTicket(), [node('n', 'logic.if', { condition: 'trigger.ticket.id == "ENG-1" && trigger.event == "entered"' })])
  iff.edges = [edge('t', 'next', 'n'), edge('n', 'true', 'end'), edge('n', 'false', 'end')]
  const s = setup([iff])
  const run = s.start({ by: 'ticket', trigger: ENTERED() })
  assert.deepEqual([run.subject, run.concurrencyKey], [null, 'ticket:ENG-1'])
  assert.deepEqual(run.trigger, { ...ENTERED(), by: 'ticket' })
  const done = await s.engine.settled('p1', run.id)
  assert.deepEqual([done.status, done.steps[1].port], ['succeeded', 'true'])
  // A second for the same ticket, while the first runs, is skipped; another ticket runs beside it
  const slow = setup([line(anyTicket(), [node('w', 'logic.wait', { minutes: 60 })])])
  slow.start({ by: 'ticket', trigger: ENTERED() })
  assert.throws(() => slow.start({ by: 'ticket', trigger: ENTERED() }), (e) => e.code === 'CONFLICT' && e.message === 'Review is already running for ENG-1')
  assert.equal(slow.start({ by: 'ticket', trigger: ENTERED('ENG-2') }).concurrencyKey, 'ticket:ENG-2')
})

test("the scope must match: a linked ticket event can't start an any-ticket workflow, nor the reverse", () => {
  const any = setup([line(anyTicket(), [])])
  assert.throws(() => any.start({ by: 'ticket', trigger: { kind: 'ticket', test: false, from: 'Todo', to: 'In Review', byWorkflow: false } }), /is for any ticket/)
  const linked = setup([line(node('t', 'trigger.ticket', { to: ['In Review'] }), [])])
  assert.throws(() => linked.start({ subject: SUBJECT, by: 'ticket', trigger: ENTERED() }), /is for linked tickets/)
})

test('an any-ticket workflow that queues: a second run for the ticket queues, another ticket runs, ending the first starts the queued one', async () => {
  const s = setup([line(anyTicket(), [node('w', 'logic.wait', { minutes: 60 })], { settings: { concurrency: 'queue' } })])
  const first = s.start({ by: 'ticket', trigger: ENTERED() })
  const second = s.start({ by: 'ticket', trigger: ENTERED() })
  const other = s.start({ by: 'ticket', trigger: ENTERED('ENG-2') })
  assert.deepEqual([first.status, second.status, other.status], ['running', 'queued', 'running'])
  assert.deepEqual([second.concurrencyKey, other.concurrencyKey], ['ticket:ENG-1', 'ticket:ENG-2'])
  assert.equal((await s.engine.settled('p1', first.id)).status, 'waiting')
  s.engine.cancel('p1', first.id)
  const next = await s.engine.settled('p1', second.id)
  assert.deepEqual([next.status, next.steps[1]?.nodeId], ['waiting', 'w'])
  assert.equal((await s.engine.settled('p1', other.id)).status, 'waiting')
})
