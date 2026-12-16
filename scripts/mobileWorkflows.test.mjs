// The phone's Workflows screens (W4b), their pure parts: the shared run words and Run form rules
// (src/shared/workflows/runs.ts, which the desktop re-exports), and apps/mobile/src/logic/workflows.ts
// (the list's cards and waiting cards, a workflow's runs and their paging, the Run sheet's worktree
// choices, fields, local checks and refusals, and the run view's step rows and step sheet).
import test from 'node:test'
import assert from 'node:assert/strict'
import * as sharedRuns from '../src/shared/workflows/runs.ts'
import * as sharedHandling from '../src/shared/workflows/handling.ts'
import * as desktopWorkflows from '../src/renderer/src/workflows.ts'
import * as desktopRuns from '../src/renderer/src/workflowRuns.ts'

test('shared run words and Run form rules: one copy, the desktop re-exports it', () => {
  assert.equal(desktopWorkflows.runInputsFrom, sharedRuns.runInputsFrom)
  assert.equal(desktopWorkflows.initialRunForm, sharedRuns.initialRunForm)
  assert.equal(desktopWorkflows.startedByText, sharedRuns.startedByText)
  assert.equal(desktopRuns.answeredByText, sharedRuns.answeredByText)
  assert.equal(desktopRuns.stepActions, sharedHandling.stepActions)
  assert.equal(desktopRuns.RUN_STATE_WORDS, sharedHandling.RUN_STATE_WORDS)
  assert.equal(sharedRuns.startedByText({ by: 'schedule' }), 'Started by its schedule')
  assert.equal(sharedRuns.answeredByText('phone'), 'Answered on phone')
  const defs = [{ key: 'n', label: 'N', type: 'number', required: true }]
  assert.deepEqual(sharedRuns.runInputsFrom({ n: ' 4 ' }, defs), { inputs: { n: 4 }, errors: {} })
})

// ── apps/mobile/src/logic/workflows.ts ───────────────────────────────────────────────────────
import {
  ANSWER_ON_DESKTOP,
  MAX_FIELD_TEXT,
  MAX_RUNS_LIMIT,
  NO_WORKTREE,
  RUNS_PAGE,
  RUN_BUSY,
  RUN_GONE,
  SET_ASIDE,
  STEPS_SHOWN,
  TOP_FIELD,
  WORKTREE_FIELD,
  WORKTREE_GONE,
  allowsNoWorktree,
  answerRefusal,
  cutText,
  firstProblem,
  hasMoreRuns,
  initialWorktree,
  isRunGone,
  keptWorktree,
  lastRunLine,
  mergeRuns,
  newerRun,
  nextRunsLimit,
  pauseControl,
  pauseRequest,
  requestWait,
  runBlock,
  runFields,
  runFollowKey,
  runHeader,
  runRefusal,
  runRequest,
  runRow,
  runWorktreeChoices,
  savedVersion,
  runsListKey,
  shownSteps,
  sortWorkflows,
  stateMark,
  stateWords,
  stepMenu,
  stepRequest,
  stepResult,
  stepRows,
  stepSheet,
  toneOf,
  triggerLine,
  waitingCards,
  workflowCard,
  workflowsRow,
  worktreeLabel
} from '../apps/mobile/src/logic/workflows.ts'
import { ClientError } from '../src/shared/client/connection.ts'
import { historyTime } from '../apps/mobile/src/logic/history.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 4, 12, 0)
const wfNode = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const wfEdge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const workflow = (over = {}) => ({
  id: 'wf1',
  name: 'Review a branch',
  enabled: true,
  version: 1,
  inputs: [],
  nodes: [wfNode('start', 'trigger.manual'), wfNode('done', 'logic.end')],
  edges: [wfEdge('start', 'next', 'done')],
  settings: { concurrency: 'parallel' },
  createdAt: 0,
  updatedAt: 0,
  ...over
})
const withTrigger = (kind, config = {}) => workflow({ nodes: [wfNode('start', kind, config), wfNode('done', 'logic.end')] })
const summary = (over = {}) => ({ id: 'r1', workflowId: 'wf1', status: 'succeeded', subject: { repositoryId: 'repo', worktreeId: 'wt-login' }, by: 'user', startedAt: NOW - 2 * HOUR, updatedAt: NOW - 2 * HOUR, endedAt: NOW - 2 * HOUR, ...over })
const projectOf = (repos) => ({ repositories: repos })
const repo = (id, name, worktrees) => ({ id, name, path: `/${name}`, worktrees })
const wt = (id, branch, over = {}) => ({ id, name: branch ?? id, path: `/${id}`, branch, isMain: false, dirty: false, ahead: 0, behind: 0, loaded: true, sessions: [], ...over })
const PROJECT = projectOf([repo('repo', 'acme-web', [wt('wt-main', 'main', { isMain: true }), wt('wt-login', 'fix/login-timeout'), wt('wt-detached', undefined), wt('wt-gone', 'old', { missing: true })])])

test('workflows: what starts one, in words; event triggers say where Run… would be', () => {
  assert.equal(triggerLine(workflow()), 'Run by hand')
  assert.equal(triggerLine(withTrigger('trigger.schedule', { cron: '0 9 * * 1-5', timeZone: 'UTC' })), 'Schedule · Weekdays at 09:00')
  assert.equal(triggerLine(withTrigger('trigger.pr', { events: ['merged'] })), 'PR event')
  assert.equal(triggerLine(withTrigger('trigger.task')), 'Task started')
  assert.equal(triggerLine(withTrigger('trigger.ticket', { to: ['Done'] })), 'Ticket status')
  assert.equal(triggerLine(workflow({ nodes: [wfNode('done', 'logic.end')] })), 'No trigger')
  assert.equal(runBlock(withTrigger('trigger.schedule', { cron: '0 9 * * 1-5', timeZone: 'UTC' })), 'Starts on a schedule (Weekdays at 09:00)')
  assert.equal(runBlock(withTrigger('trigger.task')), 'Starts on a task starting')
})

test('workflows: runnable is Run by hand, on and without error-level problems; otherwise one line says why', () => {
  assert.equal(runBlock(workflow()), null)
  assert.equal(runBlock(workflow({ enabled: false })), 'Off: turn it on on the desktop')
  const broken = workflow({ edges: [] })
  assert.equal(firstProblem(broken), "next isn't connected: connect it to the next step or to End")
  assert.equal(runBlock(broken), "Can't run: next isn't connected: connect it to the next step or to End")
  assert.equal(firstProblem(workflow()), null)
  // A problem comes first, then Off
  assert.match(runBlock({ ...broken, enabled: false }), /^Can't run: /)
})

test("workflows: the desktop's order, a card's lines and the project screen's row", () => {
  const list = [workflow({ id: 'b', name: 'beta' }), workflow({ id: 'a2', name: 'Alpha' }), workflow({ id: 'a1', name: 'alpha' })]
  assert.deepEqual(sortWorkflows(list).map((w) => w.id), ['a1', 'a2', 'b'])
  assert.deepEqual(sortWorkflows(undefined), [])
  assert.deepEqual(workflowCard(workflow(), undefined, NOW), { id: 'wf1', name: 'Review a branch', trigger: 'Run by hand', off: false, problem: null, last: 'Not run yet', lastTone: 'muted' })
  const ran = workflow({ lastRun: summary() })
  assert.equal(lastRunLine(ran, [], NOW), '✓ 2 h ago')
  assert.equal(lastRunLine(workflow({ lastRun: summary({ status: 'failed', endedAt: NOW - 26 * HOUR }) }), [], NOW), '✕ 1 d ago')
  // An active run's state comes first: running, then waiting, then queued
  assert.equal(lastRunLine(ran, [summary({ id: 'r2', status: 'waiting' }), summary({ id: 'r3', status: 'running' })], NOW), '● running')
  assert.equal(lastRunLine(ran, [summary({ id: 'r2', status: 'waiting' })], NOW), '● waiting')
  // The line's colour follows the state it names: amber while waiting, green for a run that succeeded
  assert.equal(workflowCard(ran, [summary({ id: 'r2', status: 'waiting' })], NOW).lastTone, 'active')
  assert.equal(workflowCard(ran, [], NOW).lastTone, 'ok')
  assert.equal(lastRunLine(ran, [summary({ id: 'r2', workflowId: 'other', status: 'running' })], NOW), '✓ 2 h ago')
  const off = workflowCard(workflow({ enabled: false, edges: [] }), [], NOW)
  assert.equal(off.off, true)
  assert.match(off.problem, /^Can't run: next isn't connected/)
  assert.equal(workflowsRow(undefined, undefined), null)
  assert.deepEqual(workflowsRow([workflow()], undefined), { text: 'Workflows · 1', waiting: null })
  assert.deepEqual(workflowsRow([], [{ runId: 'r' }, { runId: 's' }]), { text: 'Workflows', waiting: '2 waiting on you' })
})

test('workflows: the waiting cards, newest first, with their worktree and age', () => {
  const decision = (runId, since, worktreeId) => ({ runId, workflowId: 'wf1', workflowName: 'Review a branch', nodeId: 'ask', step: 3, question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Not yet' }], worktreeId, since })
  const cards = waitingCards([decision('r1', NOW - HOUR, 'wt-login'), decision('r2', NOW - 5 * 60_000, null), decision('r3', NOW - HOUR, 'wt-elsewhere')], PROJECT, NOW)
  assert.deepEqual(cards.map((c) => c.key), ['r2:3', 'r1:3', 'r3:3'])
  assert.deepEqual(cards.map((c) => c.line), ['No worktree · 5 min ago', 'fix/login-timeout · 1 h ago', 'A worktree no longer here · 1 h ago'])
  assert.deepEqual(cards[0].options.map((o) => o.key), ['ship', 'hold'])
  assert.deepEqual(waitingCards(undefined, PROJECT, NOW), [])
  assert.equal(worktreeLabel(PROJECT, 'wt-detached'), 'wt-detached', 'a worktree with no branch: its name')
  assert.equal(worktreeLabel(null, 'wt-login'), WORKTREE_GONE)
  assert.equal(worktreeLabel(PROJECT, null), NO_WORKTREE)
  assert.equal(ANSWER_ON_DESKTOP, 'Answer this on the desktop')
})

test("workflows: a workflow's runs are the active ones and the listed pages, each once, newest first; Show more while a page is full", () => {
  const listed = [summary({ id: 'r3', status: 'running', startedAt: NOW - HOUR, updatedAt: NOW - HOUR }), summary({ id: 'r1' })]
  const active = [summary({ id: 'r3', status: 'waiting', startedAt: NOW - HOUR, updatedAt: NOW - 30 * 60_000 }), summary({ id: 'r4', status: 'queued', startedAt: NOW - 60_000, updatedAt: NOW - 60_000 }), summary({ id: 'x', workflowId: 'other', startedAt: NOW })]
  const runs = mergeRuns('wf1', active, listed)
  assert.deepEqual(runs.map((r) => [r.id, r.status]), [['r4', 'queued'], ['r3', 'waiting'], ['r1', 'succeeded']])
  assert.equal(hasMoreRuns(20, 20), true)
  assert.equal(hasMoreRuns(19, 20), false)
  assert.equal(hasMoreRuns(MAX_RUNS_LIMIT, MAX_RUNS_LIMIT), false)
  assert.equal(nextRunsLimit(RUNS_PAGE), 40)
  assert.equal(nextRunsLimit(190), MAX_RUNS_LIMIT)
  const row = runRow(active[0], PROJECT, [{ runId: 'r3' }], NOW)
  assert.deepEqual(row, { id: 'r3', where: 'fix/login-timeout', mark: '●', tone: 'active', status: 'Waiting', age: '1 h ago', waiting: true })
  assert.equal(runRow(summary({ subject: null }), PROJECT, [], NOW).where, 'No worktree')
  assert.deepEqual([toneOf('succeeded'), toneOf('failed'), toneOf('cancelled'), toneOf('interrupted')], ['ok', 'bad', 'muted', 'muted'])
  // The keys the screens refetch on
  assert.equal(runFollowKey('r3', active), `waiting:${NOW - 30 * 60_000}`)
  assert.equal(runFollowKey('r1', active), 'ended')
  assert.notEqual(runsListKey('wf1', summary(), active), runsListKey('wf1', summary(), active.slice(1)))
  assert.equal(runsListKey('wf1', summary(), active), runsListKey('wf1', summary(), [...active].reverse()))
})

test('run sheet: worktrees with a branch, main first, the repository named when there are several; No worktree only where allowed', () => {
  assert.deepEqual(runWorktreeChoices(PROJECT), [{ id: 'wt-main', label: 'main' }, { id: 'wt-login', label: 'fix/login-timeout' }])
  const two = projectOf([repo('a', 'api', [wt('a1', 'main', { isMain: true })]), repo('b', 'web', [wt('b2', 'zeta'), wt('b1', 'alpha')])])
  assert.deepEqual(runWorktreeChoices(two).map((c) => c.label), ['api · main', 'web · alpha', 'web · zeta'])
  const choices = runWorktreeChoices(PROJECT)
  assert.equal(allowsNoWorktree(workflow()), false)
  assert.equal(allowsNoWorktree(withTrigger('trigger.manual', { allowNoWorktree: true })), true)
  assert.equal(initialWorktree(choices, false, 'wt-login'), 'wt-login')
  assert.equal(initialWorktree(choices, true, 'wt-gone'), '')
  assert.equal(initialWorktree(choices, false, undefined), null)
})

test('run sheet: the pick goes back to the first pick\'s rule when its worktree is no longer a choice', () => {
  const choices = runWorktreeChoices(PROJECT)
  assert.equal(keptWorktree('wt-login', choices, false, undefined), 'wt-login')
  assert.equal(keptWorktree('', choices, true, undefined), '')
  assert.equal(keptWorktree('wt-gone', choices, true, undefined), '')
  assert.equal(keptWorktree('wt-gone', choices, false, 'wt-main'), 'wt-main')
  assert.equal(keptWorktree('wt-gone', choices, false, undefined), null)
  assert.equal(keptWorktree('', choices, false, undefined), null)
  assert.equal(keptWorktree(null, choices, false, 'wt-login'), 'wt-login')
})

test('run sheet: one field per input by type, checked locally before anything is sent', () => {
  const defs = [
    { key: 'note', label: 'Note', type: 'string', required: false },
    { key: 'count', label: 'Count', type: 'number', required: true },
    { key: 'ask', label: 'Ask first', type: 'boolean', required: true },
    { key: 'size', label: 'Size', type: 'enum', options: ['S', 'M'], required: false }
  ]
  assert.deepEqual(runFields(defs), [
    { key: 'note', title: 'Note', kind: 'text', options: [] },
    { key: 'count', title: 'Count (required)', kind: 'number', options: [] },
    { key: 'ask', title: 'Ask first', kind: 'switch', options: [] },
    { key: 'size', title: 'Size', kind: 'choice', options: ['S', 'M'] }
  ])
  assert.deepEqual(runRequest({ note: '', count: '', ask: false, size: '' }, defs, null, false), { ok: false, errors: { count: 'Count is required', [WORKTREE_FIELD]: 'Choose a worktree' } })
  assert.deepEqual(runRequest({ note: 'hi', count: '3', ask: true, size: 'M' }, defs, 'wt-login', false), { ok: true, worktreeId: 'wt-login', inputs: { note: 'hi', count: 3, ask: true, size: 'M' } })
  assert.deepEqual(runRequest({ count: '1' }, defs, '', true), { ok: true, worktreeId: null, inputs: { count: 1, ask: false } })
  assert.equal(runRequest({ count: '1' }, defs, '', false).errors[WORKTREE_FIELD], 'Choose a worktree')
})

test("run sheet: the server's refusal goes under the input it names, the worktree, or the top", () => {
  const defs = [{ key: 'count', label: 'Count', type: 'number', required: true }]
  assert.deepEqual(runRefusal(new ClientError('BAD_REQUEST', 'input count is required'), defs), { field: 'count', text: 'input count is required' })
  assert.deepEqual(runRefusal(new ClientError('BAD_REQUEST', 'input "count" is too long (at most 10000 characters)'), defs).field, 'count')
  assert.deepEqual(runRefusal(new ClientError('BAD_REQUEST', 'no input named extra'), defs).field, TOP_FIELD)
  assert.deepEqual(runRefusal(new ClientError('BAD_REQUEST', 'input other is required'), defs).field, TOP_FIELD)
  assert.equal(runRefusal(new ClientError('BAD_REQUEST', 'choose a worktree'), defs).field, WORKTREE_FIELD)
  assert.equal(runRefusal(new ClientError('BAD_REQUEST', 'the worktree has no branch checked out'), defs).field, WORKTREE_FIELD)
  assert.equal(runRefusal(new ClientError('NOT_FOUND', 'No worktree with id "x"'), defs).field, WORKTREE_FIELD)
  assert.deepEqual(runRefusal(new ClientError('CONFLICT', 'Review a branch is already running on this worktree'), defs), { field: TOP_FIELD, text: RUN_BUSY })
  assert.deepEqual(runRefusal(new Error('Not connected'), defs), { field: TOP_FIELD, text: 'Not connected' })
})

const stepOf = (nodeId, kind, over = {}) => ({ nodeId, kind, status: 'succeeded', startedAt: NOW - 10 * 60_000, endedAt: NOW - 9 * 60_000 + 4_000, ...over })
const runOf = (steps, over = {}) => ({
  id: 'r1',
  projectId: 'p',
  workflowId: 'wf1',
  workflowName: 'Review a branch',
  workflowVersion: 1,
  snapshot: { inputs: [], nodes: [wfNode('ask', 'decide.request', { question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it ' }, { key: 'hold', label: 'Not yet' }] }), wfNode('pause', 'logic.wait', { minutes: 30 })], edges: [] },
  subject: { repositoryId: 'repo', worktreeId: 'wt-login' },
  concurrencyKey: 'wt-login',
  inputs: {},
  trigger: { kind: 'manual', by: 'user', test: false },
  status: 'succeeded',
  steps,
  startedAt: NOW - 10 * 60_000,
  updatedAt: NOW,
  ...over
})

test("run view: each step's mark, label and short result", () => {
  const pause = stepOf('pause', 'logic.wait', { startedAt: Date.UTC(2026, 11, 4, 9, 0) })
  const run = runOf([
    stepOf('start', 'trigger.manual', { port: 'next' }),
    stepOf('tests', 'action.shell', { outputs: { exitCode: 0, stdout: 'ok', stderr: '' } }),
    stepOf('broken', 'action.shell', { status: 'failed', outputs: { exitCode: 2 }, error: 'the command exited with 2' }),
    stepOf('check', 'logic.if', { port: 'true' }),
    stepOf('tag', 'action.setTag', { inputs: { tag: 'In Review' } }),
    stepOf('clear', 'action.setTag', { inputs: { tag: null } }),
    stepOf('status', 'action.setTicketStatus', { outputs: { status: 'Done', previous: 'In Review', changed: true } }),
    stepOf('comment', 'action.commentOnPr', { outputs: { url: 'u' } }),
    stepOf('agent', 'action.startAgent', { sessionId: 's1' }),
    pause,
    stepOf('ask', 'decide.request', { status: 'cancelled', endedAt: undefined }),
    stepOf('ask', 'decide.request', { port: 'ship' }),
    stepOf('ask', 'decide.request', { port: 'gone' })
  ])
  const rows = stepRows(run)
  assert.deepEqual(rows.map((r) => [r.mark, r.label, r.result]), [
    ['✓', 'Run by hand', ''],
    ['✓', 'Run command', 'exit 0'],
    ['✕', 'Run command', 'exit 2'],
    ['✓', 'If', '→ true'],
    ['✓', 'Set tag', 'In Review'],
    ['✓', 'Set tag', 'no tag'],
    ['✓', 'Set ticket status', 'Done'],
    ['✓', 'Comment on PR', 'commented'],
    ['✓', 'Start agent', 'session'],
    ['✓', 'Wait', `until ${new Date(Date.UTC(2026, 11, 4, 9, 30)).getHours().toString().padStart(2, '0')}:30`],
    // W8: a node visited more than once is labelled with its pass
    ['–', 'Request decision · pass 1', ''],
    // A Request decision names the option's label, or its key when the snapshot has no such option
    ['✓', 'Request decision · pass 2', '→ Ship it'],
    ['✓', 'Request decision · pass 3', '→ gone']
  ])
  // A Wait step that waits now reads the run's own wait
  const waiting = runOf([stepOf('pause', 'logic.wait', { status: 'waiting', endedAt: undefined })], { status: 'waiting', wait: { kind: 'time', at: Date.UTC(2026, 11, 4, 9, 45) } })
  assert.match(stepResult(waiting, 0), /^until \d\d:45$/)
  assert.equal(rows[0].tone, 'ok')
  assert.equal(rows[2].tone, 'bad')
})

test('run view (W8): a step the run visits more than once is labelled with its pass, in the rows and its sheet', () => {
  const run = runOf([
    stepOf('start', 'trigger.manual', { port: 'next' }),
    stepOf('review', 'action.startAgent', { sessionId: 's1' }),
    stepOf('fix', 'action.workFindings'),
    stepOf('review', 'action.startAgent', { sessionId: 's2' }),
    stepOf('fix', 'action.workFindings', { status: 'failed', error: 'no' }),
    stepOf('review', 'action.startAgent', { sessionId: 's3' }),
    stepOf('done', 'logic.end')
  ])
  assert.deepEqual(stepRows(run).map((r) => r.label), [
    'Run by hand', 'Start agent · pass 1', 'Work through findings · pass 1', 'Start agent · pass 2', 'Work through findings · pass 2', 'Start agent · pass 3', 'End'
  ])
  assert.deepEqual([stepSheet(run, 1).label, stepSheet(run, 4).label, stepSheet(run, 6).label], ['Start agent · pass 1', 'Work through findings · pass 2', 'End'])
})

test('run view: a long run shows its last 50 steps first; the header, the waiting decision and Cancel', () => {
  const many = runOf(Array.from({ length: 60 }, (_, i) => stepOf(`n${i}`, 'logic.if', { port: 'true' })))
  const shown = shownSteps(stepRows(many), false)
  assert.equal(shown.rows.length, STEPS_SHOWN)
  assert.equal(shown.rows[0].index, 10)
  assert.equal(shown.earlier, 10)
  assert.equal(shownSteps(stepRows(many), true).rows.length, 60)
  const ask = stepOf('ask', 'decide.request', { status: 'waiting', endedAt: undefined })
  const run = runOf([stepOf('start', 'trigger.manual', { port: 'next' }), ask], { status: 'waiting', wait: { kind: 'decision', question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }] } })
  assert.deepEqual(requestWait(run), { nodeId: 'ask', step: 1, question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }] })
  assert.equal(requestWait({ ...run, status: 'running' }), null)
  assert.deepEqual(runHeader(run, PROJECT, NOW), { title: 'Review a branch', where: 'fix/login-timeout', mark: '●', tone: 'active', status: 'Waiting', line: 'Started by you · 10 min ago', cancellable: true, parent: null, paused: null })
  assert.equal(runHeader({ ...run, status: 'failed' }, PROJECT, NOW).cancellable, false)
  assert.equal(runHeader({ ...run, trigger: { kind: 'schedule', by: 'schedule', test: false, slot: 0 } }, PROJECT, NOW).line, 'Started by its schedule · 10 min ago')
  // Before the project's snapshot is there, its place is not told (not "A worktree no longer here")
  assert.equal(runHeader(run, null, NOW).where, '')
})

test('run view: a run the server no longer has is gone; other refusals are not', () => {
  assert.equal(RUN_GONE, 'This run is gone.')
  assert.equal(isRunGone(new ClientError('NOT_FOUND', 'No workflow run with id "r1"')), true)
  assert.equal(isRunGone(new ClientError('BAD_REQUEST', 'runId is required')), false)
  assert.equal(isRunGone(new Error('Not connected')), false)
  assert.equal(isRunGone(null), false)
})

test("step sheet: the step's status, times, error, inputs and outputs (long ones cut), who answered and its session", () => {
  const run = runOf([
    stepOf('tests', 'action.shell', { status: 'failed', inputs: { command: 'npm test' }, outputs: { exitCode: 1, stdout: 'x'.repeat(MAX_FIELD_TEXT + 5), stderr: '' }, error: 'the command exited with 1' }),
    stepOf('ask', 'decide.request', { port: 'ship', inputs: { question: 'Ship it?' }, outputs: { answer: 'ship', answeredBy: 'phone' } }),
    stepOf('ask', 'decide.request', { port: 'ship', outputs: { answer: 'ship', answeredBy: 'mcp' }, answeredBy: { kind: 'mcp', sessionTitle: 'Reviewer' } }),
    stepOf('agent', 'action.startAgent', { status: 'running', endedAt: undefined, sessionId: 's1', outputs: undefined })
  ])
  const shell = stepSheet(run, 0)
  assert.equal(shell.label, 'Run command')
  assert.equal(shell.nodeId, 'tests')
  assert.equal(shell.status, 'Failed')
  assert.equal(shell.error, 'the command exited with 1')
  assert.match(shell.times, /^\d\d:\d\d – \d\d:\d\d · 1 min 4 s$/)
  assert.deepEqual(shell.inputs, [{ name: 'command', text: 'npm test', long: false }])
  const stdout = shell.outputs.find((f) => f.name === 'stdout')
  assert.equal(stdout.long, true)
  assert.ok(stdout.text.endsWith('\n(cut)'))
  assert.equal(stdout.text.length, MAX_FIELD_TEXT + '\n(cut)'.length)
  // An empty stream reads "empty" on its line, not an empty block
  assert.deepEqual(shell.outputs.find((f) => f.name === 'stderr'), { name: 'stderr', text: 'empty', long: false })
  assert.equal(shell.answeredBy, null)
  const asked = stepSheet(run, 1)
  assert.deepEqual([asked.answeredBy, asked.answer], ['Answered on phone', 'Ship it'])
  assert.equal(stepSheet(run, 2).answeredBy, 'Answered by Reviewer (agent)')
  const agent = stepSheet(run, 3)
  assert.equal(agent.sessionId, 's1')
  assert.match(agent.times, /^Since \d\d:\d\d$/)
  assert.equal(agent.error, null)
  assert.equal(stepSheet(run, 9), null)
  assert.equal(cutText('short'), 'short')
})

test('step sheet (W5): when the step read its ticket or PR; null when it read nothing', () => {
  const A = Date.UTC(2026, 11, 4, 9, 12)
  const B = A + 60_000
  const run = runOf([
    stepOf('if1', 'logic.if', { reads: { pr: A } }),
    stepOf('if2', 'logic.if', { reads: { ticket: A, pr: B } }),
    stepOf('if3', 'logic.if')
  ])
  assert.equal(stepSheet(run, 0).reads, `Read PR at ${historyTime(A)}`)
  assert.equal(stepSheet(run, 1).reads, `Read ticket at ${historyTime(A)} · Read PR at ${historyTime(B)}`)
  assert.equal(stepSheet(run, 2).reads, null)
})

test('waiting card: an answer someone gave first, or to a run that ended, reads as such; other refusals as the server said', () => {
  assert.equal(answerRefusal(new ClientError('CONFLICT', 'already answered')), 'Someone already answered this')
  assert.equal(answerRefusal(new ClientError('CONFLICT', 'the run already cancelled')), 'This run has already ended')
  assert.equal(answerRefusal(new ClientError('CONFLICT', 'the run already succeeded')), 'This run has already ended')
  assert.equal(answerRefusal(new ClientError('NOT_FOUND', 'the run already succeeded')), 'the run already succeeded')
  assert.equal(answerRefusal(new Error('Not connected')), 'Not connected')
})

test('workflows: a status from a newer server reads as itself, with a grey dash', () => {
  // Not 'paused': since run handling that is a state the phone knows (a summary's paused flag)
  const paused = summary({ status: 'snoozed' })
  assert.deepEqual(runRow(paused, PROJECT, [], NOW), { id: 'r1', where: 'fix/login-timeout', mark: '–', tone: 'muted', status: 'snoozed', age: '2 h ago', waiting: false })
  assert.equal(lastRunLine(workflow({ lastRun: paused }), [], NOW), '– 2 h ago')
  assert.equal(lastRunLine(workflow({ lastRun: summary({ status: 'constructor' }) }), [], NOW), '– 2 h ago')
  const run = runOf([stepOf('tests', 'action.shell', { status: 'skipped', outputs: { exitCode: 0 } })], { status: 'snoozed' })
  const header = runHeader(run, PROJECT, NOW)
  assert.deepEqual([header.mark, header.tone, header.status, header.cancellable], ['–', 'muted', 'snoozed', false])
  assert.deepEqual(stepRows(run).map((r) => [r.mark, r.tone]), [['–', 'muted']])
  const sheet = stepSheet(run, 0)
  assert.deepEqual([sheet.mark, sheet.tone, sheet.status], ['–', 'muted', 'skipped'])
})

test('workflows: a worktree marked missing reads as gone', () => {
  assert.equal(worktreeLabel(PROJECT, 'wt-gone'), WORKTREE_GONE)
  assert.equal(runRow(summary({ subject: { repositoryId: 'repo', worktreeId: 'wt-gone' } }), PROJECT, [], NOW).where, WORKTREE_GONE)
})

test("step sheet: a Request decision's answer is said once, by its Answered line; an agent without a record is \"an agent\"", () => {
  const run = runOf([
    stepOf('ask', 'decide.request', { port: 'ship', outputs: { answer: 'ship', answeredBy: 'phone' } }),
    stepOf('ask', 'decide.request', { port: 'timeout', outputs: { answer: 'timeout', answeredBy: '' } }),
    stepOf('ask', 'decide.request', { port: 'ship', outputs: { answer: 'ship', answeredBy: 'mcp' } }),
    stepOf('check', 'decide.ask', { port: 'yes', outputs: { answer: 'yes', reason: 'fine' } })
  ])
  const asked = stepSheet(run, 0)
  assert.deepEqual(asked.outputs, [])
  assert.deepEqual([asked.answeredBy, asked.answer], ['Answered on phone', 'Ship it'])
  const timedOut = stepSheet(run, 1)
  assert.deepEqual(timedOut.outputs, [])
  assert.deepEqual([timedOut.answeredBy, timedOut.answer], ['Timed out', null])
  assert.equal(stepSheet(run, 2).answeredBy, 'Answered by an agent')
  // Other kinds keep their outputs
  assert.deepEqual(stepSheet(run, 3).outputs.map((f) => f.name), ['answer', 'reason'])
})

test('cutText: counts code points and never splits a surrogate pair', () => {
  const exact = '😀'.repeat(MAX_FIELD_TEXT)
  assert.equal(cutText(exact), exact)
  const cut = cutText('😀'.repeat(MAX_FIELD_TEXT + 1))
  assert.ok(cut.endsWith('\n(cut)'))
  const body = cut.slice(0, -'\n(cut)'.length)
  assert.equal(Array.from(body).length, MAX_FIELD_TEXT)
  assert.equal(body, exact)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), 'no lone surrogate')
})

test("run view: Decide names its port, Request its option's label; Send prompt names its session", () => {
  const run = runOf([
    stepOf('ask', 'decide.request', { port: 'hold' }),
    stepOf('check', 'decide.ask', { port: 'no' }),
    stepOf('prompt', 'action.sendPrompt', { sessionId: 's2' }),
    stepOf('prompt', 'action.sendPrompt', { status: 'failed' })
  ])
  assert.deepEqual(stepRows(run).map((r) => r.result), ['→ Not yet', '→ no', 'session', ''])
})

test("run view (W6a): Run quick button names its button, Custom tags the branch's tags, Speak whether anyone heard", () => {
  const run = runOf([
    stepOf('plan1', 'action.quickButton', { inputs: { button: 'Linear Plan', text: 'Plan it', where: 'new' }, sessionId: 's1' }),
    stepOf('plan2', 'action.quickButton', { status: 'failed', inputs: { button: 'Linear Plan', text: 'Plan it', where: 'step' } }),
    stepOf('plan3', 'action.quickButton', { status: 'failed', error: "the quick button qb1 isn't in this project any more" }),
    stepOf('tags1', 'action.customTags', { inputs: { add: ['Needs review'], remove: [] }, outputs: { tags: ['Backend', 'Needs review'] } }),
    stepOf('tags2', 'action.customTags', { inputs: { add: [], remove: ['Backend'] }, outputs: { tags: [] } }),
    stepOf('tags3', 'action.customTags', { status: 'failed', error: 'this run has no worktree (or its worktree is gone)' }),
    stepOf('say1', 'action.speak', { inputs: { text: 'Done' }, outputs: { played: true, windows: 2 } }),
    stepOf('say2', 'action.speak', { inputs: { text: 'Done' }, outputs: { played: false, windows: 0 } }),
    stepOf('say3', 'action.speak', { status: 'failed', error: "Voice isn't set up on this server" }),
    stepOf('again', 'action.quickButton', { inputs: { button: 'Request Changes', text: 'Fix it', where: 'step' }, sessionId: 's1' }),
    stepOf('tags4', 'action.customTags', { outputs: {} }),
    stepOf('tags5', 'action.customTags', { outputs: { tags: [3, 'Backend', null] } }),
    stepOf('tags6', 'action.customTags', { outputs: { tags: [3] } })
  ])
  assert.deepEqual(stepRows(run).map((r) => [r.label, r.result]), [
    ['Run quick button', 'Linear Plan · session'],
    ['Run quick button', 'Linear Plan'],
    ['Run quick button', ''],
    ['Custom tags', 'Backend, Needs review'],
    ['Custom tags', 'no tags'],
    ['Custom tags', ''],
    ['Speak', 'spoken'],
    ['Speak', 'nobody listening'],
    ['Speak', ''],
    // In an earlier step's tab: that step's session
    ['Run quick button', 'Request Changes · session'],
    // No tags output, or one from something else: only its names count
    ['Custom tags', ''],
    ['Custom tags', 'Backend'],
    ['Custom tags', 'no tags']
  ])
})

// ── Decisions on the home tab, notifications and routes ──────────────────────────────────────
import * as mobileRoutes from '../apps/mobile/src/logic/routes.ts'
import { attentionKey, notificationContent, notificationRoute } from '../apps/mobile/src/logic/attention.ts'
import { pushRouteData, routeTap } from '../apps/mobile/src/logic/push.ts'
import { sidebarSelection } from '../apps/mobile/src/logic/layout.ts'

const wfEntry = (over = {}) => ({ projectId: 'p', worktreeId: 'w', sessionId: '', title: 'Review a branch', status: 'attention', since: 9, projectName: 'App', workflowDecision: { runId: 'run1', workflowId: 'wf1', workflowName: 'Review a branch', nodeId: 'ask', step: 3, question: 'Drop the users table?' }, ...over })

test("routes: the Workflows list, a workflow (with the worktree its Run sheet starts on) and a run live under the project", () => {
  const p = { serverId: 'a', projectId: 'p' }
  assert.deepEqual(mobileRoutes.workflowsRoute('a', 'p'), { pathname: '/project/[serverId]/[projectId]/workflows', params: p })
  assert.deepEqual(mobileRoutes.workflowRoute('a', 'p', 'wf'), { pathname: '/project/[serverId]/[projectId]/workflow/[workflowId]', params: { ...p, workflowId: 'wf' } })
  assert.deepEqual(mobileRoutes.workflowRoute('a', 'p', 'wf', 'w1').params, { ...p, workflowId: 'wf', worktreeId: 'w1' })
  assert.deepEqual(mobileRoutes.workflowRunRoute('a', 'p', 'r'), { pathname: '/project/[serverId]/[projectId]/workflow-run/[runId]', params: { ...p, runId: 'r' } })
  assert.equal(mobileRoutes.showsRoute(['project', '[serverId]', '[projectId]', 'workflows'], p, mobileRoutes.workflowsRoute('a', 'p')), true)
  const base = ['project', '[serverId]', '[projectId]']
  const screen = { worktreeId: null, sessionId: null, screen: 'workflows' }
  assert.deepEqual(sidebarSelection([...base, 'workflows'], {}, null), screen)
  assert.deepEqual(sidebarSelection([...base, 'workflow', '[workflowId]'], { workflowId: 'wf' }, null), screen)
  assert.deepEqual(sidebarSelection([...base, 'workflow-run', '[runId]'], { runId: 'r' }, null), screen)
})

test("a workflow decision's key is its run and step; a later visit of the node is a new item", () => {
  assert.equal(attentionKey('a', wfEntry()), 'a/p/wf:run1:3/9')
  assert.notEqual(attentionKey('a', wfEntry()), attentionKey('a', wfEntry({ workflowDecision: { ...wfEntry().workflowDecision, step: 5 } })))
})

test("a workflow decision's notification says one is waiting, never its question, and opens its run", () => {
  const item = { ...wfEntry(), serverId: 'a', serverName: 'A', key: 'k' }
  const content = notificationContent(item)
  assert.equal(content.title, 'App: Review a branch')
  assert.equal(content.body, 'A decision is waiting in App')
  assert.doesNotMatch(JSON.stringify(content), /users table/)
  assert.deepEqual(content.data, { serverId: 'a', projectId: 'p', worktreeId: 'w', runId: 'run1' })
  assert.deepEqual(notificationRoute(content.data), mobileRoutes.workflowRunRoute('a', 'p', 'run1'))
  // A home row's item opens the same run
  assert.deepEqual(notificationRoute(item), mobileRoutes.workflowRunRoute('a', 'p', 'run1'))
  // Without a worktree, the run still opens
  assert.deepEqual(notificationContent({ ...item, worktreeId: null }).data, { serverId: 'a', projectId: 'p', runId: 'run1' })
})

test("a server's push with runId opens the run view", () => {
  const routeData = (d) => pushRouteData(d, (id) => (id === 'srv-1' ? 'entry-1' : undefined))
  const push = { kind: 'decision', serverId: 'srv-1', projectId: 'p', worktreeId: 'w', runId: 'run1' }
  assert.deepEqual(routeData(push), { kind: 'decision', serverId: 'entry-1', projectId: 'p', worktreeId: 'w', runId: 'run1' })
  assert.deepEqual(routeTap(push, true, routeData, notificationRoute), mobileRoutes.workflowRunRoute('entry-1', 'p', 'run1'))
  // A relay that drops runId (older than W4b) still opens the worktree
  const { runId: _dropped, ...older } = push
  assert.deepEqual(routeTap(older, true, routeData, notificationRoute), mobileRoutes.worktreeRoute('entry-1', 'p', 'w'))
})

// ── The screens ──────────────────────────────────────────────────────────────────────────────
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The screen file expo-router serves a route from: `<pathname>.tsx` or `<pathname>/index.tsx` under apps/mobile/app */
function screenFile(route) {
  const base = fileURLToPath(new URL(`../apps/mobile/app${route.pathname}`, import.meta.url))
  return [`${base}.tsx`, `${base}/index.tsx`].find((f) => existsSync(f))
}

test('screens: the Workflows list is at its route', () => {
  assert.ok(screenFile(mobileRoutes.workflowsRoute('a', 'p')), 'app/project/[serverId]/[projectId]/workflows/index.tsx')
})

test('screens: a workflow is at its route', () => {
  assert.ok(screenFile(mobileRoutes.workflowRoute('a', 'p', 'w')), 'app/project/[serverId]/[projectId]/workflow/[workflowId].tsx')
})

test('screens: a run is at its route', () => {
  assert.ok(screenFile(mobileRoutes.workflowRunRoute('a', 'p', 'r')), 'app/project/[serverId]/[projectId]/workflow-run/[runId].tsx')
})

test('W7b: a Start agent(s) step shows its finding counts; Work through findings "fixed 5 of 7"; the sheet lists the findings by severity', () => {
  const run = {
    ...runOf([
      stepOf('team', 'action.startAgents', { outputs: { agents: { luffy: { sessionId: 's1', status: 'done' }, franky: { sessionId: 's2', status: 'done' } } } }),
      stepOf('one', 'action.startAgent', { sessionId: 's3', outputs: { sessionId: 's3', status: 'done' } }),
      stepOf('fix', 'action.workFindings', { outputs: { done: 5, total: 7, sessionId: 's4' }, progress: { index: 7, total: 7 }, status: 'failed' })
    ]),
    findings: [
      { id: 'f1', nodeId: 'team', pass: 0, sessionId: 's1', agent: 'luffy', severity: 'critical', title: 'SQL injection', file: 'a.ts', line: 3, detail: 'Bind it', at: 1 },
      { id: 'f2', nodeId: 'team', pass: 0, sessionId: 's2', agent: 'franky', severity: 'important', title: 'Port clash', at: 2 },
      { id: 'f3', nodeId: 'one', pass: 1, sessionId: 's3', agent: 'one', severity: 'minor', title: 'Typo', at: 3 }
    ]
  }
  assert.equal(stepResult(run, 0), '2 agents · all done · 1 critical, 1 important')
  assert.equal(stepResult(run, 1), 'session · 1 minor')
  assert.equal(stepResult(run, 2), 'fixed 5 of 7')
  const sheet = stepSheet(run, 0)
  assert.equal(sheet.findingsText, '1 critical, 1 important')
  assert.deepEqual(sheet.findings.map((g) => [g.label, g.items.map((i) => [i.title, i.agent, i.where])]), [['Critical', [['SQL injection', 'luffy', 'a.ts:3']]], ['Important', [['Port clash', 'franky', '']]]])
  assert.deepEqual([stepSheet(run, 2).findings, stepSheet(run, 2).findingsText], [[], null])
})

test('Close sessions: the phone reads "closed N"', () => {
  const run = runOf([stepOf('c', 'action.closeSessions', { outputs: { closed: 3 } }), stepOf('d', 'action.closeSessions', { outputs: { closed: 1 } })])
  assert.equal(stepResult(run, 0), 'closed 3')
  assert.equal(stepResult(run, 1), 'closed 1')
})

test('W7c: the phone labels an any-ticket trigger and shows its search failure on the card while it is on; a quick button into an open Global tab names the tab', () => {
  const any = (config, over = {}) => ({ ...withTrigger('trigger.ticket', { scope: 'any', provider: 'linear', ...config }), ...over })
  const failing = { lastTriggerProblem: { at: 0, text: 'Ticket search failed: Linear: Rate limit exceeded' } }
  assert.equal(triggerLine(any({ statuses: ['In Review'] })), 'Any ticket in In Review')
  assert.equal(triggerLine(any({ statuses: ['In Review', 'Ready'], assignedToMe: true })), 'Any ticket in In Review, Ready · mine')
  assert.equal(triggerLine(any({ statuses: [] })), 'Any ticket: no status yet')
  // A linked ticket trigger reads as before
  assert.equal(triggerLine(withTrigger('trigger.ticket', { scope: 'linked', to: ['Done'] })), 'Ticket status')
  assert.equal(runBlock(any({ statuses: ['In Review', 'Ready'] })), 'Starts when a ticket enters In Review, Ready')
  assert.equal(runBlock(any({ statuses: ['In Review'], assignedToMe: true })), 'Starts when a ticket enters In Review (mine)')
  assert.equal(workflowCard(any({ statuses: ['In Review'] }, failing), [], NOW).trigger, 'Any ticket in In Review · Ticket search failed: Linear: Rate limit exceeded')
  // Only while it is on, and only a search failure
  assert.equal(workflowCard(any({ statuses: ['In Review'] }, { ...failing, enabled: false }), [], NOW).trigger, 'Any ticket in In Review')
  assert.equal(workflowCard(any({ statuses: ['In Review'] }, { lastTriggerProblem: { at: 0, text: 'Another run is going' } }), [], NOW).trigger, 'Any ticket in In Review')
  const run = runOf([
    stepOf('plan', 'action.quickButton', { inputs: { button: 'Linear Plan', text: 'Plan it', where: 'globalTab', tab: 'Claude' }, sessionId: 's1' }),
    stepOf('plan', 'action.quickButton', { status: 'failed', error: 'no open Global tab named Claude' })
  ])
  assert.deepEqual(stepRows(run).map((r) => r.result), ['Linear Plan in Global tab “Claude” · session', ''])
})

test('phone: a run waiting on its own agent reads Running; on a decision, Waiting', () => {
  const steps = [{ nodeId: 'a', kind: 'action.startAgent', status: 'waiting', startedAt: 1 }]
  const run = { id: 'r1', workflowId: 'w1', workflowName: 'Review', status: 'waiting', subject: null, trigger: { by: 'user' }, startedAt: 1, updatedAt: 1, steps, snapshot: { nodes: [], edges: [] } }
  const agent = { ...run, wait: { kind: 'session', sessionId: 's1', timeoutAt: 9 } }
  const decision = { ...run, wait: { kind: 'decision', question: 'q', options: [] } }
  assert.equal(runHeader(agent, null, 2).status, 'Running')
  assert.equal(runHeader(decision, null, 2).status, 'Waiting')
  assert.equal(stepSheet(agent, 0).status, 'Running')
  assert.equal(stepSheet(decision, 0).status, 'Waiting')
  assert.equal(stepRows(agent)[0].tone, toneOf('running'))
  assert.equal(runHeader(agent, null, 2).cancellable, true)
})

test('stepRows: a Read ticket step shows the ticket and its status', () => {
  const run = runOf([
    stepOf('read1', 'action.readTicket', { inputs: { ticket: 'ENG-7' }, outputs: { id: 'ENG-7', status: 'In Progress' } }),
    stepOf('read2', 'action.readTicket', { status: 'failed', inputs: { ticket: 'ENG-9' }, error: "Couldn't read ENG-9: Linear can't see it" }),
    stepOf('read3', 'action.readTicket', { inputs: { ticket: 'ENG-8' }, outputs: { id: 'ENG-8', status: '' } })
  ])
  assert.deepEqual(stepRows(run).map((r) => [r.label, r.result]), [['Read ticket', 'ENG-7 · In Progress'], ['Read ticket', ''], ['Read ticket', 'ENG-8']])
})

test('Run workflow: result text, the child run to open, and the parent run link', () => {
  const run = runOf([
    stepOf('sub', 'action.runWorkflow', { inputs: { workflowName: 'Review' }, outputs: { runId: 'c1', status: 'succeeded' } }),
    stepOf('tests', 'action.shell', { outputs: { exitCode: 0 } })
  ])
  assert.equal(stepResult(run, 0), 'Review · succeeded')
  assert.equal(stepSheet(run, 0).childRunId, 'c1')
  assert.equal(stepSheet(run, 1).childRunId, null)
  const child = { ...run, startedByRun: { runId: 'p1', nodeId: 'sub', workflowId: 'wf0', workflowName: 'Triage' } }
  assert.deepEqual(runHeader(child, PROJECT, NOW).parent, { runId: 'p1', label: 'Open the Triage run' })
  assert.equal(runHeader(run, PROJECT, NOW).parent, null)
})

test('stepSheet (2c-1): the worker name or offline note', () => {
  const step = { nodeId: 'ag', kind: 'action.startAgent', status: 'waiting', startedAt: 1, server: { id: 'wk1', name: 'mac-mini' } }
  const sheet = (s) => stepSheet({ steps: [s], snapshot: { inputs: [], nodes: [], edges: [] } }, 0)
  assert.equal(sheet(step).server, 'on mac-mini')
  assert.equal(sheet({ ...step, offline: true }).server, 'mac-mini offline')
  assert.equal(sheet({ ...step, server: undefined }).server, '')
})

// ── Run handling (H3) ────────────────────────────────────────────────────────────────────────
test('H3: a paused run reads ‖ Paused in amber; the cards, the runs and their keys; an ended run never does', () => {
  assert.equal(stateMark('paused'), '‖')
  assert.equal(stateWords('paused'), 'Paused')
  assert.equal(toneOf('paused'), 'active')
  assert.equal(stateWords('running'), 'Running')
  const ran = workflow({ lastRun: summary() })
  // The card's line: running, then waiting, then paused, then queued (the desktop's order)
  assert.equal(lastRunLine(ran, [summary({ id: 'r2', status: 'waiting', paused: true, endedAt: undefined })], NOW), '‖ paused')
  assert.equal(lastRunLine(ran, [summary({ id: 'r2', status: 'waiting', paused: true }), summary({ id: 'r3', status: 'waiting' })], NOW), '● waiting')
  assert.equal(lastRunLine(ran, [summary({ id: 'r2', status: 'running', paused: true }), summary({ id: 'r3', status: 'queued' })], NOW), '‖ paused')
  assert.equal(workflowCard(ran, [summary({ id: 'r2', status: 'waiting', paused: true })], NOW).lastTone, 'active')
  // Only the last run known (the active list not in yet)
  assert.equal(lastRunLine(workflow({ lastRun: summary({ status: 'running', paused: true, endedAt: undefined }) }), [], NOW), '‖ paused')
  const row = runRow(summary({ status: 'waiting', paused: true, endedAt: undefined }), PROJECT, [], NOW)
  assert.deepEqual([row.mark, row.status, row.tone], ['‖', 'Paused', 'active'])
  assert.equal(runRow(summary({ status: 'failed', paused: true }), PROJECT, [], NOW).status, 'Failed', 'ended: never paused')
})

test('H3: a pause or resume refetches the runs list; the keys are the shared ones', () => {
  const going = [summary({ status: 'waiting', endedAt: undefined })]
  const paused = [summary({ status: 'waiting', paused: true, endedAt: undefined })]
  assert.notEqual(runsListKey('wf1', undefined, going), runsListKey('wf1', undefined, paused))
  assert.equal(runsListKey, sharedHandling.runsListKey)
  assert.equal(runFollowKey, sharedHandling.runFollowKey)
})

test("H3: the run header's state and its pause line", () => {
  const at = NOW - 60_000
  const done = stepOf('tests', 'action.shell', { port: 'next' })
  const held = runOf([done], { status: 'waiting', wait: { kind: 'paused' }, paused: { by: 'phone', at } })
  const h = runHeader(held, PROJECT, NOW)
  assert.deepEqual([h.mark, h.tone, h.status, h.cancellable], ['‖', 'active', 'Paused', true])
  assert.equal(h.paused, `Paused by you at ${historyTime(at)}`)
  const pausing = runOf([stepOf('w', 'logic.wait', { status: 'waiting', endedAt: undefined })], { status: 'waiting', wait: { kind: 'time', at: NOW }, paused: { by: 'mcp', at, agent: { sessionTitle: 'Fixer' } } })
  assert.equal(runHeader(pausing, PROJECT, NOW).paused, `Pausing after this step (paused by Fixer (agent) at ${historyTime(at)})`)
  assert.equal(runHeader(pausing, PROJECT, NOW).status, 'Paused')
  assert.equal(runHeader(runOf([done]), PROJECT, NOW).paused, null)
})

test('H3: a set-aside record is tagged and left out of the passes; a record acted on by hand says so, in the rows and the sheet', () => {
  const run = runOf([
    stepOf('start', 'trigger.manual', { port: 'next' }),
    stepOf('pause', 'logic.wait', { port: 'next' }),
    stepOf('pause', 'logic.wait', { status: 'cancelled', setAside: true, manual: { action: 'retry', by: 'phone', at: NOW } }),
    stepOf('pause', 'logic.wait', { port: 'next', manual: { action: 'complete', by: 'mcp', at: NOW, agent: { sessionTitle: 'Reviewer' } } })
  ])
  assert.deepEqual(stepRows(run).map((r) => [r.label, r.setAside, r.manual]), [
    ['Run by hand', false, null],
    ['Wait · pass 1', false, null],
    ['Wait', true, 'Retried by you'],
    ['Wait · pass 2', false, 'Marked complete by Reviewer (agent)']
  ])
  const sheet = stepSheet(run, 2)
  assert.deepEqual([sheet.label, sheet.setAside, sheet.manual], ['Wait', true, 'Retried by you'])
  assert.equal(stepSheet(run, 3).label, 'Wait · pass 2')
  assert.equal(SET_ASIDE, 'Set aside')
})

test("H3: the step menu: the current step's Mark complete (… with several ways out), Retry and Fail; Run from here on a failed run's live records", () => {
  const waitingAsk = runOf([stepOf('ask', 'decide.request', { status: 'waiting', endedAt: undefined })], { status: 'waiting', wait: { kind: 'decision', question: 'Ship it?', options: [] } })
  assert.deepEqual(stepMenu(waitingAsk, 0), [
    { what: 'complete', label: 'Mark complete…', danger: false },
    { what: 'retry', label: 'Retry step…', danger: false },
    { what: 'fail', label: 'Fail step…', danger: true }
  ])
  assert.equal(stepRows(waitingAsk)[0].menu, true)
  const waitingWait = runOf([stepOf('pause', 'logic.wait', { status: 'waiting', endedAt: undefined })], { status: 'waiting', wait: { kind: 'time', at: NOW } })
  assert.equal(stepMenu(waitingWait, 0)[0].label, 'Mark complete', 'one way out: no ellipsis, sent at once')
  const held = runOf([stepOf('pause', 'logic.wait', { port: 'next' })], { status: 'waiting', wait: { kind: 'paused' }, paused: { by: 'phone', at: NOW } })
  assert.deepEqual(stepMenu(held, 0), [], 'held: no current step')
  const failed = runOf([stepOf('pause', 'logic.wait', { status: 'cancelled', setAside: true }), stepOf('pause', 'logic.wait', { status: 'failed', error: 'x' })], { status: 'failed' })
  assert.deepEqual(stepMenu(failed, 1), [{ what: 'runFrom', label: 'Run from here…', danger: false }])
  assert.deepEqual(stepMenu(failed, 0), [], 'set aside')
  assert.deepEqual(stepRows(failed).map((r) => r.menu), [false, true])
  assert.deepEqual(stepMenu(runOf([stepOf('pause', 'logic.wait')]), 0), [], 'a run that succeeded')
})

test('H3: what each hand action sends', () => {
  assert.deepEqual(pauseRequest('pause', 'p', 'r1'), { what: 'pause', method: 'workflowRun.pause', params: { projectId: 'p', runId: 'r1' } })
  assert.deepEqual(pauseRequest('resume', 'p', 'r1'), { what: 'resume', method: 'workflowRun.resume', params: { projectId: 'p', runId: 'r1' } })
  assert.deepEqual(stepRequest('complete', 'p', 'r1', 3, 'ship'), { what: 'complete', method: 'workflowRun.completeStep', params: { projectId: 'p', runId: 'r1', step: 3, port: 'ship' } })
  assert.deepEqual(stepRequest('complete', 'p', 'r1', 3), { what: 'complete', method: 'workflowRun.completeStep', params: { projectId: 'p', runId: 'r1', step: 3 } })
  assert.deepEqual(stepRequest('retry', 'p', 'r1', 2), { what: 'retry', method: 'workflowRun.retryStep', params: { projectId: 'p', runId: 'r1', step: 2 } })
  assert.deepEqual(stepRequest('fail', 'p', 'r1', 2), { what: 'fail', method: 'workflowRun.failStep', params: { projectId: 'p', runId: 'r1', step: 2 } })
  assert.deepEqual(stepRequest('runFrom', 'p', 'r1', 0), { what: 'runFrom', method: 'workflowRun.runFrom', params: { projectId: 'p', runId: 'r1', step: 0 } })
})

test('H3: Pause / Resume: on a running or waiting run where the server handles runs; its words while it is sent', () => {
  assert.deepEqual(pauseControl({ status: 'running' }, true, false), { action: 'pause', label: 'Pause' })
  assert.deepEqual(pauseControl({ status: 'running' }, true, true), { action: 'pause', label: 'Pausing…' })
  assert.deepEqual(pauseControl({ status: 'waiting', paused: { by: 'phone', at: 1 } }, true, false), { action: 'resume', label: 'Resume' })
  assert.deepEqual(pauseControl({ status: 'waiting', paused: { by: 'phone', at: 1 } }, true, true), { action: 'resume', label: 'Resuming…' })
  assert.equal(pauseControl({ status: 'queued' }, true, false), null, 'a queued run is cancelled instead')
  assert.equal(pauseControl({ status: 'failed' }, true, false), null)
  assert.equal(pauseControl({ status: 'running' }, false, false), null, 'a server without workflowRunHandling')
})

test('H3: a reply older than the run shown never replaces it; the saved version for Run from here', () => {
  const shown = runOf([], { updatedAt: 200 })
  assert.equal(newerRun(shown, runOf([], { updatedAt: 100 })), shown, 'an older copy (a fetch sent before the action)')
  const fresh = runOf([], { updatedAt: 300 })
  assert.equal(newerRun(shown, fresh), fresh)
  const other = runOf([], { id: 'r2', updatedAt: 1 })
  assert.equal(newerRun(shown, other), other, 'another run (the route changed)')
  assert.equal(newerRun(null, fresh), fresh)
  assert.equal(savedVersion([workflow({ version: 7 })], runOf([], { workflowVersion: 3 })), 7)
  assert.equal(savedVersion([], runOf([], { workflowVersion: 3 })), 3, 'the workflow gone: the run says its own')
})
