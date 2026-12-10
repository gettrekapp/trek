// scripts/workflowRunsUi.test.mjs — the Workflows page's Runs tab helpers (src/renderer/src/workflowRuns.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readsText } from '../src/shared/workflows/runs.ts'
import { childRunOf, parentRunOf, answerErrorText, answeredByText, byLabel, cancelledByText, decisionBars, decisionConfidenceLine, decisionProviderLine, decisionUsageText, runDuration, runFollowKey, runsListKey, runPin, runToShow, runVersionLabel, stepRecordOpen, requestAnswerLabel, requestWait, runStepLabel, stepRows, subjectLabel, subjectWorktree, valueText } from '../src/renderer/src/workflowRuns.ts'

const summary = (over = {}) => ({ id: 'r1', workflowId: 'w', status: 'running', subject: null, by: 'user', startedAt: 1, updatedAt: 5, ...over })

test('runDuration: seconds, minutes, hours; a run still going counts to now', () => {
  assert.equal(runDuration({ startedAt: 0, endedAt: 4_900 }, 99), '4 s')
  assert.equal(runDuration({ startedAt: 0, endedAt: 125_000 }, 0), '2 min 5 s')
  assert.equal(runDuration({ startedAt: 0, endedAt: 120_000 }, 0), '2 min')
  assert.equal(runDuration({ startedAt: 0, endedAt: 3_780_000 }, 0), '1 h 3 min')
  assert.equal(runDuration({ startedAt: 0, endedAt: 7_200_000 }, 0), '2 h')
  assert.equal(runDuration({ startedAt: 1_000 }, 61_000), '1 min')
  assert.equal(runDuration({ startedAt: 5_000 }, 1_000), '0 s', 'a clock behind the server')
})

test('byLabel: who started the run, in the History page words', () => {
  assert.equal(byLabel(summary()), 'You')
  assert.equal(byLabel(summary({ by: 'mcp' })), 'MCP')
  assert.equal(byLabel(summary({ by: 'trek' })), 'Trek')
  assert.equal(byLabel({ trigger: { kind: 'manual', by: 'mcp' } }), 'MCP', 'a full run reads trigger.by')
  assert.equal(byLabel(summary({ by: 'schedule' })), 'Schedule')
  assert.equal(byLabel(summary({ by: 'pr' })), 'PR event')
  assert.equal(byLabel(summary({ by: 'task' })), 'Task')
  assert.equal(byLabel(summary({ by: 'ticket' })), 'Ticket')
  assert.equal(byLabel(summary({ by: 'comet' })), 'comet', "a newer server's starter as it is")
  assert.equal(byLabel({ trigger: { kind: 'manual', by: 'comet' } }), 'comet')
})

test('runFollowKey: moves with the summary while the run is active, then once to ended', () => {
  const a = runFollowKey('r1', [summary()])
  assert.notEqual(runFollowKey('r1', [summary({ updatedAt: 6 })]), a, 'a step moved')
  assert.notEqual(runFollowKey('r1', [summary({ status: 'waiting' })]), a)
  assert.equal(runFollowKey('r1', [summary()]), a)
  assert.equal(runFollowKey('r1', []), 'ended')
  assert.equal(runFollowKey('r1', undefined), 'ended')
  assert.equal(runFollowKey('r1', [summary({ id: 'r2' })]), 'ended', "another run's summary")
})

test('runsListKey: a run starting, changing state or ending; not every step', () => {
  const s = (id, status, updatedAt = 1, workflowId = 'w') => summary({ id, workflowId, status, updatedAt })
  const base = runsListKey('w', s('r0', 'succeeded'), [s('r1', 'running')])
  assert.equal(runsListKey('w', s('r0', 'succeeded'), [s('r1', 'running', 9)]), base, 'a step')
  assert.notEqual(runsListKey('w', s('r0', 'succeeded'), [s('r1', 'waiting')]), base)
  assert.notEqual(runsListKey('w', s('r1', 'failed'), []), base, 'it ended')
  assert.equal(runsListKey('w', s('r0', 'succeeded'), [s('r1', 'running'), s('x', 'running', 1, 'other')]), base, "another workflow's run")
})

test('subjectWorktree and subjectLabel: the row whose worktree id is the subject', () => {
  const rows = [{ worktreeId: 'wm', path: '/r', branch: 'main', isMain: true }, { worktreeId: 'w2', path: '/r-feat', branch: 'feat', isMain: false }, { worktreeId: 'k2', path: '/r-feat', branch: 'feat-b', isMain: false, worker: { id: 'wk', name: 'B' } }]
  const subject = { repositoryId: 'r1', worktreeId: 'k2' }
  const found = subjectWorktree(subject, rows)
  assert.equal(found?.branch, 'feat-b', "the worker's row, not home's at the same path")
  assert.equal(subjectLabel(subject, found), 'feat-b')
  assert.equal(subjectWorktree(null, rows), undefined)
  assert.equal(subjectLabel(null, undefined), 'No worktree')
  assert.equal(subjectLabel({ repositoryId: 'r1', worktreeId: 'gone' }, undefined), 'A worktree no longer here')
})

test('stepRows: in the order they ran, labelled from the registry; values as text; output folded', () => {
  const run = {
    steps: [
      { nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1, endedAt: 1 },
      { nodeId: 'build', kind: 'action.shell', status: 'failed', inputs: { command: 'npm test' }, outputs: { exitCode: 1, stdout: 'a\nb', stderr: '' }, error: 'exit code 1', startedAt: 2, endedAt: 3 },
      { nodeId: 'agent', kind: 'action.startAgent', status: 'waiting', inputs: { prompt: 'Fix it', wait: true }, sessionId: 's9', startedAt: 4 }
    ]
  }
  const rows = stepRows(run)
  assert.deepEqual(rows.map((r) => [r.nodeId, r.label, r.status]), [['trigger', 'Run by hand', 'succeeded'], ['build', 'Run command', 'failed'], ['agent', 'Start agent', 'running']], 'waiting on its own agent is running')
  assert.deepEqual(rows[0], { nodeId: 'trigger', label: 'Run by hand', kind: 'trigger.manual', status: 'succeeded', server: '', startedAt: 1, endedAt: 1, port: 'next', inputs: [], outputs: [] })
  assert.deepEqual(rows[1].outputs, [{ name: 'exitCode', text: '1', long: false }, { name: 'stdout', text: 'a\nb', long: true }, { name: 'stderr', text: '', long: true }])
  assert.equal(rows[1].error, 'exit code 1')
  assert.deepEqual(rows[2].inputs, [{ name: 'prompt', text: 'Fix it', long: false }, { name: 'wait', text: 'true', long: false }])
  assert.equal(rows[2].sessionId, 's9')
  assert.equal('endedAt' in rows[2], false)
})

test('valueText: empty, plain values, JSON for the rest', () => {
  assert.equal(valueText(null), 'empty')
  assert.equal(valueText(false), 'false')
  assert.equal(valueText(['a', 1]), '[\n  "a",\n  1\n]')
})

test('stepRows: a Decide step keeps its kind and decision record', () => {
  const decision = { provider: 'jev', probabilities: { bug: 0.82, feature: 0.18 }, usage: { inputTokens: 120, outputTokens: 3 }, lowConfidence: false, state: { 'worktree.branch': 'main' } }
  const [row] = stepRows({ steps: [{ nodeId: 'd', kind: 'decide.ask', status: 'succeeded', port: 'bug', outputs: { answer: 'bug' }, decision, startedAt: 1 }] })
  assert.equal(row.kind, 'decide.ask')
  assert.deepEqual(row.decision, decision)
  assert.equal(row.answer, 'bug', 'the raw answer, for the record')
  const [invalid] = stepRows({ steps: [{ nodeId: 'd', kind: 'decide.ask', status: 'succeeded', port: 'low_confidence', outputs: { answer: null, confidence: 0 }, decision, startedAt: 1 }] })
  assert.equal(invalid.answer, null)
  const [failed] = stepRows({ steps: [{ nodeId: 'd', kind: 'decide.ask', status: 'failed', error: 'x', decision, startedAt: 1 }] })
  assert.equal('answer' in failed, false)
  const [plain] = stepRows({ steps: [{ nodeId: 't', kind: 'trigger.manual', status: 'succeeded', startedAt: 1 }] })
  assert.equal('decision' in plain, false)
  assert.equal('answer' in plain, false)
})

test('decisionBars: most likely first, as percentages, the answer marked', () => {
  assert.deepEqual(decisionBars({ feature: 0.18, bug: 0.8234 }, 'bug', 'bug'), [
    { key: 'bug', probability: 0.8234, percent: '82%', chosen: true, taken: true, note: ' · taken' },
    { key: 'feature', probability: 0.18, percent: '18%', chosen: false, taken: false, note: '' }
  ])
  assert.deepEqual(
    decisionBars({ feature: 0.18, bug: 0.55 }, 'bug', 'low_confidence').map((b) => [b.key, b.chosen, b.taken, b.note]),
    [['bug', true, false, ' · answer'], ['feature', false, false, '']],
    'under the threshold it left by low_confidence: the top key is the answer, not the way it went'
  )
  assert.deepEqual(decisionBars(undefined, 'bug', 'bug'), [], 'an agent gives no probabilities')
  assert.deepEqual(decisionBars({ a: Number.NaN, b: 'x', c: 1.4, d: -0.2 }, null, undefined), [
    { key: 'c', probability: 1, percent: '100%', chosen: false, taken: false, note: '' },
    { key: 'd', probability: 0, percent: '0%', chosen: false, taken: false, note: '' }
  ], 'only finite numbers, held to 0–1')
})

test('decisionProviderLine: who answered, and why it fell back', () => {
  const label = (id) => (id === 'claude' || id === undefined ? 'Claude' : id)
  assert.equal(decisionProviderLine({ provider: 'jev', lowConfidence: false, state: {} }, label), 'Answered by Jev')
  assert.equal(decisionProviderLine({ provider: 'agent', agent: 'claude', lowConfidence: false, state: {} }, label), 'Answered by Claude')
  const fellBack = { provider: 'agent', agent: 'claude', fellBack: { from: 'jev', error: 'TypeSafe rejected the key' }, lowConfidence: false, state: {} }
  assert.equal(decisionProviderLine(fellBack, label), 'Answered by Claude (fell back from Jev: TypeSafe rejected the key)')
  assert.equal(
    decisionProviderLine(fellBack, label, 'claude exited 1 (after Jev failed: TypeSafe rejected the key)'),
    'Asked Claude (fell back from Jev)',
    'the step error already says why Jev failed'
  )
  assert.equal(decisionProviderLine({ provider: 'agent', agent: 'claude', lowConfidence: false, state: {} }, label, 'claude exited 1'), 'Asked Claude', 'a failed step was asked, not answered')
  assert.equal(decisionProviderLine(fellBack, label, 'the reply was not JSON'), 'Asked Claude (fell back from Jev: TypeSafe rejected the key)')
  assert.equal(decisionProviderLine({ provider: 'jev', lowConfidence: false, state: {} }, label, 'TypeSafe rejected the key'), 'Asked Jev')
  assert.equal(
    decisionProviderLine({ provider: 'agent', agent: 'claude', lowConfidence: true, state: {} }, label, undefined, null),
    'Asked Claude',
    'an invalid reply sent to low_confidence gave no answer'
  )
  assert.equal(decisionProviderLine({ provider: 'agent', agent: 'claude', lowConfidence: false, state: {} }, label, undefined, 'bug'), 'Answered by Claude')
})

test('decisionUsageText / decisionConfidenceLine', () => {
  assert.equal(decisionUsageText({ provider: 'jev', usage: { inputTokens: 1200, outputTokens: 3 }, lowConfidence: false, state: {} }), '1200 tokens in, 3 out')
  assert.equal(decisionUsageText({ provider: 'agent', lowConfidence: false, state: {} }), null)
  assert.equal(decisionConfidenceLine({ provider: 'jev', lowConfidence: false, state: {} }, 'bug'), null)
  assert.equal(decisionConfidenceLine({ provider: 'jev', lowConfidence: true, state: {} }, 'low_confidence'), 'Under the confidence threshold: it took low_confidence')
  assert.equal(decisionConfidenceLine({ provider: 'jev', lowConfidence: true, state: {} }, 'bug'), 'Under the confidence threshold: with low_confidence unconnected, it took the top answer')
})

const waitingRun = (over = {}) => ({
  status: 'waiting',
  wait: { kind: 'decision', question: 'Ship it?', options: [{ key: 'approve', label: 'Approve' }, { key: 'reject', label: 'Reject' }], timeoutAt: 9_000 },
  steps: [
    { nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1 },
    { nodeId: 'request1', kind: 'decide.request', status: 'waiting', inputs: { question: 'Ship it?' }, startedAt: 2 }
  ],
  ...over
})

test('requestWait: the decision a run waits on, at its waiting step; null for any other wait or state', () => {
  assert.deepEqual(requestWait(waitingRun()), {
    nodeId: 'request1',
    step: 1,
    question: 'Ship it?',
    options: [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' }
    ],
    timeoutAt: 9_000
  })
  const { timeoutAt: _, ...noLimit } = waitingRun().wait
  assert.equal('timeoutAt' in requestWait(waitingRun({ wait: noLimit })), false)
  assert.equal(requestWait(waitingRun({ wait: { kind: 'time', at: 5 } })), null)
  assert.equal(requestWait(waitingRun({ status: 'running' })), null)
  assert.equal(requestWait(waitingRun({ wait: undefined })), null)
  assert.equal(requestWait(waitingRun({ steps: waitingRun().steps.slice(0, 1) })), null, 'no waiting step')
})

test('requestWait: a loop back through the node waits at its latest step', () => {
  const steps = [
    { nodeId: 'request1', kind: 'decide.request', status: 'succeeded', port: 'reject', startedAt: 1 },
    { nodeId: 'fix', kind: 'action.shell', status: 'succeeded', port: 'next', startedAt: 2 },
    { nodeId: 'request1', kind: 'decide.request', status: 'waiting', startedAt: 3 }
  ]
  assert.equal(requestWait(waitingRun({ steps })).step, 2)
})

test('answeredByText: where it was answered, or that nobody did', () => {
  assert.equal(answeredByText('desktop'), 'Answered on desktop')
  assert.equal(answeredByText('web'), 'Answered on web')
  assert.equal(answeredByText('phone'), 'Answered on phone')
  assert.equal(answeredByText(''), 'Timed out')
})

test('answerErrorText: an answer someone else gave first, in plain words; other refusals as the server says', () => {
  assert.equal(answerErrorText({ code: 'CONFLICT', message: 'already answered' }, 'already answered'), 'Someone already answered this')
  assert.equal(answerErrorText({ code: 'CONFLICT', message: 'the run already cancelled' }, 'the run already cancelled'), 'the run already cancelled')
  assert.equal(answerErrorText({ code: 'BAD_REQUEST', message: "x isn't one of the options" }, "x isn't one of the options"), "x isn't one of the options")
  assert.equal(answerErrorText({ code: 'NOT_CONNECTED' }, null), null, 'nothing when the window says nothing')
})

test('stepRows: a Request decision step keeps who answered', () => {
  const [row] = stepRows({ steps: [{ nodeId: 'request1', kind: 'decide.request', status: 'succeeded', port: 'approve', outputs: { answer: 'approve', answeredBy: 'web' }, startedAt: 1 }] })
  assert.equal(row.answeredBy, 'web')
  const [plain] = stepRows({ steps: [{ nodeId: 's', kind: 'action.shell', status: 'succeeded', outputs: { answeredBy: 'web' }, startedAt: 1 }] })
  assert.equal('answeredBy' in plain, false, 'only a Request decision step has one')
})

test('requestAnswerLabel: the label of the answer picked, from the run\'s snapshot; null when it timed out or the option is gone', () => {
  const snapshot = {
    inputs: [],
    edges: [],
    nodes: [{ id: 'request1', kind: 'decide.request', config: { question: 'Ship?', options: [{ key: 'approve', label: 'Approve' }, { key: 'reject', label: '  Hold it ' }, { key: 'blank', label: '   ' }] } }]
  }
  const row = (answer, answeredBy) => ({ nodeId: 'request1', kind: 'decide.request', outputs: [{ name: 'answer', text: answer, long: false }], answeredBy })
  assert.equal(requestAnswerLabel({ snapshot }, row('reject', 'desktop')), 'Hold it')
  assert.equal(requestAnswerLabel({ snapshot }, row('blank', 'web')), null, 'a blank label is none')
  assert.equal(requestAnswerLabel({ snapshot }, row('timeout', '')), null)
  assert.equal(requestAnswerLabel({ snapshot }, row('gone', 'web')), null)
  assert.equal(requestAnswerLabel({ snapshot: { ...snapshot, nodes: [] } }, row('reject', 'web')), null)
})

test('W4a: answeredByText names the agent that answered over MCP; stepRows carries it', () => {
  assert.equal(answeredByText('mcp', { sessionTitle: 'Release check' }), 'Answered by Release check (agent)')
  assert.equal(answeredByText('mcp', {}), 'Answered by an agent', 'a call that named no session')
  assert.equal(answeredByText('phone', undefined), 'Answered on phone')
  const step = (answeredBy) => ({ nodeId: 'ask', kind: 'decide.request', status: 'succeeded', port: 'ship', outputs: { answer: 'ship', answeredBy: 'mcp' }, startedAt: 1, ...(answeredBy ? { answeredBy } : {}) })
  const [named] = stepRows({ steps: [step({ kind: 'mcp', terminalId: 't1', sessionTitle: 'Release check', reason: 'green' })] })
  assert.deepEqual([named.answeredBy, named.answeredByAgent], ['mcp', { sessionTitle: 'Release check' }])
  const [bare] = stepRows({ steps: [step({ kind: 'mcp' })] })
  assert.deepEqual(bare.answeredByAgent, {})
  const [plain] = stepRows({ steps: [step(undefined)] })
  assert.equal('answeredByAgent' in plain, false)
})

test('W4a: cancelledByText names the agent that cancelled a run over MCP; null otherwise', () => {
  assert.equal(cancelledByText({ status: 'cancelled', cancelledBy: { terminalId: 't1', sessionTitle: 'Release check', reason: 'stale' } }), 'Cancelled by Release check (agent)')
  assert.equal(cancelledByText({ status: 'cancelled', cancelledBy: {} }), 'Cancelled by an agent')
  assert.equal(cancelledByText({ status: 'cancelled' }), null, 'cancelled in a window')
  assert.equal(cancelledByText({ status: 'running' }), null)
})

test('W5: readsText names what a step read and when; nothing for a step that read nothing', () => {
  const fmt = (ms) => `t${ms}`
  assert.equal(readsText({ ticket: 1, pr: 2 }, fmt), 'Read ticket at t1 · Read PR at t2')
  assert.equal(readsText({ pr: 5 }, fmt), 'Read PR at t5')
  assert.equal(readsText({ ticket: 0 }, fmt), 'Read ticket at t0')
  assert.equal(readsText(undefined, fmt), null)
  assert.equal(readsText({}, fmt), null)
})

test("W5: stepRows carries a step's reads; none without", () => {
  const step = { nodeId: 'a', kind: 'logic.if', status: 'succeeded', startedAt: 1, endedAt: 2, port: 'true' }
  const rows = stepRows({ steps: [{ ...step, reads: { ticket: 1 } }, step] })
  assert.deepEqual(rows[0].reads, { ticket: 1 })
  assert.equal('reads' in rows[1], false)
})

test('a run or step shows as waiting only on a decision or the main checkout; waiting on its own work is running', async () => {
  const { shownRunStatus, shownStepStatus, waitsOnOthers } = await import('../src/shared/workflows/runs.ts')
  const waits = {
    session: { kind: 'session', sessionId: 's1', timeoutAt: 9 },
    sessions: { kind: 'sessions', sessionIds: ['s1'], settled: [], timeoutAt: 9 },
    time: { kind: 'time', at: 9 },
    decision: { kind: 'decision', question: 'Ship it?', options: [] },
    primary: { kind: 'primary', repositoryId: 'r1', queuedAt: 1, timeoutAt: 9 }
  }
  const shown = Object.fromEntries(Object.entries(waits).map(([k, wait]) => [k, [waitsOnOthers(wait), shownRunStatus({ status: 'waiting', wait }), shownStepStatus({ status: 'waiting' }, wait)]]))
  assert.deepEqual(shown, {
    session: [false, 'running', 'running'],
    sessions: [false, 'running', 'running'],
    time: [false, 'running', 'running'],
    decision: [true, 'waiting', 'waiting'],
    primary: [true, 'waiting', 'waiting']
  })
  assert.equal(shownRunStatus({ status: 'waiting' }), 'running', 'no wait recorded')
  for (const status of ['queued', 'running', 'succeeded', 'failed', 'cancelled']) assert.equal(shownRunStatus({ status, wait: waits.decision }), status)
  assert.equal(shownStepStatus({ status: 'succeeded' }, waits.decision), 'succeeded')

  const steps = [
    { nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1, endedAt: 1 },
    { nodeId: 'ask', kind: 'decide.request', status: 'waiting', startedAt: 2 }
  ]
  assert.equal(stepRows({ steps, wait: waits.decision })[1].status, 'waiting')
  assert.equal(stepRows({ steps, wait: waits.time })[1].status, 'running')
})

test('summaryOf: lists show a run waiting on its agent as running, on a decision or the main checkout as waiting', async () => {
  const { summaryOf } = await import('../server/src/workflows/engine.ts')
  const run = { id: 'r1', workflowId: 'w1', status: 'waiting', subject: null, trigger: { by: 'user' }, startedAt: 1, updatedAt: 2, steps: [{ nodeId: 'a', kind: 'action.startAgent', status: 'waiting', startedAt: 1 }] }
  assert.equal(summaryOf({ ...run, wait: { kind: 'session', sessionId: 's1', timeoutAt: 9 } }).status, 'running')
  assert.equal(summaryOf({ ...run, wait: { kind: 'decision', question: 'Ship it?', options: [] } }).status, 'waiting')
  assert.equal(summaryOf({ ...run, wait: { kind: 'primary', repositoryId: 'x', queuedAt: 1, timeoutAt: 9 } }).status, 'waiting')
})

test('runToShow: the chosen run, else the newest listed, else none', () => {
  assert.equal(runToShow('r9', [{ id: 'r2' }, { id: 'r1' }]), 'r9', 'a chosen run shows even when the list lacks it (a deep link to an old run)')
  assert.equal(runToShow(null, [{ id: 'r2' }, { id: 'r1' }]), 'r2')
  assert.equal(runToShow(null, []), null)
  assert.equal(runToShow(null, null), null, 'the list is still loading')
})

test('runPin + runToShow: the newest run, once shown by default, stays shown when a newer one starts', () => {
  assert.equal(runPin(null, null, null), null, 'the list is still loading: nothing to pin')
  assert.equal(runPin(null, null, []), null)
  const pin = runPin(null, null, [{ id: 'r1' }])
  assert.equal(pin, 'r1', 'the first list pins its newest run')
  assert.equal(runPin(pin, null, [{ id: 'r2' }, { id: 'r1' }]), 'r1', 'a newer run does not move the pin')
  assert.equal(runToShow(null, [{ id: 'r2' }, { id: 'r1' }], pin), 'r1', 'the pinned run is the one shown')
  assert.equal(runToShow('r2', [{ id: 'r2' }, { id: 'r1' }], pin), 'r2', 'a chosen run wins over the pin')
  assert.equal(runPin(pin, 'r2', [{ id: 'r2' }, { id: 'r1' }]), null, 'a chosen run drops the pin')
  assert.equal(runPin(null, null, [{ id: 'r3' }, { id: 'r2' }]), 'r3', 'the choice dropped later: the newest run then')
})

test('stepRecordOpen: the picked step, the last record, and anything that did not succeed', () => {
  assert.equal(stepRecordOpen('succeeded', false, false), false)
  assert.equal(stepRecordOpen('succeeded', true, false), true)
  assert.equal(stepRecordOpen('succeeded', false, true), true)
  assert.equal(stepRecordOpen('failed', false, false), true)
  assert.equal(stepRecordOpen('running', false, false), true)
})

test('runVersionLabel: only when the run is of another version', () => {
  assert.equal(runVersionLabel(12, 12), null)
  assert.equal(runVersionLabel(11, 12), 'version 11, current is 12')
})

test("Run workflow links: a step's child run, a run's parent", () => {
  const step = { kind: 'action.runWorkflow', inputs: { workflowId: 'w2', workflowName: 'Review' }, outputs: { runId: 'c1', status: 'started', error: null } }
  assert.deepEqual(childRunOf(step), { workflowId: 'w2', runId: 'c1', label: 'Open the Review run' })
  assert.equal(childRunOf({ kind: 'action.shell' }), null)
  assert.equal(childRunOf({ kind: 'action.runWorkflow', inputs: { workflowId: 'w2' } }), null)
  assert.deepEqual(parentRunOf({ startedByRun: { runId: 'p1', nodeId: 'run1', workflowId: 'w1', workflowName: 'Triage' } }), { workflowId: 'w1', runId: 'p1', label: 'Open the Triage run that started it' })
  assert.equal(parentRunOf({}), null)
})

test('stepRows (2c-1): a step on a worker carries its server text', () => {
  const run = { steps: [{ nodeId: 'ag', kind: 'action.startAgent', status: 'waiting', startedAt: 1, server: { id: 'wk1', name: 'mac-mini' }, offline: true }] }
  assert.equal(stepRows(run)[0].server, 'mac-mini offline')
  assert.equal(stepRows({ steps: [{ ...run.steps[0], offline: undefined }] })[0].server, 'on mac-mini')
  assert.equal(stepRows({ steps: [{ ...run.steps[0], server: undefined, offline: undefined }] })[0].server, '')
})

test('runStepLabel: the step a run is on (its last record), pass included; null before any step', () => {
  assert.equal(runStepLabel({ steps: [] }), null)
  assert.equal(
    runStepLabel({ steps: [{ nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', startedAt: 1 }, { nodeId: 'build', kind: 'action.shell', status: 'running', startedAt: 2 }] }),
    'Run command'
  )
  const loop = [
    { nodeId: 'build', kind: 'action.shell', status: 'succeeded', startedAt: 1 },
    { nodeId: 'build', kind: 'action.shell', status: 'running', startedAt: 2 }
  ]
  assert.equal(runStepLabel({ steps: loop }), 'Run command · pass 2')
  assert.equal(runStepLabel({ steps: [{ nodeId: 'x', kind: 'comet.step', status: 'running', startedAt: 1 }] }), 'comet.step', "a newer server's kind as it is")
})
