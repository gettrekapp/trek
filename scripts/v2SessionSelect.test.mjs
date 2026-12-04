// scripts/v2SessionSelect.test.mjs — main asking a server window to show a session, and what it reports in view.
import test from 'node:test'
import assert from 'node:assert/strict'
import { QUIET_REVEAL_MS, quietReveals, sameIds, selectStep, sessionsInView, viewReporter } from '../src/renderer/src/v2/sessionSelect.ts'

const select = { projectId: 'p1', sessionId: 's1', worktreeId: 'w1' }
const view = (more = {}) => ({
  here: { serverEntryId: 'box', projectId: 'p1' },
  projected: true,
  terminals: { s1: { worktreeId: 'r1:w1' } },
  legacyByWorktree: { w1: 'r1:w1' },
  ...more
})

test('a select waits while the window boots, then reveals the tab', () => {
  assert.deepEqual(selectStep(select, view({ here: null })), { wait: true }, 'serverWindow not set yet')
  assert.deepEqual(selectStep(select, view({ projected: false })), { wait: true }, 'no snapshot yet')
  assert.deepEqual(selectStep(select, view({ terminals: {}, legacyByWorktree: {} })), { wait: true }, 'the session is not in yet')
  assert.deepEqual(selectStep(select, view()), { reveal: 's1' })
})

test('a session with no tab selects its worktree; another project drops the select', () => {
  assert.deepEqual(selectStep(select, view({ terminals: {} })), { worktree: 'r1:w1' })
  assert.deepEqual(selectStep({ ...select, worktreeId: null }, view({ terminals: {} })), { wait: true }, 'a Global session waits for its tab')
  assert.deepEqual(selectStep(select, view({ here: { serverEntryId: 'box', projectId: 'p2' } })), { drop: true })
})

test('a reveal-only select (ui.focus) reveals the tab quietly: the step says no focus', () => {
  const quiet = { revealOnly: true }
  assert.deepEqual(selectStep(select, view(), quiet), { reveal: 's1', quiet: true })
  // A notification click's step carries no such mark: its tab takes focus, as before.
  assert.deepEqual(selectStep(select, view(), {}), { reveal: 's1' })
  assert.deepEqual(selectStep(select, view(), { revealOnly: false }), { reveal: 's1' })
  // It waits, drops and falls back to the worktree as any select does.
  assert.deepEqual(selectStep(select, view({ projected: false }), quiet), { wait: true })
  assert.deepEqual(selectStep(select, view({ terminals: {} }), quiet), { worktree: 'r1:w1' })
  assert.deepEqual(selectStep(select, view({ here: { serverEntryId: 'box', projectId: 'p2' } }), quiet), { drop: true })
})

test('a quietly revealed tab is quiet for a short while, and only that tab', () => {
  let clock = 5000
  const reveals = quietReveals(() => clock)
  assert.equal(reveals.quiet('s1'), false)
  reveals.mark('s1')
  assert.equal(reveals.quiet('s1'), true)
  assert.equal(reveals.quiet('s1'), true, 'asked twice (a pane shown twice) it is still quiet')
  assert.equal(reveals.quiet('s2'), false)
  clock += QUIET_REVEAL_MS
  assert.equal(reveals.quiet('s1'), true)
  clock += 1
  assert.equal(reveals.quiet('s1'), false, 'later shows of the tab take focus again')
  // A newer quiet reveal replaces the older one.
  reveals.mark('s1')
  reveals.mark('s2')
  assert.deepEqual([reveals.quiet('s1'), reveals.quiet('s2')], [false, true])
  // The user choosing the tab themselves ends it.
  reveals.clear('s1')
  assert.equal(reveals.quiet('s2'), true)
  reveals.clear('s2')
  assert.equal(reveals.quiet('s2'), false)
})

const state = (more = {}) => ({
  serverWindow: { serverEntryId: 'box', projectId: 'p1' },
  terminals: { s1: { worktreeId: 'r1:w1' }, g1: { worktreeId: '__global__' } },
  activeTerminal: { 'r1:w1': 's1', __global__: 'g1' },
  activeWorktreeId: 'r1:w1',
  globalPanelOpen: false,
  globalView: 'sessions',
  projectPage: null,
  automationChosen: null,
  project: { automations: [{ id: 'a', enabled: true }] },
  ...more
})

test("in view: the selected worktree's tab, and the open Global panel's", () => {
  assert.deepEqual(sessionsInView(state()), ['s1'])
  assert.deepEqual(sessionsInView(state({ globalPanelOpen: true })), ['s1', 'g1'])
  assert.deepEqual(sessionsInView(state({ globalPanelOpen: true, globalView: 'bot' })), ['s1'])
  // A run tab is not the drawer's: it is in view as the Automations page's console.
  const run = { terminals: { s1: { worktreeId: 'r1:w1' }, g1: { worktreeId: '__global__', context: { kind: 'automation', automationId: 'a' } } } }
  assert.deepEqual(sessionsInView(state({ ...run, globalPanelOpen: true })), ['s1'])
  assert.deepEqual(sessionsInView(state({ ...run, projectPage: 'automations' })), ['s1', 'g1'])
  assert.deepEqual(sessionsInView(state({ ...run, projectPage: 'automations', automationChosen: 'gone' })), ['s1', 'g1'], "the list's first")
  assert.deepEqual(sessionsInView(state({ ...run, projectPage: 'settings' })), ['s1'])
  assert.deepEqual(sessionsInView(state({ projectPage: 'automations' })), ['s1'], 'no run tab: no console')
  // The worktree's tab, the drawer's and the console, all three (main keeps three).
  const three = { terminals: { ...run.terminals, g2: { worktreeId: '__global__' } }, activeTerminal: { 'r1:w1': 's1', __global__: 'g2' } }
  assert.deepEqual(sessionsInView(state({ ...three, globalPanelOpen: true, projectPage: 'automations' })), ['s1', 'g2', 'g1'])
  assert.deepEqual(sessionsInView(state({ ...run, projectPage: 'automations', automationEditing: true })), ['s1'], 'the editor holds the detail')
  assert.deepEqual(sessionsInView(state({ activeWorktreeId: null })), [])
  assert.deepEqual(sessionsInView(state({ serverWindow: null, globalPanelOpen: true })), [], 'a file window reports none')
  assert.equal(sameIds(['a', 'b'], ['a', 'b']), true)
  assert.equal(sameIds(['a'], ['a', 'b']), false)
})

test('the view is reported the first time, even empty, then only when it changes', () => {
  const sent = []
  const report = viewReporter((ids) => sent.push(ids))
  report([])
  report([])
  report(['s1'])
  report(['s1'])
  report([])
  assert.deepEqual(sent, [[], ['s1'], []], 'a reloaded window clears what main kept from before')
})

test("a workflow decision's select opens its run once the window shows the project; the open run is reported in view", () => {
  const wfSelect = { projectId: 'p1', sessionId: '', worktreeId: null, workflowRun: { workflowId: 'w1', runId: 'r1' } }
  assert.deepEqual(selectStep(wfSelect, view({ here: null })), { wait: true })
  assert.deepEqual(selectStep(wfSelect, view({ projected: false })), { wait: true })
  assert.deepEqual(selectStep(wfSelect, view()), { workflow: { workflowId: 'w1', runId: 'r1' } })
  assert.deepEqual(selectStep(wfSelect, view(), { revealOnly: true }), { workflow: { workflowId: 'w1', runId: 'r1' } })
  assert.deepEqual(selectStep(wfSelect, view({ here: { serverEntryId: 'box', projectId: 'p2' } })), { drop: true })
  assert.deepEqual(sessionsInView(state({ workflowRunInView: 'r1' })), ['s1', 'run:r1'])
  assert.deepEqual(sessionsInView(state({ workflowRunInView: null })), ['s1'])
  assert.deepEqual(sessionsInView(state({ serverWindow: null, workflowRunInView: 'r1' })), [], 'a file window reports none')
})
