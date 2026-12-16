// scripts/workflowRunHandling.test.mjs — run handling (pause, step actions, run from here): shared helpers, values, history
import test from 'node:test'
import assert from 'node:assert/strict'
import { waitsOnOthers, shownRunStatus } from '../src/shared/workflows/runs.ts'

test('a paused run shows as waiting (it waits on a person)', () => {
  assert.equal(waitsOnOthers({ kind: 'paused' }), true)
  assert.equal(shownRunStatus({ status: 'waiting', wait: { kind: 'paused' } }), 'waiting')
  assert.equal(shownRunStatus({ status: 'waiting', wait: { kind: 'time', at: 1 } }), 'running')
})

import { runValues } from '../server/src/workflows/values.ts'

test('runValues: set-aside records are left out of steps and passes', () => {
  const project = { id: 'p1', repositories: [], settings: {}, globalSessions: [] }
  const rec = (nodeId, outputs, extra = {}) => ({ nodeId, kind: 'action.shell', status: 'succeeded', port: 'next', outputs, startedAt: 1, endedAt: 2, ...extra })
  const run = {
    subject: null, inputs: {}, trigger: { kind: 'manual', by: 'user' },
    steps: [rec('a', { n: 1 }), rec('b', { n: 2 }, { setAside: true }), rec('a', { n: 3 }, { setAside: true, status: 'cancelled' })]
  }
  const v = runValues(project, run)
  assert.deepEqual(v.steps.a, { error: null, n: 1, passes: 1 })
  assert.equal(v.steps.b, undefined)
})

import { recordWorkflowRun } from '../server/src/workflows/history.ts'

test('history: each end of a run that ran again is its own entry', () => {
  const recorded = []
  const history = { record: (_p, e) => recorded.push(e) }
  const run = {
    id: 'run1', projectId: 'p1', workflowId: 'w1', workflowName: 'Ship', status: 'failed', error: 'b: broke',
    trigger: { kind: 'manual', by: 'user' }, startedAt: 1, updatedAt: 2, endedAt: 3,
    steps: [{ nodeId: 'b', kind: 'action.shell', status: 'failed', startedAt: 1 }]
  }
  recordWorkflowRun(history, run)
  run.steps[0].setAside = true
  run.steps[0].manual = { action: 'runFrom', by: 'desktop', at: 4 }
  run.steps.push({ nodeId: 'b', kind: 'action.shell', status: 'succeeded', startedAt: 5 })
  Object.assign(run, { status: 'succeeded', endedAt: 6 })
  delete run.error
  recordWorkflowRun(history, run)
  assert.deepEqual(recorded.map((e) => [e.id, e.to.text]), [['workflow-run:run1', 'failed'], ['workflow-run:run1:1', 'succeeded']])
})

import { actorText, manualText, pausedHeld, pausedText, shownRunState } from '../src/shared/workflows/runs.ts'

test('shownRunState: an active run that is paused shows paused, held or not; otherwise as shownRunStatus', () => {
  const p = { by: 'desktop', at: 1 }
  assert.equal(shownRunState({ status: 'running', paused: p }), 'paused', 'pausing: its step still finishing')
  assert.equal(shownRunState({ status: 'waiting', wait: { kind: 'paused' }, paused: p }), 'paused', 'held')
  assert.equal(shownRunState({ status: 'waiting', wait: { kind: 'time', at: 1 } }), 'running')
  assert.equal(shownRunState({ status: 'waiting', wait: { kind: 'decision', question: 'q', options: [] } }), 'waiting')
  assert.equal(shownRunState({ status: 'failed', paused: p }), 'failed', 'an ended run is never shown paused')
  assert.equal(shownRunState({ status: 'queued' }), 'queued')
})

test('pausedHeld: only while the run waits on its pause', () => {
  assert.equal(pausedHeld({ status: 'waiting', wait: { kind: 'paused' } }), true)
  assert.equal(pausedHeld({ status: 'running', paused: { by: 'desktop', at: 1 } }), false)
  assert.equal(pausedHeld({ status: 'waiting', wait: { kind: 'decision', question: 'q', options: [] } }), false)
  assert.equal(pausedHeld({ status: 'cancelled', wait: { kind: 'paused' } }), false)
})

test('actorText: you from a client, the agent by its session over MCP', () => {
  assert.equal(actorText('desktop'), 'you')
  assert.equal(actorText('phone'), 'you')
  assert.equal(actorText('mcp', { sessionTitle: 'Reviewer' }), 'Reviewer (agent)')
  assert.equal(actorText('mcp', {}), 'an agent')
  assert.equal(actorText('mcp'), 'an agent')
})

test('pausedText: pausing while the step finishes, paused once held; who and when; null otherwise', () => {
  const t = (ms) => `t${ms}`
  assert.equal(pausedText({ status: 'running' }, t), null)
  assert.equal(pausedText({ status: 'running', paused: { by: 'desktop', at: 5 } }, t), 'Pausing after this step (paused by you at t5)')
  assert.equal(
    pausedText({ status: 'waiting', wait: { kind: 'decision', question: 'q', options: [] }, paused: { by: 'web', at: 5 } }, t),
    'Pausing after this step (paused by you at t5)'
  )
  assert.equal(pausedText({ status: 'waiting', wait: { kind: 'paused' }, paused: { by: 'phone', at: 7 } }, t), 'Paused by you at t7')
  assert.equal(pausedText({ status: 'waiting', wait: { kind: 'paused' }, paused: { by: 'mcp', at: 7, agent: { sessionTitle: 'Reviewer' } } }, t), 'Paused by Reviewer (agent) at t7')
  assert.equal(pausedText({ status: 'waiting', wait: { kind: 'paused' }, paused: { by: 'mcp', at: 7, agent: {} } }, t), 'Paused by an agent at t7')
  assert.equal(pausedText({ status: 'cancelled', paused: { by: 'desktop', at: 5 } }, t), null, 'an ended run')
})

test('manualText: what was done to a step by hand, and by whom', () => {
  assert.equal(manualText({ action: 'complete', by: 'desktop', at: 1 }), 'Marked complete by you')
  assert.equal(manualText({ action: 'fail', by: 'web', at: 1 }), 'Marked failed by you')
  assert.equal(manualText({ action: 'retry', by: 'mcp', at: 1, agent: {} }), 'Retried by an agent')
  assert.equal(manualText({ action: 'runFrom', by: 'mcp', at: 1, agent: { sessionTitle: 'Fixer' } }), 'Ran again from here by Fixer (agent)')
  assert.equal(manualText({ action: 'skip', by: 'desktop', at: 1 }), 'skip by you', "a newer server's action as it is")
})

import { summaryRunState } from '../src/shared/workflows/runs.ts'

test("summaryRunState: a summary's status as it is (already shown), or paused while an active run is paused", () => {
  assert.equal(summaryRunState({ status: 'waiting' }), 'waiting', 'a summary has no wait: its status is already the shown one')
  assert.equal(summaryRunState({ status: 'running' }), 'running')
  assert.equal(summaryRunState({ status: 'running', paused: true }), 'paused')
  assert.equal(summaryRunState({ status: 'waiting', paused: true }), 'paused')
  assert.equal(summaryRunState({ status: 'failed', paused: true }), 'failed', 'an ended run is never shown paused')
})

// ── H3: the run-handling helpers live in src/shared/workflows/handling.ts (the phone imports them) ──
import * as handling from '../src/shared/workflows/handling.ts'
import * as rendererRuns from '../src/renderer/src/workflowRuns.ts'

test('handling.ts: one copy; the desktop re-exports it', () => {
  for (const name of ['RUN_STATUS_WORDS', 'RUN_STATE_WORDS', 'runFollowKey', 'runsListKey', 'runStepLabel', 'stepRecordOpen', 'stepActions', 'completePorts', 'stepAskText', 'STEP_ASK_WORDS', 'stepAskOffered']) {
    assert.equal(rendererRuns[name], handling[name], name)
  }
})

test('stepPasses / stepLabels: a loop pass counts live records only; a set-aside record has none', () => {
  const r = (nodeId, kind, extra = {}) => ({ nodeId, kind, status: 'succeeded', startedAt: 1, ...extra })
  const steps = [
    r('t', 'trigger.manual'),
    r('w', 'logic.wait'),
    r('w', 'logic.wait', { status: 'cancelled', setAside: true }),
    r('w', 'logic.wait'),
    r('x', 'no.such.kind')
  ]
  assert.deepEqual(handling.stepPasses(steps), [null, 1, null, 2, null])
  assert.deepEqual(handling.stepLabels(steps), ['Run by hand', 'Wait · pass 1', 'Wait', 'Wait · pass 2', 'no.such.kind'])
  // One live record and one set aside: no pass at all
  assert.deepEqual(handling.stepLabels([r('w', 'logic.wait', { setAside: true }), r('w', 'logic.wait')]), ['Wait', 'Wait'])
  assert.equal(handling.nodeKindLabel('action.shell'), 'Run command')
})

test("sendHold / holdLeft: held until the shown run is as new as the answer, at most SEND_HOLD_MS after the server's answer", () => {
  const hold = handling.sendHold({ updatedAt: 500 }, 1_000)
  assert.deepEqual(hold, { until: 500, deadline: 1_000 + handling.SEND_HOLD_MS })
  assert.equal(handling.SEND_HOLD_MS, 10_000)
  assert.equal(handling.holdLeft(hold, 4_000), 7_000)
  assert.equal(handling.holdLeft(hold, 99_000), 0, 'past the deadline')
})

test('runStepText: the step a run is on; held paused, "next: …" when it knows its next step, else nothing', () => {
  const snapshot = { inputs: [], edges: [], nodes: [{ id: 'a', kind: 'logic.wait', position: { x: 0, y: 0 }, config: {} }, { id: 'b', kind: 'action.shell', position: { x: 0, y: 0 }, config: {} }] }
  const r = (nodeId, kind, status, extra = {}) => ({ nodeId, kind, status, startedAt: 1, ...extra })
  const going = { status: 'running', snapshot, steps: [r('a', 'logic.wait', 'running')] }
  assert.equal(handling.runStepText(going), 'Wait')
  const held = { status: 'waiting', wait: { kind: 'paused' }, paused: { by: 'desktop', at: 1 }, snapshot, steps: [r('a', 'logic.wait', 'succeeded', { port: 'next' })] }
  assert.equal(handling.runStepText(held), null, 'held with no next step known: no step')
  const retried = { ...held, steps: [r('b', 'action.shell', 'cancelled', { setAside: true })], startAt: { nodeId: 'b' } }
  assert.equal(handling.runStepText(retried), 'next: Run command')
  // Pausing (its step still finishing): the step it is on, as before
  assert.equal(handling.runStepText({ ...going, paused: { by: 'desktop', at: 1 } }), 'Wait')
})
