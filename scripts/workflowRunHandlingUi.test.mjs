// scripts/workflowRunHandlingUi.test.mjs — run handling on the desktop and web (H2): the Runs mode's step rows, step
// actions and their questions, and paused runs in lists (src/renderer/src/workflowRuns.ts, workflowLayout.ts,
// workflows.ts, sidebarRow.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { RUN_STATE_WORDS, completePorts, stepActions, stepAskText, stepRecordOpen, stepRows } from '../src/renderer/src/workflowRuns.ts'

const rec = (nodeId, kind, status, extra = {}) => ({ nodeId, kind, status, startedAt: 1, ...extra })
const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })

test('RUN_STATE_WORDS: the run words, and Paused', () => {
  assert.equal(RUN_STATE_WORDS.paused, 'Paused')
  assert.equal(RUN_STATE_WORDS.waiting, 'Waiting')
})

test('stepRows: a set-aside record is tagged and left out of the passes; a record acted on by hand says so', () => {
  const steps = [
    rec('trigger', 'trigger.manual', 'succeeded', { port: 'next' }),
    rec('w', 'logic.wait', 'succeeded', { port: 'next' }),
    rec('w', 'logic.wait', 'cancelled', { setAside: true, manual: { action: 'retry', by: 'desktop', at: 5 } }),
    rec('w', 'logic.wait', 'succeeded', { port: 'next', manual: { action: 'complete', by: 'mcp', at: 6, agent: { sessionTitle: 'Reviewer' } } })
  ]
  const rows = stepRows({ steps })
  assert.deepEqual(rows.map((r) => [r.label, r.setAside === true, r.manual ?? null]), [
    ['Run by hand', false, null],
    ['Wait · pass 1', false, null],
    ['Wait', true, 'Retried by you'],
    ['Wait · pass 2', false, 'Marked complete by Reviewer (agent)']
  ])
  assert.equal('setAside' in rows[0], false, 'a live record carries no flag')
  // Retried once, never looped: the live record is the step's only pass
  const retried = stepRows({ steps: [steps[0], rec('w', 'logic.wait', 'cancelled', { setAside: true }), rec('w', 'logic.wait', 'running')] })
  assert.deepEqual(retried.map((r) => r.label), ['Run by hand', 'Wait', 'Wait'])
})

test('stepRecordOpen: a set-aside record starts folded unless its card is picked', () => {
  assert.equal(stepRecordOpen('cancelled', false, false, true), false)
  assert.equal(stepRecordOpen('failed', false, true, true), false, 'even as the last record')
  assert.equal(stepRecordOpen('cancelled', true, false, true), true)
  assert.equal(stepRecordOpen('failed', false, false), true, 'live records as before')
  assert.equal(stepRecordOpen('succeeded', false, true), true)
})

test('stepActions: the current step of an active run that is not held; Run from here on live records of a failed or cancelled run', () => {
  const steps = [rec('trigger', 'trigger.manual', 'succeeded', { port: 'next' }), rec('w', 'logic.wait', 'waiting')]
  assert.deepEqual(stepActions({ status: 'waiting', wait: { kind: 'time', at: 9 }, steps }, 1), { current: true, runFrom: false })
  assert.deepEqual(stepActions({ status: 'waiting', wait: { kind: 'time', at: 9 }, steps }, 0), { current: false, runFrom: false }, 'an earlier record')
  assert.deepEqual(stepActions({ status: 'running', steps, paused: { by: 'desktop', at: 1 } }, 1), { current: true, runFrom: false }, 'pausing: its step is still current')
  const held = [steps[0], rec('w', 'logic.wait', 'cancelled', { setAside: true })]
  assert.deepEqual(stepActions({ status: 'waiting', wait: { kind: 'paused' }, steps: held }, 1), { current: false, runFrom: false }, 'held: no current step')
  const failed = [steps[0], rec('w', 'logic.wait', 'cancelled', { setAside: true }), rec('w', 'logic.wait', 'failed')]
  assert.deepEqual(stepActions({ status: 'failed', steps: failed }, 0), { current: false, runFrom: true })
  assert.deepEqual(stepActions({ status: 'failed', steps: failed }, 1), { current: false, runFrom: false }, 'set aside')
  assert.deepEqual(stepActions({ status: 'cancelled', steps: failed }, 2), { current: false, runFrom: true })
  assert.deepEqual(stepActions({ status: 'succeeded', steps: failed }, 2), { current: false, runFrom: false })
  assert.deepEqual(stepActions({ status: 'queued', steps: [] }, 0), { current: false, runFrom: false })
})

test("completePorts: the node's ways out but error; a Request decision's by its answers' labels, its timeout as Timed out", () => {
  const snapshot = {
    inputs: [],
    edges: [],
    nodes: [
      node('w', 'logic.wait', { minutes: 1 }),
      node('if1', 'logic.if', { condition: 'true' }),
      node('sh', 'action.shell', { command: 'x' }, { onError: 'route' }),
      node('ask', 'decide.request', { question: 'Go?', options: [{ key: 'go', label: ' Go on ' }, { key: 'stop', label: '' }], timeoutMinutes: 5 }),
      node('end', 'logic.end')
    ]
  }
  const run = (nodeId, kind) => ({ snapshot, steps: [rec(nodeId, kind, 'waiting')] })
  assert.deepEqual(completePorts(run('w', 'logic.wait'), 0), [{ port: 'next', label: 'next' }])
  assert.deepEqual(completePorts(run('if1', 'logic.if'), 0).map((p) => p.port), ['true', 'false'])
  assert.deepEqual(completePorts(run('sh', 'action.shell'), 0), [{ port: 'next', label: 'next' }], 'error left out')
  assert.deepEqual(completePorts(run('ask', 'decide.request'), 0), [
    { port: 'go', label: 'Go on' },
    { port: 'stop', label: 'stop' },
    { port: 'timeout', label: 'Timed out' }
  ])
  assert.deepEqual(completePorts(run('end', 'logic.end'), 0), [])
  assert.deepEqual(completePorts(run('gone', 'logic.wait'), 0), [], 'a node not in the snapshot')
  assert.deepEqual(completePorts(run('w', 'logic.wait'), 4), [], 'no such record')
})

test('stepAskText: what each action asks first', () => {
  assert.equal(stepAskText('complete', 'Request decision', 3), 'Mark Request decision complete and go on by:')
  assert.equal(stepAskText('retry', 'Wait', 3), 'Retry Wait? What it is doing stops, and it runs again from the beginning.')
  assert.equal(stepAskText('fail', 'Wait', 3), 'Fail Wait? What it is doing stops, and its On error applies.')
  assert.equal(
    stepAskText('runFrom', 'Run command · pass 2', 3),
    'Runs again from Run command · pass 2 on the saved workflow (version 3). Steps from here on are set aside.'
  )
})

import { runsLabel } from '../src/renderer/src/workflowLayout.ts'
import { RUN_MARK_WORDS, listRowState } from '../src/renderer/src/workflows.ts'
import { rowWorkflowRuns } from '../src/renderer/src/sidebarRow.ts'

const summary = (id, status, over = {}) => ({ id, workflowId: 'a', status, subject: null, by: 'user', startedAt: 1, updatedAt: 1, ...over })

test('runsLabel: paused runs after waiting ones, before running ones', () => {
  assert.equal(runsLabel([{ status: 'running', paused: true }, { status: 'running' }]), 'Runs · 1 paused')
  assert.equal(runsLabel([{ status: 'waiting', paused: true }, { status: 'waiting' }]), 'Runs · 1 waiting')
  assert.equal(runsLabel([{ status: 'waiting', paused: true }]), 'Runs · 1 paused', 'held: not counted as waiting')
  assert.equal(runsLabel([{ status: 'queued' }, { status: 'running', paused: true }]), 'Runs · 1 paused')
  assert.equal(runsLabel([{ status: 'running' }, { status: 'queued' }]), 'Runs · 2 running', 'as before')
})

test('listRowState: a paused run marks the row Paused, after a running or waiting one', () => {
  const wf = {
    id: 'a', name: 'A', enabled: true, version: 1, inputs: [],
    nodes: [{ id: 'trigger', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} }, { id: 'end', kind: 'logic.end', position: { x: 280, y: 0 }, config: {} }],
    edges: [{ id: 'e1', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } }],
    settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1
  }
  assert.equal(RUN_MARK_WORDS.paused, 'Paused')
  assert.deepEqual(listRowState(wf, [summary('r1', 'waiting', { paused: true })]), { mark: 'paused', line: 'Manual · Paused', invalid: false })
  assert.equal(listRowState(wf, [summary('r1', 'running', { paused: true }), summary('r2', 'queued')]).mark, 'paused')
  assert.equal(listRowState(wf, [summary('r1', 'waiting', { paused: true }), summary('r2', 'waiting')]).mark, 'waiting')
  assert.equal(listRowState(wf, [summary('r1', 'running', { paused: true }), summary('r2', 'running')]).mark, 'running')
})

test('rowWorkflowRuns: a paused run on the worktree reads Paused (hover card, worktree strip)', () => {
  const runs = [summary('r1', 'waiting', { paused: true, subject: { repositoryId: 'r', worktreeId: 'wt1' }, test: true })]
  assert.deepEqual(rowWorkflowRuns(runs, [{ id: 'a', name: 'Ship' }], 'wt1'), [{ runId: 'r1', workflowId: 'a', name: 'Ship', status: 'paused', word: 'Paused · test' }])
})

import { runStepLabel } from '../src/renderer/src/workflowRuns.ts'

test('runStepLabel: after a Run from here (the last record set aside), the step the run goes to next (startAt)', () => {
  const snapshot = {
    inputs: [],
    edges: [],
    nodes: [node('a', 'logic.wait', { minutes: 1 }), node('b', 'action.shell', { command: 'x' }), node('c', 'action.shell', { command: 'y' })]
  }
  const steps = [
    rec('a', 'logic.wait', 'succeeded', { port: 'next', setAside: true, manual: { action: 'runFrom', by: 'desktop', at: 5 } }),
    rec('b', 'action.shell', 'succeeded', { port: 'next', setAside: true }),
    rec('c', 'action.shell', 'failed', { setAside: true })
  ]
  assert.equal(runStepLabel({ snapshot, steps, startAt: { nodeId: 'a' } }), 'Wait')
  // A retried step whose new record isn't made yet: its next pass
  const retried = [rec('a', 'logic.wait', 'succeeded', { port: 'next' }), rec('a', 'logic.wait', 'cancelled', { setAside: true })]
  assert.equal(runStepLabel({ snapshot, steps: retried, startAt: { nodeId: 'a' } }), 'Wait · pass 2')
  assert.equal(runStepLabel({ snapshot, steps: [rec('c', 'action.shell', 'failed', { setAside: true })], startAt: { nodeId: 'gone' } }), 'gone', 'a node the snapshot lacks')
  assert.equal(runStepLabel({ snapshot, steps }), 'Run command', 'no startAt: the last record as before')
})

import { runsListKey } from '../src/renderer/src/workflowRuns.ts'

test('runsListKey: pausing or resuming an active run refetches the runs list (its row reads Paused)', () => {
  const going = [summary('r1', 'waiting')]
  const paused = [summary('r1', 'waiting', { paused: true })]
  assert.notEqual(runsListKey('a', undefined, going), runsListKey('a', undefined, paused))
  assert.equal(runsListKey('a', undefined, going), runsListKey('a', undefined, [summary('r1', 'waiting', { updatedAt: 9 })]), 'other changes still do not')
})

import { STEP_ASK_WORDS, stepAskOffered } from '../src/renderer/src/workflowRuns.ts'

test('stepAskOffered: an open question goes once its action is no longer offered (the run moved on)', () => {
  assert.equal(stepAskOffered({ current: true, runFrom: false }, 'complete'), true)
  assert.equal(stepAskOffered({ current: true, runFrom: false }, 'retry'), true)
  assert.equal(stepAskOffered({ current: true, runFrom: false }, 'fail'), true)
  assert.equal(stepAskOffered({ current: true, runFrom: false }, 'runFrom'), false)
  assert.equal(stepAskOffered({ current: false, runFrom: true }, 'runFrom'), true)
  assert.equal(stepAskOffered({ current: false, runFrom: true }, 'retry'), false)
  assert.equal(stepAskOffered({ current: false, runFrom: false }, 'complete'), false)
})

test('STEP_ASK_WORDS: each action by name (its confirm button, the question group)', () => {
  assert.deepEqual(STEP_ASK_WORDS, { complete: 'Mark complete', retry: 'Retry step', fail: 'Fail step', runFrom: 'Run from here' })
})

import { refocusTarget } from '../src/renderer/src/stepFocus.ts'

test('refocusTarget: after a send, the ⋯ if it is still there, else Pause, else the run view; never when the user moved on', () => {
  const el = (over = {}) => ({ isConnected: true, disabled: false, ...over })
  const body = el()
  const more = el()
  const pause = el()
  const view = el()
  const sentFrom = el()
  const gone = el({ isConnected: false })
  // The focus was lost to <body> (the button that sent is gone): the first live candidate
  assert.equal(refocusTarget({ active: body, body, sentFrom, candidates: [more, pause, view] }), more)
  assert.equal(refocusTarget({ active: body, body, sentFrom, candidates: [gone, pause, view] }), pause, '⋯ gone')
  assert.equal(refocusTarget({ active: body, body, sentFrom, candidates: [null, el({ disabled: true }), view] }), view, 'Pause held')
  assert.equal(refocusTarget({ active: null, body, sentFrom, candidates: [null, null, view] }), view)
  // Still on what sent it, or on an element since removed: as lost
  assert.equal(refocusTarget({ active: sentFrom, body, sentFrom, candidates: [more] }), more)
  assert.equal(refocusTarget({ active: gone, body, sentFrom, candidates: [more] }), more)
  // The user moved the focus elsewhere since the send: left alone
  assert.equal(refocusTarget({ active: el(), body, sentFrom, candidates: [more, pause, view] }), null)
  assert.equal(refocusTarget({ active: body, body, sentFrom, candidates: [null, null, null] }), null)
  // A refusal: the question is still open, the focus still on its confirm button (what sent it). The question's Back
  // comes first among the candidates (StepActions), so the focus stays inside the question, not on the ⋯
  const back = el()
  assert.equal(refocusTarget({ active: sentFrom, body, sentFrom, candidates: [back, more, pause, view] }), back)
  assert.equal(refocusTarget({ active: body, body, sentFrom, candidates: [back, more, pause, view] }), back, 'confirm disabled while sending: lost')
  // The question closed (a success): no Back, so the ⋯
  assert.equal(refocusTarget({ active: body, body, sentFrom, candidates: [null, more, pause, view] }), more)
})
