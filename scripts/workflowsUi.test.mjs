// scripts/workflowsUi.test.mjs — the Workflows page's pure helpers (src/renderer/src/workflows.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  allowsNoWorktree,
  branchChoices,
  canAddInput,
  changesNothing,
  checkInputRows,
  DECIDE_PROVIDER_OPTIONS,
  deleteErrorText,
  draftFromWorkflow,
  duplicateDraft,
  initialRunForm,
  initialWorktree,
  inputsFormError,
  inputRowsFrom,
  inputsFromRows,
  isInvalid,
  listRowState,
  nameError,
  newInputRow,
  pickSelection,
  WORKFLOW_GONE,
  syncRowIds,
  timeZoneChoices,
  nodeSummary,
  newWorkflowDraft,
  parseOptions,
  PR_EVENT_LABEL,
  prEventsOf,
  prEventChoices,
  problemsOf,
  runBlocked,
  runErrorText,
  runInputsFrom,
  runWorktreeChoices,
  saveErrorText,
  saveNotice,
  schedulePin,
  settingsSave,
  sortWorkflows,
  startedByText,
  triggerDetailText,
  triggerSummary,
  withSettings,
  workflowSave,
  workflowsForTask,
  workflowsForWorktree,
  canRunWorkflowsOn,
  worktreeRunAction,
  SAMPLE_TASK_ID,
  nextRunText,
  pinnedWorktree,
  runSubjectMode,
  scheduleTimeZone,
  slotFromText,
  slotText,
  statusSelect,
  statusesAsk,
  TICKET_STATUS_HINT,
  statusChecks,
  TICKET_TRIGGER_NOTE,
  ticketTestChoices,
  ticketTriggerNames,
  ticketTriggerNamesWith,
  testEventFrom,
  testFormFrom,
  testTaskPicked,
  triggerProblemText,
  withTestEvent,
  customTagsToggled,
  quickButtonChoices,
  quickButtonFromChanged,
  quickButtonInputs,
  quickButtonInputsWith,
  quickButtonPicked,
  quickButtonWhereChanged,
  quickButtonWhereOf,
  searchProviderChoices,
  searchProviderSelect,
  ticketAnyStatusesWith,
  ticketAnyTestChoices,
  ticketSearchProblem,
  ticketScopeChanged,
  sessionTypePicked
} from '../src/renderer/src/workflows.ts'
import { localTimeZone, setConfig } from '../src/renderer/src/workflowGraph.ts'
import { PR_TRIGGER_EVENTS } from '../src/shared/model/workflows.ts'
import { checkTestTrigger, sampleTrigger, validateWorkflow, workflowRefsOf } from '../src/shared/workflows/validate.ts'

const trigger = (config = {}) => ({ id: 'trigger', kind: 'trigger.manual', position: { x: 0, y: 0 }, config })
const end = () => ({ id: 'end', kind: 'logic.end', position: { x: 280, y: 0 }, config: {} })
const toEnd = () => ({ id: 'e1', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } })
const wf = (id, over = {}) => ({ id, name: id.toUpperCase(), enabled: true, version: 1, inputs: [], nodes: [trigger(), end()], edges: [toEnd()], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1, ...over })
// The trigger's next is not connected: an error, so the server stores it off
const broken = (id, over = {}) => wf(id, { enabled: false, edges: [], ...over })
const run = (id, workflowId, status, over = {}) => ({ id, workflowId, status, subject: null, by: 'user', startedAt: 1, updatedAt: 1, ...over })

test('problemsOf: the shared check, cached per workflow object; isInvalid on errors only', () => {
  const w = broken('a')
  const first = problemsOf(w)
  assert.equal(first[0].message, "next isn't connected: connect it to the next step or to End")
  assert.equal(problemsOf(w), first, 'the same array for the same object')
  assert.equal(isInvalid(w), true)
  assert.equal(isInvalid(wf('b')), false)
  const loose = wf('c', { nodes: [trigger(), end(), { id: 'w', kind: 'logic.wait', position: { x: 0, y: 0 }, config: { minutes: 5 } }] })
  assert.equal(isInvalid(loose), false, 'a step the trigger cannot reach is a warning')
  assert.equal(problemsOf(loose).some((p) => p.severity === 'warning'), true)
})

test('sortWorkflows: by name, any case, then id; none is an empty list', () => {
  assert.deepEqual(sortWorkflows([wf('b', { name: 'beta' }), wf('a', { name: 'Alpha' }), wf('c', { name: 'alpha' })]).map((w) => w.id), ['a', 'c', 'b'])
  assert.deepEqual(sortWorkflows(undefined), [])
})

test('triggerSummary and allowsNoWorktree read the trigger', () => {
  assert.equal(triggerSummary(wf('a')), 'Manual')
  assert.equal(triggerSummary({ nodes: [end()] }), 'No trigger')
  assert.equal(allowsNoWorktree(wf('a')), false)
  assert.equal(allowsNoWorktree(wf('a', { nodes: [trigger({ allowNoWorktree: true }), end()] })), true)
  const schedule = { ...trigger({ cron: '0 9 * * 1-5', timeZone: 'UTC' }), kind: 'trigger.schedule' }
  assert.equal(triggerSummary(wf('s', { nodes: [schedule, end()] })), 'Weekdays at 09:00')
  assert.equal(triggerSummary(wf('p', { nodes: [{ ...trigger({ events: ['merged'] }), kind: 'trigger.pr' }, end()] })), 'PR: merged')
})

test("listRowState: an active run's state first (running, waiting, queued), else the last run's, else never; Off when off and idle", () => {
  const last = run('r0', 'a', 'failed')
  assert.deepEqual(listRowState(wf('a'), undefined), { mark: 'never', line: 'Manual · Not run yet', invalid: false })
  assert.deepEqual(listRowState(wf('a', { lastRun: last }), []), { mark: 'failed', line: 'Manual · Last run failed', invalid: false })
  assert.equal(listRowState(wf('a', { lastRun: last }), [run('r1', 'a', 'queued'), run('r2', 'a', 'waiting')]).mark, 'waiting')
  assert.equal(listRowState(wf('a'), [run('r1', 'a', 'queued'), run('r2', 'a', 'running')]).mark, 'running')
  assert.equal(listRowState(wf('a'), [run('r1', 'other', 'running')]).mark, 'never', "another workflow's run")
  assert.deepEqual(listRowState(broken('a'), []), { mark: 'never', line: 'Manual · Off', invalid: true })
  assert.equal(listRowState(wf('a', { enabled: false }), [run('r1', 'a', 'running')]).line, 'Manual · Running now', 'a run still going on a workflow turned off')
})

test('runBlocked and workflowsForWorktree: only enabled workflows without errors run, and only on a branch', () => {
  assert.equal(runBlocked(wf('a')), null)
  assert.equal(runBlocked(wf('a', { enabled: false })), 'Turn it on to run it')
  assert.equal(runBlocked(broken('a')), 'Fix the problems to run it')
  const list = [wf('b'), broken('a'), wf('c', { enabled: false }), wf('d', { name: 'A first' })]
  assert.deepEqual(workflowsForWorktree(list, { branch: 'feat' }).map((w) => w.id), ['d', 'b'])
  assert.deepEqual(workflowsForWorktree(list, {}), [], 'a detached worktree: the server refuses it')
  assert.deepEqual(workflowsForWorktree(undefined, { branch: 'feat' }), [])
})

test('workflowsForWorktree: only Run by hand workflows (an event trigger could only run a test there)', () => {
  const onTask = wf('t', { nodes: [{ id: 'trigger', kind: 'trigger.task', position: { x: 0, y: 0 }, config: {} }, end()] })
  assert.equal(runBlocked(onTask), null)
  assert.deepEqual(workflowsForWorktree([onTask, wf('m')], { branch: 'feat' }).map((w) => w.id), ['m'])
})

test('worktreeRunAction: no inputs starts now, any input opens the Run dialog', () => {
  assert.equal(worktreeRunAction(wf('a')), 'start')
  assert.equal(worktreeRunAction(wf('b', { inputs: [{ key: 'n', label: 'N', type: 'string', required: false }] })), 'dialog')
})

test('newWorkflowDraft: a Manual trigger straight into End, named, off until turned on, with no problems', () => {
  const d = newWorkflowDraft()
  assert.equal(d.name, 'New workflow')
  assert.equal(d.enabled, false)
  assert.equal('id' in d, false)
  assert.deepEqual(d.nodes.map((n) => n.kind), ['trigger.manual', 'logic.end'])
  assert.deepEqual(validateWorkflow(d), [])
  assert.notEqual(newWorkflowDraft().nodes, d.nodes, 'a fresh draft each time')
})

test('draftFromWorkflow keeps what a save takes and drops the server fields; a deep copy', () => {
  const w = wf('a', { description: 'Ship it', version: 4, lastRun: run('r', 'a', 'succeeded') })
  const d = draftFromWorkflow(w)
  assert.deepEqual(Object.keys(d).sort(), ['description', 'edges', 'enabled', 'id', 'inputs', 'name', 'nodes', 'settings'])
  d.nodes[0].config.x = 1
  assert.equal('x' in w.nodes[0].config, false)
  assert.equal('description' in draftFromWorkflow(wf('b')), false)
})

test('duplicateDraft: no id, " copy" (then " copy 2"), off, the same steps', () => {
  const w = wf('a', { name: 'Ship' })
  const d = duplicateDraft(w, ['Ship'])
  assert.equal('id' in d, false)
  assert.deepEqual([d.name, d.enabled], ['Ship copy', false])
  assert.deepEqual(d.nodes, w.nodes)
  assert.equal(duplicateDraft(w, ['Ship', 'Ship copy']).name, 'Ship copy 2')
  assert.equal(duplicateDraft(wf('b', { name: 'x'.repeat(80) }), []).name.length, 80)
})

test('withSettings: the stored workflow with the patch; allowNoWorktree goes on the trigger', () => {
  const w = wf('a', { description: 'Old' })
  assert.equal(withSettings(w, { name: '  Ship  ' }).name, 'Ship')
  assert.equal('description' in withSettings(w, { description: '  ' }), false, 'blank clears it')
  assert.equal(withSettings(w, { description: ' New ' }).description, 'New')
  assert.equal(withSettings(w, { concurrency: 'queue' }).settings.concurrency, 'queue')
  assert.equal(withSettings(w, { enabled: false }).enabled, false)
  const on = withSettings(w, { allowNoWorktree: true })
  assert.deepEqual(on.nodes[0].config, { allowNoWorktree: true })
  assert.deepEqual(on.nodes[1], w.nodes[1], 'other steps untouched')
  const off = withSettings(wf('b', { nodes: [trigger({ allowNoWorktree: true, keep: 1 }), end()] }), { allowNoWorktree: false })
  assert.deepEqual(off.nodes[0].config, { keep: 1 })
  const inputs = [{ key: 'n', label: 'N', type: 'number', required: false }]
  assert.deepEqual(withSettings(w, { inputs }).inputs, inputs)
  assert.equal(withSettings(w, {}).id, 'a')
})

test('settingsSave and workflowSave: the draft with the version it was made from, for expectedVersion', () => {
  const w = wf('a', { version: 7 })
  const s = settingsSave(w, { name: 'Ship' })
  assert.equal(s.expectedVersion, 7)
  assert.equal(s.draft.name, 'Ship')
  assert.deepEqual(workflowSave(w), { draft: draftFromWorkflow(w), expectedVersion: 7 })
})

test('changesNothing: a patch that leaves the stored workflow as it is is never sent', () => {
  const w = wf('a', { description: 'Old' })
  assert.equal(changesNothing(w, {}), true)
  assert.equal(changesNothing(w, { name: ' A ', description: 'Old ', enabled: true, concurrency: 'skip', allowNoWorktree: false }), true)
  assert.equal(changesNothing(w, { name: 'B' }), false)
  assert.equal(changesNothing(w, { allowNoWorktree: true }), false)
  assert.equal(changesNothing(w, { inputs: [{ key: 'n', label: 'N', type: 'number', required: false }] }), false)
})

test('saveNotice: a save whose problems keep it off says so', () => {
  const err = [{ severity: 'error', message: 'x' }]
  const warn = [{ severity: 'warning', message: 'x' }]
  assert.equal(saveNotice(wf('a', { enabled: false }), { enabled: true }, err), 'Saved, but it stays off: fix the problems to enable it (x)')
  assert.equal(saveNotice(wf('a'), { inputs: [] }, err), 'Saved. It has problems now, so it was turned off (x)')
  assert.equal(saveNotice(wf('a', { enabled: false }), { name: 'x' }, err), null, 'it was off already')
  assert.equal(saveNotice(wf('a'), { enabled: true }, warn), null)
})

test('saveNotice: names the first error, with its step, so a problem the editor did not show is clear', () => {
  const problems = [
    { severity: 'warning', nodeId: 'c', field: 'add', message: "a tag isn't in this project any more (gone)" },
    { severity: 'error', nodeId: 'q', field: 'buttonId', message: "that quick button isn't in this project" },
    { severity: 'error', nodeId: 'a', field: 'sessionTypeId', message: "that session type isn't in this project" }
  ]
  assert.equal(saveNotice(wf('a', { enabled: false }), { enabled: true }, problems), "Saved, but it stays off: fix the problems to enable it (q: that quick button isn't in this project, and 1 more)")
  assert.equal(saveNotice(wf('a'), { inputs: [] }, problems.slice(0, 2)), "Saved. It has problems now, so it was turned off (q: that quick button isn't in this project)")
  assert.equal(saveNotice(wf('a'), { inputs: [] }, [{ severity: 'error', message: 'A workflow needs a trigger' }]), 'Saved. It has problems now, so it was turned off (A workflow needs a trigger)')
})

test('error texts: CONFLICT has its own words; anything else is the usual text (undefined)', () => {
  const conflict = Object.assign(new Error('busy'), { code: 'CONFLICT' })
  assert.equal(deleteErrorText(conflict), 'A run of it is still going: cancel the run first')
  assert.match(runErrorText(conflict), /already running there/)
  assert.equal(saveErrorText(conflict), 'It was changed elsewhere meanwhile: edit it again to save yours')
  assert.equal(deleteErrorText(new Error('x')), undefined)
  assert.equal(saveErrorText(new Error('x')), undefined)
  assert.equal(runErrorText(Object.assign(new Error('x'), { code: 'BAD_REQUEST' })), undefined)
})

test('nameError', () => {
  assert.equal(nameError('  '), 'A workflow needs a name')
  assert.equal(nameError('x'.repeat(81)), 'At most 80 characters')
  assert.equal(nameError(' Ship '), null)
})

test('input rows: to and from the stored inputs; choices as typed text', () => {
  const inputs = [{ key: 'ticket', label: 'Ticket', type: 'string', required: true }, { key: 'size', label: 'Size', type: 'enum', options: ['S', 'M'], required: false }]
  const rows = inputRowsFrom(inputs)
  assert.equal(rows[1].optionsText, 'S, M')
  assert.deepEqual(inputsFromRows(rows), inputs)
  assert.deepEqual(inputsFromRows([{ key: ' n ', label: ' N ', type: 'number', required: false, optionsText: 'left over' }]), [{ key: 'n', label: 'N', type: 'number', required: false }])
  assert.deepEqual(parseOptions(' a, ,b ,'), ['a', 'b'])
})

test('checkInputRows: what the server would refuse, per row', () => {
  const row = (over = {}) => ({ key: 'a', label: 'A', type: 'string', required: false, optionsText: '', ...over })
  assert.deepEqual(checkInputRows([row(), row({ key: 'b' })]), [null, null])
  assert.match(checkInputRows([row({ key: 'Bad' })])[0], /^Key: a lowercase letter/)
  assert.deepEqual(checkInputRows([row(), row()]), [null, 'Key a is used twice'])
  assert.equal(checkInputRows([row({ label: ' ' })])[0], 'Label: 1–80 characters')
  assert.match(checkInputRows([row({ type: 'enum', optionsText: '' })])[0], /^Choices/)
  assert.match(checkInputRows([row({ type: 'enum', optionsText: 'x, x' })])[0], /^Choices/)
  assert.equal(checkInputRows([row({ type: 'enum', optionsText: 'x, y' })])[0], null)
})

test('newInputRow: the next free inputN', () => {
  assert.deepEqual(newInputRow([]), { key: 'input1', label: 'Input 1', type: 'string', required: false, optionsText: '' })
  assert.equal(newInputRow([{ key: 'input2', label: 'x', type: 'string', required: false, optionsText: '' }]).key, 'input3')
})

test('runInputsFrom: real JSON types, empty not sent, required and type errors in the server words with the label', () => {
  const defs = [
    { key: 'title', label: 'Title', type: 'string', required: true },
    { key: 'count', label: 'Count', type: 'number', required: false },
    { key: 'draft', label: 'Draft', type: 'boolean', required: false },
    { key: 'size', label: 'Size', type: 'enum', options: ['S', 'M'], required: false }
  ]
  assert.deepEqual(initialRunForm(defs), { title: '', count: '', draft: false, size: '' })
  assert.deepEqual(runInputsFrom({ title: ' Fix ', count: ' 2.5 ', draft: true, size: 'M' }, defs), { inputs: { title: ' Fix ', count: 2.5, draft: true, size: 'M' }, errors: {} })
  assert.deepEqual(runInputsFrom(initialRunForm(defs), defs), { inputs: { draft: false }, errors: { title: 'Title is required' } })
  assert.deepEqual(runInputsFrom({ title: 'x', count: 'abc', size: 'L' }, defs).errors, { count: 'Count must be a number', size: 'Size must be one of S, M' })
  assert.match(runInputsFrom({ title: 'x'.repeat(10_001) }, defs).errors.title, /too long \(at most 10000 characters\)/)
  assert.equal(typeof runInputsFrom({ title: 'x', count: '3' }, defs).inputs.count, 'number')
})

test('runWorktreeChoices: branches only, main first in each repository, the repository named when there are several; a worker row says its server', () => {
  const wts = [
    { worktreeId: 'b', path: '/r-b', repoId: 'r1', branch: 'b', isMain: false },
    { worktreeId: 'm', path: '/r', repoId: 'r1', branch: 'main', isMain: true },
    { worktreeId: 'x', path: '/r-x', repoId: 'r1', isMain: false },
    { worktreeId: 'g', path: '/r-gone', repoId: 'r1', branch: 'gone', isMain: false, prunable: true },
    { worktreeId: 'a', path: '/s-a', repoId: 'r2', branch: 'a', isMain: false }
  ]
  assert.deepEqual(runWorktreeChoices(wts, [{ id: 'r1', name: 'app' }]).map((c) => c.label), ['main', 'b', 'a'])
  assert.deepEqual(runWorktreeChoices(wts, [{ id: 'r1', name: 'app' }, { id: 'r2', name: 'site' }]), [
    { worktreeId: 'm', path: '/r', label: 'app · main' },
    { worktreeId: 'b', path: '/r-b', label: 'app · b' },
    { worktreeId: 'a', path: '/s-a', label: 'site · a' }
  ])
  // Same path: a worker's main checkout at home's path is a choice of its own, labeled with its server
  const same = [
    { worktreeId: 'hm', path: '/r', repoId: 'r1', branch: 'main', isMain: true },
    { worktreeId: 'km', path: '/r', repoId: 'r1', branch: 'main', isMain: true, worker: { id: 'wk', name: 'Box' } }
  ]
  assert.deepEqual(runWorktreeChoices(same, [{ id: 'r1', name: 'app' }]), [
    { worktreeId: 'hm', path: '/r', label: 'main' },
    { worktreeId: 'km', path: '/r', label: 'main · Box' }
  ])
})

test('initialWorktree: the asked row, else the selected one, else the first; none without choices (by worktree id)', () => {
  const choices = [{ worktreeId: 'hm', path: '/r', label: 'main' }, { worktreeId: 'km', path: '/r', label: 'main · Box' }]
  assert.equal(initialWorktree(choices, 'km', 'hm'), 'km')
  assert.equal(initialWorktree(choices, undefined, 'km'), 'km')
  assert.equal(initialWorktree(choices, 'nowhere', undefined), 'hm')
  assert.equal(initialWorktree([], undefined, undefined), '')
})

test('nodeSummary: one line per kind', () => {
  const n = (kind, config) => ({ id: 'x', kind, position: { x: 0, y: 0 }, config })
  assert.equal(nodeSummary(n('trigger.manual', { allowNoWorktree: true })), 'On a worktree, or none')
  assert.equal(nodeSummary(n('trigger.manual', {})), 'On a worktree')
  assert.equal(nodeSummary(n('logic.if', {})), 'No condition yet')
  assert.equal(nodeSummary(n('logic.end', { outcome: 'failed' })), 'Ends the run as failed')
  assert.equal(nodeSummary(n('logic.wait', { minutes: 30 })), '30 min')
  assert.equal(nodeSummary(n('action.startAgent', { prompt: 'Fix the bug\nthen test' })), 'Fix the bug')
  assert.equal(nodeSummary(n('action.startAgent', { title: 'Fixer', prompt: 'x' })), 'Fixer')
  assert.equal(nodeSummary(n('action.sendPrompt', { from: 'agent', prompt: 'Now test' })), 'To agent: Now test')
  assert.equal(nodeSummary(n('action.setTag', { tag: null })), 'Clears the tag')
  assert.equal(nodeSummary(n('action.setNote', { mode: 'append', note: 'Done' })), 'Append: Done')
  assert.equal(nodeSummary(n('action.shell', { command: 'x'.repeat(100) })).length, 80)
  assert.equal(nodeSummary(n('decide.request', { question: 'Ship it?\nmore', options: [] })), 'Asks you · Ship it?')
  assert.equal(nodeSummary(n('decide.request', {})), 'Asks you · No question yet')
  assert.equal(nodeSummary(n('trigger.schedule', { cron: '0 9 * * 1-5', timeZone: 'UTC' })), 'Weekdays at 09:00')
  assert.equal(nodeSummary(n('trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC', worktree: { repoId: 'r1', branch: 'main' } })), 'Daily at 09:00 on main')
  assert.equal(nodeSummary(n('trigger.schedule', { cron: 'nope', timeZone: 'UTC' })), 'Invalid schedule')
  assert.equal(nodeSummary(n('trigger.pr', { events: ['merged', 'checksFailed'] })), 'PR: checks failed, merged')
  assert.equal(nodeSummary(n('trigger.pr', { events: [] })), 'PR: no events yet')
  assert.equal(nodeSummary(n('trigger.task', {})), 'When a task starts')
  assert.equal(nodeSummary(n('action.setTicketStatus', { status: 'In Review' })), 'Set ticket to In Review')
  assert.equal(nodeSummary(n('action.setTicketStatus', { status: '' })), 'Set ticket status')
  assert.equal(nodeSummary(n('action.setTicketStatus', {})), 'Set ticket status')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: 'Thanks for the review!\nMore below' })), 'Thanks for the review!')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: 'x'.repeat(50) })), `${'x'.repeat(39)}…`, 'the first line, cut to 40 characters')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: '' })), 'Comment on PR')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: '\nOnly a second line' })), 'Only a second line', 'the first non-blank line')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: '   \nreal text' })), 'real text')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: '  Hello there  \r\nnext' })), 'Hello there', 'CRLF, trimmed')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: ' \r\n \n' })), 'Comment on PR')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: `${'x'.repeat(38)}🎉🎉🎉` })), `${'x'.repeat(38)}🎉…`, 'cut by code points: an emoji is never split')
  assert.equal(nodeSummary(n('action.commentOnPr', { body: `${'x'.repeat(39)}🎉` })), `${'x'.repeat(39)}🎉`, '40 code points fit')
})

test('input limits: at most 20 inputs, and no commas inside a stored choice', () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, label: 'L', type: 'string', required: false, optionsText: '' }))
  assert.equal(canAddInput(rows(19)), true)
  assert.equal(canAddInput(rows(20)), false)
  assert.equal(inputsFormError(rows(20)), null)
  assert.equal(inputsFormError(rows(21)), 'At most 20 inputs')
  const [stored] = inputRowsFrom([{ key: 'size', label: 'Size', type: 'enum', options: ['S, small', 'M'], required: false }])
  assert.equal(checkInputRows([stored])[0], "Choices: options can't contain commas")
  assert.equal(checkInputRows([{ ...stored, commaOption: false }])[0], null, 'once retyped, the commas separate')
  assert.equal('commaOption' in inputRowsFrom([{ key: 'size', label: 'Size', type: 'enum', options: ['S'], required: false }])[0], false)
})

test('runInputsFrom: numbers are plain decimals only', () => {
  const defs = [{ key: 'n', label: 'N', type: 'number', required: false }]
  for (const text of ['0x10', '0b11', '1_000', 'Infinity', '1e', '.']) assert.deepEqual(runInputsFrom({ n: text }, defs).errors, { n: 'N must be a number' }, text)
  for (const [text, value] of [['-3', -3], ['+2.5', 2.5], ['.5', 0.5], ['1e3', 1000], ['4.', 4], ['2.5E-1', 0.25]]) assert.equal(runInputsFrom({ n: text }, defs).inputs.n, value, text)
})

test('nodeSummary: an empty note', () => {
  assert.equal(nodeSummary({ id: 'x', kind: 'action.setNote', position: { x: 0, y: 0 }, config: { mode: 'replace', note: '' } }), 'No note yet')
})

test('syncRowIds: one stable id per row, kept while the count holds', () => {
  let n = 0
  const fresh = () => `r${n++}`
  const ids = syncRowIds([], 2, fresh)
  assert.deepEqual(ids, ['r0', 'r1'])
  assert.equal(syncRowIds(ids, 2, fresh), ids, 'unchanged: the same array')
  assert.deepEqual(syncRowIds(ids, 3, fresh), ['r0', 'r1', 'r2'], 'a row added gets a new id')
  assert.deepEqual(syncRowIds(['r0', 'r1', 'r2'], 1, fresh), ['r0'], 'rows gone from the end drop their ids')
})

test('pickSelection: the chosen workflow, else the first row; a chosen one not there is missing', () => {
  const rows = [wf('a'), wf('b')]
  assert.deepEqual(pickSelection(rows, 'b'), { selected: rows[1], missing: false, notice: null })
  assert.deepEqual(pickSelection(rows, null), { selected: rows[0], missing: false, notice: null }, 'nothing chosen: the first row, not missing')
  assert.deepEqual(pickSelection(rows, 'gone'), { selected: rows[0], missing: true, notice: WORKFLOW_GONE }, 'deleted elsewhere or a stale id: the first row, with the notice')
  assert.deepEqual(pickSelection([], 'gone'), { selected: undefined, missing: true, notice: WORKFLOW_GONE })
  assert.deepEqual(pickSelection([], null), { selected: undefined, missing: false, notice: null })
  assert.deepEqual(pickSelection(rows, 'gone', new Set(['gone'])), { selected: rows[0], missing: true, notice: null }, 'deleted by this window: no notice')
})

test('withSettings: the default Decide provider', () => {
  const w = wf('a')
  assert.equal(withSettings(w, { decideProvider: 'jev' }).settings.decideProvider, 'jev')
  assert.equal(withSettings(w, { decideProvider: 'jev' }).settings.concurrency, 'skip', 'the rest stays')
  assert.equal('decideProvider' in withSettings(w, {}).settings, false, 'untouched when not in the patch')
  assert.deepEqual(
    DECIDE_PROVIDER_OPTIONS.map((o) => o.value),
    ['auto', 'jev', 'agent']
  )
})

test('nodeSummary: a Decide is its mode and the start of its question', () => {
  const d = (config) => ({ id: 'd', kind: 'decide.ask', position: { x: 0, y: 0 }, config })
  assert.equal(nodeSummary(d({ mode: 'choice', question: 'What kind of change is this?\nmore' })), 'choice · What kind of change is this?')
  assert.equal(nodeSummary(d({ mode: 'yesno', question: 'Ready?' })), 'yes/no · Ready?')
  assert.equal(nodeSummary(d({ mode: 'score', question: '' })), 'score · No question yet')
})

test('PR events: their words, and a trigger\'s known events in the fixed order', () => {
  assert.deepEqual(PR_EVENT_LABEL, {
    opened: 'opened',
    checksFailed: 'checks failed',
    checksPassed: 'checks passed',
    comments: 'new comments',
    conflict: 'merge conflict',
    merged: 'merged',
    closed: 'closed',
    approved: 'approved',
    changesRequested: 'changes requested'
  })
  assert.deepEqual(prEventsOf({ events: ['closed', 'bogus', 'checksPassed'] }), ['checksPassed', 'closed'])
  assert.deepEqual(prEventsOf({}), [])
})

test('schedulePin: a schedule trigger\'s pinned worktree, or none', () => {
  assert.deepEqual(schedulePin({ worktree: { repoId: 'r1', branch: 'main' } }), { repoId: 'r1', branch: 'main' })
  assert.deepEqual(schedulePin({ worktree: { repoId: 'r1', branch: '' } }), { repoId: 'r1', branch: '' }, 'a branch still being typed')
  assert.equal(schedulePin({}), null)
  assert.equal(schedulePin({ worktree: { repoId: '', branch: 'main' } }), null)
  assert.equal(schedulePin({ worktree: 'main' }), null)
})

test('startedByText: who or what started a run, "(test)" for a test event; a full run reads its trigger', () => {
  assert.equal(startedByText({ by: 'user' }), 'Started by you')
  assert.equal(startedByText({ by: 'mcp' }), 'Started by an agent')
  assert.equal(startedByText({ by: 'trek' }), 'Started by Trek')
  assert.equal(startedByText({ by: 'schedule' }), 'Started by its schedule')
  assert.equal(startedByText({ by: 'pr' }), 'Started by a PR event')
  assert.equal(startedByText({ by: 'task' }), 'Started from a task')
  assert.equal(startedByText({ by: 'ticket' }), 'Started by a ticket status change')
  assert.equal(startedByText({ trigger: { kind: 'ticket', by: 'user', test: true, from: 'In Progress', to: 'In Review', byWorkflow: false } }), 'Started by you (test)')
  assert.equal(startedByText({ by: 'user', test: true }), 'Started by you (test)')
  assert.equal(startedByText({ trigger: { kind: 'pr', by: 'pr', test: false, event: 'merged', checks: [], comments: 0 } }), 'Started by a PR event')
  assert.equal(startedByText({ trigger: { kind: 'schedule', by: 'mcp', test: true, slot: 0 } }), 'Started by an agent (test)')
})

test('triggerDetailText: what the event was, for the run view', () => {
  const slot = Date.UTC(2026, 0, 5, 9)
  assert.equal(triggerDetailText({ kind: 'manual', by: 'user', test: false }, 'UTC'), null)
  assert.equal(triggerDetailText({ kind: 'schedule', by: 'schedule', test: false, slot }, 'UTC'), 'the 2026-01-05 09:00 slot')
  assert.equal(triggerDetailText({ kind: 'pr', by: 'pr', test: false, event: 'checksFailed', checks: ['build', 'lint'], comments: 0 }, 'UTC'), 'checks failed: build, lint')
  assert.equal(triggerDetailText({ kind: 'pr', by: 'pr', test: false, event: 'checksFailed', checks: [], comments: 0 }, 'UTC'), 'checks failed')
  assert.equal(triggerDetailText({ kind: 'pr', by: 'pr', test: false, event: 'comments', checks: [], comments: 1 }, 'UTC'), '1 new comment')
  assert.equal(triggerDetailText({ kind: 'pr', by: 'pr', test: false, event: 'comments', checks: [], comments: 3 }, 'UTC'), '3 new comments')
  assert.equal(triggerDetailText({ kind: 'pr', by: 'pr', test: false, event: 'merged', checks: [], comments: 0 }, 'UTC'), 'merged')
  const task = { id: 't1', title: 'Fix login', description: '', branch: 'task/fix-login' }
  assert.equal(triggerDetailText({ kind: 'task', by: 'task', test: false, task }, 'UTC'), 'task “Fix login”')
  assert.equal(triggerDetailText({ kind: 'ticket', by: 'ticket', test: false, from: 'In Progress', to: 'In Review', byWorkflow: false }, 'UTC'), 'Ticket: In Progress → In Review')
  assert.equal(triggerDetailText({ kind: 'ticket', by: 'ticket', test: false, from: 'In Review', to: 'Done', byWorkflow: true }, 'UTC'), 'Ticket: In Review → Done (by a workflow)')
})

test('triggerDetailText: a time zone this computer doesn\'t know shows the slot in UTC instead of throwing', () => {
  const slot = Date.UTC(2026, 0, 5, 9)
  assert.equal(triggerDetailText({ kind: 'schedule', by: 'schedule', test: false, slot }, 'Mars/Base'), 'the 2026-01-05 09:00 UTC slot')
  assert.equal(triggerDetailText({ kind: 'schedule', by: 'schedule', test: false, slot }, ''), 'the 2026-01-05 09:00 UTC slot')
})

test('timeZoneChoices: the known zones, this computer\'s and the stored one (even unknown, so the select can show it), sorted once each', () => {
  assert.deepEqual(timeZoneChoices('Europe/Paris', 'UTC', ['America/New_York', 'Europe/Paris']), ['America/New_York', 'Europe/Paris', 'UTC'])
  assert.deepEqual(timeZoneChoices('Mars/Base', 'UTC', ['UTC']), ['Mars/Base', 'UTC'])
  assert.deepEqual(timeZoneChoices('', 'UTC', []), ['UTC'])
})

test('branchChoices: the branches checked out in a repository\'s worktrees, once each, sorted; none from other repositories or gone worktrees', () => {
  const rows = [
    { path: '/r', repoId: 'r1', branch: 'main', isMain: true },
    { path: '/r-b', repoId: 'r1', branch: 'feat/b', isMain: false },
    { path: '/r-a', repoId: 'r1', branch: 'feat/a', isMain: false },
    { path: '/r-x', repoId: 'r1', branch: 'gone', isMain: false, prunable: true },
    { path: '/r-d', repoId: 'r1', isMain: false },
    { path: '/s', repoId: 'r2', branch: 'main', isMain: true }
  ]
  assert.deepEqual(branchChoices(rows, 'r1'), ['feat/a', 'feat/b', 'main'])
  assert.deepEqual(branchChoices(rows, 'r3'), [])
})

test('W7c: an any-ticket run in the run view; a search failure on the list row and the detail', () => {
  const t = { kind: 'ticket', by: 'ticket', test: false, scope: 'any', event: 'entered', ticket: { id: 'ENG-1', status: 'In Review', title: 'Fix login', url: '' } }
  assert.equal(triggerDetailText(t, 'UTC'), 'Ticket ENG-1 “Fix login” entered In Review')
  assert.equal(triggerDetailText({ ...t, ticket: { ...t.ticket, title: '' } }, 'UTC'), 'Ticket ENG-1 entered In Review')
  const anyTrigger = { id: 'trigger', kind: 'trigger.ticket', position: { x: 0, y: 0 }, config: { scope: 'any', provider: 'linear', statuses: ['In Review'] } }
  const w = wf('a', { nodes: [anyTrigger, end()], lastTriggerProblem: { at: 0, text: 'Ticket search failed: Linear: Rate limit exceeded' } })
  assert.equal(listRowState(w, []).line, 'Any ticket in In Review · Ticket search failed: Linear: Rate limit exceeded')
  assert.equal(listRowState(w, [run('r1', 'a', 'running')]).line, 'Any ticket in In Review · Ticket search failed: Linear: Rate limit exceeded', 'a run going does not hide it')
  assert.equal(listRowState(w, [run('r1', 'a', 'running')]).mark, 'running', 'the mark is still the runs\'')
  assert.equal(listRowState({ ...w, enabled: false }, []).line, 'Any ticket in In Review · Off', 'off: not shown')
  assert.equal(listRowState({ ...w, lastTriggerProblem: { at: 0, text: 'the workflow is disabled' } }, []).line, 'Any ticket in In Review · Not run yet', 'another problem: not on the row')
  assert.equal(triggerProblemText(w.lastTriggerProblem, 'UTC'), 'Ticket search failed (1970-01-01 00:00): Linear: Rate limit exceeded')
  assert.equal(triggerProblemText({ at: 0, text: 'the workflow is disabled' }, 'UTC'), "Last event didn't start a run (1970-01-01 00:00): the workflow is disabled")
  assert.equal(ticketSearchProblem(w), 'Ticket search failed: Linear: Rate limit exceeded')
  assert.equal(ticketSearchProblem({ ...w, enabled: false }), null)
  assert.equal(ticketSearchProblem({ ...w, lastTriggerProblem: undefined }), null)
})

test("W7c: the Run dialog's test event for an any-ticket trigger", () => {
  const trig = { id: 'trigger', kind: 'trigger.ticket', position: { x: 0, y: 0 }, config: { scope: 'any', provider: 'linear', statuses: ['In Review', 'Todo'] } }
  const form = testFormFrom(sampleTrigger(trig, 0, null), 0)
  assert.deepEqual(form.ticket, { id: 'SAMPLE-1', status: 'In Review', title: 'Sample ticket', url: '' })
  assert.equal(testFormFrom({ from: 'Todo', to: 'Done', byWorkflow: false }, 0).ticket, undefined, 'a linked sample: no ticket fields')
  const made = testEventFrom(trig, { ...form, ticket: { id: ' ENG-1 ', status: 'Todo', title: '', url: '' } }, '')
  assert.deepEqual(made, { fields: { ticket: { id: 'ENG-1', status: 'Todo' } } })
  assert.deepEqual(checkTestTrigger(trig, made.fields).ok, true, 'the shared check takes it')
  assert.deepEqual(testEventFrom(trig, { ...form, ticket: { id: 'ENG-1', status: 'Todo', title: 'Fix', url: 'https://x/ENG-1' } }, ''), {
    fields: { ticket: { id: 'ENG-1', status: 'Todo', title: 'Fix', url: 'https://x/ENG-1' } }
  })
  assert.deepEqual(testEventFrom(trig, { ...form, ticket: { ...form.ticket, id: '  ' } }, ''), { error: 'Give the ticket an id' })
  assert.deepEqual(testEventFrom(trig, { ...form, ticket: { ...form.ticket, status: '' } }, ''), { error: 'Pick the status it entered' })
  assert.deepEqual(testEventFrom(trig, { ...form, ticket: undefined }, ''), { error: 'Give the ticket an id' })
  // The sample made from it passes the shared check
  assert.equal(checkTestTrigger(trig, testEventFrom(trig, form, '').fields).ok, true)
  // A linked trigger given as a node reads as its kind did
  const linked = { ...trig, config: { to: ['Done'] } }
  assert.deepEqual(testEventFrom(linked, testFormFrom(sampleTrigger(linked, 0, null), 0), ''), { fields: { from: 'In Progress', to: 'Done', byWorkflow: false } })
  // The status choices: the trigger's statuses, the current pick kept first when they lack it
  assert.deepEqual(ticketAnyTestChoices(trig.config, form), ['In Review', 'Todo'])
  assert.deepEqual(ticketAnyTestChoices(trig.config, { ...form, ticket: { ...form.ticket, status: 'Gone' } }), ['Gone', 'In Review', 'Todo'])
  assert.deepEqual(ticketAnyTestChoices({ scope: 'any', statuses: [] }, { ...form, ticket: { ...form.ticket, status: '' } }), [])
  assert.deepEqual(runSubjectMode(trig), { kind: 'pick', allowNone: true })
})

const scheduled = (config, over = {}) => wf('s', { nodes: [{ ...trigger(config), kind: 'trigger.schedule' }, end()], ...over })

test('nextRunText and triggerProblemText: a schedule\'s next slot in its own time zone while on; the last event that started nothing', () => {
  const at = Date.UTC(2026, 0, 5, 9)
  assert.equal(nextRunText(scheduled({ cron: '0 9 * * 1-5', timeZone: 'UTC' }, { nextRunAt: at })), 'Next: 2026-01-05 09:00')
  assert.equal(nextRunText(scheduled({ cron: '0 9 * * 1-5', timeZone: 'Asia/Tokyo' }, { nextRunAt: at })), 'Next: 2026-01-05 18:00')
  assert.equal(nextRunText(scheduled({ cron: '0 9 * * 1-5', timeZone: 'UTC' }, { nextRunAt: at, enabled: false })), null, 'off: no next run')
  assert.equal(nextRunText(scheduled({ cron: '0 9 * * 1-5', timeZone: 'UTC' })), null, 'none computed')
  assert.equal(scheduleTimeZone(scheduled({ cron: '0 9 * * *', timeZone: 'UTC' })), 'UTC')
  assert.equal(scheduleTimeZone(scheduled({ cron: '0 9 * * *', timeZone: 'Mars/Base' })), localTimeZone())
  assert.equal(scheduleTimeZone(wf('m')), localTimeZone())
  assert.equal(triggerProblemText({ at, text: 'its worktree feature/x is gone' }, 'UTC'), "Last event didn't start a run (2026-01-05 09:00): its worktree feature/x is gone")
  assert.equal(triggerProblemText({ at, text: 'x' }, 'Mars/Base'), "Last event didn't start a run (2026-01-05 09:00 UTC): x", 'a zone this computer lacks: UTC, marked')
})

test('runSubjectMode and pinnedWorktree: what the Run dialog asks for, per trigger', () => {
  const t = (kind, config = {}) => ({ id: 'trigger', kind, position: { x: 0, y: 0 }, config })
  assert.deepEqual(runSubjectMode(t('trigger.manual')), { kind: 'pick', allowNone: false })
  assert.deepEqual(runSubjectMode(t('trigger.manual', { allowNoWorktree: true })), { kind: 'pick', allowNone: true })
  assert.deepEqual(runSubjectMode(t('trigger.pr', { events: ['merged'] })), { kind: 'pick', allowNone: false })
  assert.deepEqual(runSubjectMode(t('trigger.pr', { events: ['merged'], allowNoWorktree: true })), { kind: 'pick', allowNone: false }, 'a PR event always needs a worktree')
  assert.deepEqual(runSubjectMode(t('trigger.task')), { kind: 'pick', allowNone: false })
  assert.deepEqual(runSubjectMode(t('trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC' })), { kind: 'none' })
  assert.deepEqual(runSubjectMode(t('trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC', worktree: { repoId: 'r1', branch: 'main' } })), { kind: 'pinned', repoId: 'r1', branch: 'main' })
  assert.deepEqual(runSubjectMode(undefined), { kind: 'pick', allowNone: false })
  const rows = [
    { worktreeId: 'r', path: '/r', repoId: 'r1', branch: 'main', isMain: true },
    { worktreeId: 's', path: '/s', repoId: 'r2', branch: 'main', isMain: true },
    { worktreeId: 'ks', path: '/s', repoId: 'r2', branch: 'main', isMain: true, worker: { id: 'wk', name: 'Box' } },
    { worktreeId: 'old', path: '/r-old', repoId: 'r1', branch: 'old', isMain: false, prunable: true }
  ]
  assert.equal(pinnedWorktree(rows, { repoId: 'r2', branch: 'main' })?.worktreeId, 's', "home's row when a worker's main checkout is on the branch too")
  assert.equal(pinnedWorktree([rows[2], rows[1]], { repoId: 'r2', branch: 'main' })?.worktreeId, 's', "home's row even when listed after the worker's")
  assert.equal(pinnedWorktree(rows.slice(2), { repoId: 'r2', branch: 'main' })?.worktreeId, 'ks')
  assert.equal(pinnedWorktree(rows, { repoId: 'r1', branch: 'old' }), undefined, 'a gone worktree')
  assert.equal(pinnedWorktree(rows, { repoId: 'r1', branch: 'nope' }), undefined)
})

test('slotText / slotFromText: a datetime-local value in this computer\'s time, to the minute', () => {
  const t = new Date(2026, 0, 5, 9, 30, 42).getTime()
  assert.equal(slotText(t), '2026-01-05T09:30')
  assert.equal(slotFromText('2026-01-05T09:30'), new Date(2026, 0, 5, 9, 30).getTime())
  assert.equal(slotFromText(slotText(t)), new Date(2026, 0, 5, 9, 30).getTime())
  assert.ok(Number.isNaN(slotFromText('')))
  assert.ok(Number.isNaN(slotFromText('tomorrow')))
})

test('testFormFrom: the Test event fields from the shared sample, with safe fallbacks', () => {
  const now = new Date(2026, 0, 5, 9, 0).getTime()
  assert.deepEqual(testFormFrom({ slot: now }, now), {
    slot: '2026-01-05T09:00',
    event: 'checksFailed',
    checks: '',
    comments: '0',
    taskId: SAMPLE_TASK_ID,
    title: 'Sample task',
    description: '',
    from: 'In Progress',
    to: '',
    byWorkflow: false
  })
  assert.deepEqual(testFormFrom({ event: 'comments', checks: [], comments: 1 }, now).comments, '1')
  assert.deepEqual(testFormFrom({ event: 'checksFailed', checks: ['build', 7], comments: 0 }, now).checks, 'build')
  assert.equal(testFormFrom({ event: 'bogus' }, now).event, 'checksFailed')
  const task = testFormFrom({ task: { id: 'sample', title: 'Sample task', description: '', branch: '' } }, now)
  assert.deepEqual([task.taskId, task.title, task.description], ['sample', 'Sample task', ''])
  assert.equal(testFormFrom({}, now).slot, '2026-01-05T09:00', 'no sample slot: now')
})

test('withTestEvent and testTaskPicked: a new PR event brings its own sample; a picked task fills the fields', () => {
  const now = new Date(2026, 0, 5, 9, 0).getTime()
  const form = testFormFrom({ event: 'merged', checks: [], comments: 0 }, now)
  assert.equal(withTestEvent(form, 'checksFailed').checks, 'build')
  assert.equal(withTestEvent({ ...form, checks: 'lint' }, 'checksFailed').checks, 'lint', 'typed checks are kept')
  assert.equal(withTestEvent(form, 'comments').comments, '1')
  assert.equal(withTestEvent(form, 'closed').event, 'closed')
  const picked = testTaskPicked(form, { id: 't1', title: 'Fix login', details: 'The form 500s' })
  assert.deepEqual([picked.taskId, picked.title, picked.description], ['t1', 'Fix login', 'The form 500s'])
  assert.deepEqual([testTaskPicked(picked, { id: 't2', title: 'X' }).description], [''])
  const back = testTaskPicked(picked, undefined)
  assert.deepEqual([back.taskId, back.title, back.description], [SAMPLE_TASK_ID, 'Sample task', ''])
})

test('testEventFrom: the fields a test event sends, per trigger kind, or why not', () => {
  const now = new Date(2026, 0, 5, 9, 0).getTime()
  const form = testFormFrom({}, now)
  assert.deepEqual(testEventFrom('trigger.schedule', form, ''), { fields: { slot: now } })
  assert.deepEqual(testEventFrom('trigger.schedule', { ...form, slot: '' }, ''), { error: 'Give the slot a date and time' })
  assert.deepEqual(testEventFrom('trigger.pr', { ...form, event: 'checksFailed', checks: 'build, lint , ' }, ''), { fields: { event: 'checksFailed', checks: ['build', 'lint'], comments: 0 } })
  assert.deepEqual(testEventFrom('trigger.pr', { ...form, event: 'comments', checks: 'build', comments: ' 2 ' }, ''), { fields: { event: 'comments', checks: [], comments: 2 } })
  assert.deepEqual(testEventFrom('trigger.pr', { ...form, event: 'comments', comments: 'two' }, ''), { error: 'New comments must be a whole number' })
  assert.deepEqual(testEventFrom('trigger.pr', { ...form, event: 'merged', comments: 'x' }, ''), { fields: { event: 'merged', checks: [], comments: 0 } })
  assert.deepEqual(testEventFrom('trigger.task', { ...form, title: ' Fix login ', description: 'd' }, 'task/fix'), {
    fields: { task: { id: SAMPLE_TASK_ID, title: 'Fix login', description: 'd', branch: 'task/fix' } }
  })
  assert.deepEqual(testEventFrom('trigger.task', { ...form, title: '  ' }, 'x'), { error: 'The task needs a title' })
  assert.deepEqual(testEventFrom('trigger.manual', form, ''), { fields: {} })
})

test('a test event from the shared sample passes the shared check, and its refusals come back to show', () => {
  const now = new Date(2026, 0, 5, 9, 0).getTime()
  const t = (kind, config = {}) => ({ id: 'trigger', kind, position: { x: 0, y: 0 }, config })
  for (const trig of [t('trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC' }), t('trigger.pr', { events: ['comments', 'merged'] }), t('trigger.task')]) {
    const made = testEventFrom(trig.kind, testFormFrom(sampleTrigger(trig, now, null), now), 'task/x')
    assert.ok('fields' in made, trig.kind)
    assert.equal(checkTestTrigger(trig, made.fields).ok, true, trig.kind)
  }
  const none = t('trigger.pr', { events: [] })
  const made = testEventFrom(none.kind, testFormFrom(sampleTrigger(none, now, null), now), '')
  assert.equal(checkTestTrigger(none, made.fields).ok, false, 'a PR trigger with no events')
  const long = testEventFrom('trigger.task', testFormFrom(sampleTrigger(t('trigger.task'), now, null), now), 'b'.repeat(251))
  assert.equal(checkTestTrigger(t('trigger.task'), long.fields).ok, false, 'a branch over 250 characters')
})

test('workflowsForTask: the enabled, valid workflows that start on a task, by name', () => {
  const onTask = (id, over = {}) => wf(id, { nodes: [{ ...trigger(), kind: 'trigger.task' }, end()], ...over })
  const list = [onTask('b'), onTask('a', { name: 'A first' }), onTask('c', { enabled: false }), wf('m'), onTask('x', { enabled: false, edges: [] })]
  assert.deepEqual(workflowsForTask(list).map((w) => w.id), ['a', 'b'])
  assert.deepEqual(workflowsForTask(undefined), [])
})

test('prEventChoices: every PR event with workflowWrites; without it, the review events only when stored, marked', () => {
  const reviews = ['approved', 'changesRequested']
  const w3a = PR_TRIGGER_EVENTS.filter((e) => !reviews.includes(e))
  assert.deepEqual(prEventChoices({ events: ['checksFailed'] }, true, true), PR_TRIGGER_EVENTS.map((event) => ({ event, needsNewer: false })))
  assert.deepEqual(prEventChoices({ events: ['checksFailed'] }, false, true), w3a.map((event) => ({ event, needsNewer: false })))
  assert.deepEqual(
    prEventChoices({ events: ['changesRequested', 'merged'] }, false, true),
    [...w3a.map((event) => ({ event, needsNewer: false })), { event: 'changesRequested', needsNewer: true }],
    'a stored review event stays, so it can be unticked'
  )
  assert.deepEqual(prEventChoices({}, false, true).map((c) => c.event), w3a, 'no events stored')
})

test('W5: the PR trigger offers opened only with workflowData; a stored opened shows needsNewer without it', () => {
  assert.equal(PR_EVENT_LABEL.opened, 'opened')
  assert.equal(prEventChoices({ events: [] }, true, true).some((c) => c.event === 'opened'), true)
  assert.equal(prEventChoices({ events: [] }, true, false).some((c) => c.event === 'opened'), false)
  assert.equal(prEventChoices({ events: [] }, true).some((c) => c.event === 'opened'), false, 'data defaults to off')
  assert.deepEqual(prEventChoices({ events: ['opened'] }, true, false).find((c) => c.event === 'opened'), { event: 'opened', needsNewer: true })
  assert.deepEqual(prEventChoices({ events: ['opened', 'approved'] }, false, false).filter((c) => c.needsNewer).map((c) => c.event), ['opened', 'approved'], 'both gates at once')
})

test('statusSelect: the provider\'s statuses with the teams that have them; a stored name not listed stays, marked; why there is no list', () => {
  const list = {
    provider: 'Tracker',
    statuses: [
      { name: 'Backlog', kind: 'backlog', teams: ['ENG', 'OPS'] },
      { name: 'In Review', kind: 'started', color: '#5e6ad2', teams: ['ENG'] },
      { name: 'Done', kind: 'completed', teams: ['ENG', 'OPS'] }
    ]
  }
  const listed = [
    { value: 'Backlog', label: 'Backlog', teams: 'ENG OPS' },
    { value: 'In Review', label: 'In Review (ENG)', teams: 'ENG' },
    { value: 'Done', label: 'Done', teams: 'ENG OPS' }
  ]
  assert.deepEqual(statusSelect(list, 'In Review'), { options: listed, hint: TICKET_STATUS_HINT })
  assert.deepEqual(statusSelect(list, '').options, [{ value: '', label: 'Choose a status', teams: '' }, ...listed])
  assert.deepEqual(statusSelect(list, 'Shipped').options, [{ value: 'Shipped', label: 'Shipped (not found in Tracker)', teams: '' }, ...listed])
  // One team: no team names in the labels
  const one = { provider: 'Tracker', statuses: [{ name: 'Todo', kind: 'unstarted', teams: ['ENG'] }] }
  assert.deepEqual(statusSelect(one, 'Todo').options, [{ value: 'Todo', label: 'Todo', teams: 'ENG' }])
  assert.deepEqual(statusSelect({ provider: 'Tracker', statuses: [] }, ''), { options: [{ value: '', label: 'Choose a status', teams: '' }], hint: 'Tracker has no statuses' })
  // No list: the stored name as it is (unknown whether it exists), and why
  assert.deepEqual(statusSelect(null, 'In Review'), { options: [{ value: 'In Review', label: 'In Review', teams: '' }], hint: 'Asking the server for the statuses…' })
  assert.deepEqual(statusSelect({ unsupported: 'no ticket provider is on' }, 'In Review'), { options: [{ value: 'In Review', label: 'In Review', teams: '' }], hint: 'no ticket provider is on' })
  assert.deepEqual(statusSelect({ failed: 'Not connected' }, ''), { options: [{ value: '', label: 'Choose a status', teams: '' }], hint: "Couldn't list the statuses: Not connected" })
})

test('statusesAsk: ask with workflowWrites; while the capabilities are unknown, wait (no stale "update it"); known without it, ask for the unsupported answer', () => {
  assert.equal(statusesAsk(true, true), 'ask')
  assert.equal(statusesAsk(true, false), 'ask', 'a window whose features need no welcome (the local backend)')
  assert.equal(statusesAsk(false, false), 'wait', 'before the handshake or during a reconnect')
  assert.equal(statusesAsk(false, true), 'ask', 'an older server: the backend answers unsupported without sending')
})

// ---- Ticket status changed trigger (W3c) ----

test('nodeSummary: a ticket trigger names the statuses it starts on; the row reads the same line (W3c)', () => {
  const n = (config) => ({ id: 'trigger', kind: 'trigger.ticket', position: { x: 0, y: 0 }, config })
  assert.equal(nodeSummary(n({ to: ['In Review'], from: [] })), 'Ticket → In Review')
  assert.equal(nodeSummary(n({ to: ['In Review', 'Done'], from: [] })), 'Ticket → In Review, Done')
  assert.equal(nodeSummary(n({ to: ['In Review'], from: ['In Progress'] })), 'Ticket In Progress → In Review')
  assert.equal(nodeSummary(n({ to: ['Done'], from: ['Todo', 'In Progress'] })), 'Ticket Todo, In Progress → Done')
  assert.equal(nodeSummary(n({ to: [], from: [] })), 'Ticket: no status yet')
  assert.equal(nodeSummary(n({})), 'Ticket: no status yet')
  assert.equal(nodeSummary(n({ to: ['x'.repeat(100)], from: [] })), `Ticket → ${'x'.repeat(70)}…`, 'a long line is cut to 80')
  assert.equal(triggerSummary({ nodes: [n({ to: ['In Review'], from: [] }), end()] }), 'Ticket → In Review')
})

test('ticketTriggerNames / ticketTriggerNamesWith: the stored names once each, in order; one ticked at the end or unticked', () => {
  assert.deepEqual(ticketTriggerNames({ to: ['In Review', 'Done', 'In Review', '', '  ', 7, null], from: [] }, 'to'), ['In Review', 'Done'])
  assert.deepEqual(ticketTriggerNames({ to: 'In Review' }, 'to'), [], 'not a list')
  assert.deepEqual(ticketTriggerNames({}, 'from'), [])
  assert.deepEqual(ticketTriggerNamesWith({ to: ['In Review'] }, 'to', 'Done', true), ['In Review', 'Done'])
  assert.deepEqual(ticketTriggerNamesWith({ to: ['In Review', 'Done'] }, 'to', 'In Review', true), ['In Review', 'Done'], 'already ticked: it stays where it is')
  assert.deepEqual(ticketTriggerNamesWith({ to: ['In Review', 'Done'] }, 'to', 'In Review', false), ['Done'])
  assert.deepEqual(ticketTriggerNamesWith({ to: ['Done'] }, 'to', 'Done', false), [], 'none left: its check says so (to) or any status (from)')
  assert.deepEqual(ticketTriggerNamesWith({}, 'to', 'Todo', true), ['Todo'])
  assert.deepEqual(ticketTriggerNamesWith({ to: ['Todo', 3, ''] }, 'to', 'Done', true), ['Todo', 'Done'], 'junk dropped')
  // Built on the cleaned names (as the card and the checkboxes show them)
  assert.deepEqual(ticketTriggerNamesWith({ to: [' Done ', 'In Review'] }, 'to', 'Done', false), ['In Review'], 'a stored name with spaces unticks')
  assert.deepEqual(ticketTriggerNamesWith({ to: [' Done '] }, 'to', 'Done', true), ['Done'], 'ticking it again: once, trimmed')
  assert.deepEqual(
    ticketTriggerNamesWith({ to: ['Todo', '{{ x }}', 'x'.repeat(101), 'Bad\u0007', 'Todo '] }, 'to', 'Done', true),
    ['Todo', 'Done'],
    'invalid stored names dropped on a tick'
  )
  assert.deepEqual(ticketTriggerNamesWith({ to: ['Done'], from: ['Todo', ' Todo'] }, 'from', 'In Progress', true), ['Todo', 'In Progress'], 'from: its own list')
})

test("statusChecks: the provider's statuses as checkboxes with team hints; a ticked name not listed stays first, marked; why there is no list", () => {
  const list = {
    provider: 'Tracker',
    statuses: [
      { name: 'Backlog', kind: 'backlog', teams: ['ENG', 'OPS'] },
      { name: 'In Review', kind: 'started', color: '#5e6ad2', teams: ['ENG'] },
      { name: 'Done', kind: 'completed', teams: ['ENG', 'OPS'] }
    ]
  }
  assert.deepEqual(statusChecks(list, ['Done']), {
    checks: [
      { name: 'Backlog', label: 'Backlog', teams: 'ENG OPS', checked: false },
      { name: 'In Review', label: 'In Review (ENG)', teams: 'ENG', checked: false },
      { name: 'Done', label: 'Done', teams: 'ENG OPS', checked: true }
    ],
    hint: null
  })
  assert.deepEqual(
    statusChecks(list, ['Shipped', 'In Review']).checks.map((c) => [c.name, c.label, c.teams, c.checked]),
    [
      ['Shipped', 'Shipped (not found in Tracker)', '', true],
      ['Backlog', 'Backlog', 'ENG OPS', false],
      ['In Review', 'In Review (ENG)', 'ENG', true],
      ['Done', 'Done', 'ENG OPS', false]
    ]
  )
  assert.deepEqual(statusChecks({ provider: 'Tracker', statuses: [] }, []), { checks: [], hint: 'Tracker has no statuses' })
  // No list: the ticked names as they are, and why
  assert.deepEqual(statusChecks(null, ['In Review']), { checks: [{ name: 'In Review', label: 'In Review', teams: '', checked: true }], hint: 'Asking the server for the statuses…' })
  assert.deepEqual(statusChecks({ unsupported: 'no ticket provider is on' }, []), { checks: [], hint: 'no ticket provider is on' })
  assert.deepEqual(statusChecks({ failed: 'Not connected' }, ['Done']).hint, "Couldn't list the statuses: Not connected")
  assert.equal(TICKET_TRIGGER_NOTE, 'Runs for worktrees with a linked ticket. Checked about once a minute.')
})

test("ticketTestChoices: To from the trigger's names, From from its own or the provider's list; the current pick kept first", () => {
  const list = { provider: 'Tracker', statuses: [{ name: 'Todo', kind: 'unstarted', teams: ['ENG'] }, { name: 'In Progress', kind: 'started', teams: ['ENG'] }, { name: 'Done', kind: 'completed', teams: ['ENG'] }] }
  assert.deepEqual(ticketTestChoices({ to: ['In Review', 'Done'], from: ['Todo'] }, list, { from: 'Todo', to: 'Done' }), { from: ['Todo'], to: ['In Review', 'Done'] })
  assert.deepEqual(ticketTestChoices({ to: ['Done'], from: [] }, list, { from: 'In Progress', to: 'Done' }), { from: ['Todo', 'In Progress', 'Done'], to: ['Done'] }, 'any status: the whole list')
  assert.deepEqual(ticketTestChoices({ to: ['Done'], from: [] }, null, { from: 'In Progress', to: 'Done' }), { from: ['In Progress'], to: ['Done'] }, 'no list yet: the pick alone')
  assert.deepEqual(ticketTestChoices({ to: ['Done'], from: [] }, { unsupported: 'x' }, { from: '', to: 'Done' }), { from: [], to: ['Done'] })
  assert.deepEqual(ticketTestChoices({ to: [], from: [] }, list, { from: 'Todo', to: 'In Review' }), { from: ['Todo', 'In Progress', 'Done'], to: ['In Review'] }, 'a pick the list lacks stays')
})

test('the ticket test event (W3c): its fields from the shared sample, what it sends, and the shared check', () => {
  const now = new Date(2026, 0, 5, 9, 0).getTime()
  const form = testFormFrom({ from: 'Todo', to: 'Done', byWorkflow: false }, now)
  assert.deepEqual([form.from, form.to, form.byWorkflow], ['Todo', 'Done', false])
  assert.equal(testFormFrom({ from: 'Todo', to: 'Done', byWorkflow: true }, now).byWorkflow, true)
  assert.deepEqual(testEventFrom('trigger.ticket', form, 'feature-x'), { fields: { from: 'Todo', to: 'Done', byWorkflow: false } })
  assert.equal(testEventFrom('trigger.ticket', { ...form, byWorkflow: true }, 'feature-x').fields.byWorkflow, true)
  assert.deepEqual(testEventFrom('trigger.ticket', { ...form, to: '' }, 'feature-x'), { error: 'Pick the status it changed to' })
  assert.deepEqual(testEventFrom('trigger.ticket', { ...form, from: '' }, 'feature-x'), { error: 'Pick the status it changed from' })
  // From the shared sample (Task 3's sampleTrigger): it passes the shared check
  const trig = { id: 'trigger', kind: 'trigger.ticket', position: { x: 0, y: 0 }, config: { to: ['In Review', 'Done'], from: [] } }
  const sample = testFormFrom(sampleTrigger(trig, now, 'feature-x'), now)
  assert.deepEqual([sample.from, sample.to, sample.byWorkflow], ['In Progress', 'In Review', false])
  const made = testEventFrom(trig.kind, sample, 'feature-x')
  assert.equal(checkTestTrigger(trig, made.fields).ok, true)
  assert.equal(checkTestTrigger(trig, { ...made.fields, to: 'x'.repeat(101) }).ok, false, 'a name over 100 characters')
  assert.equal(checkTestTrigger(trig, { ...made.fields, to: 'Todo' }).ok, false, "a To status the trigger doesn't have (the dialog offers only its own)")
})

test('W4a: startedByText names the session of an agent that started the run over MCP', () => {
  const trigger = { kind: 'manual', by: 'mcp', test: false }
  assert.equal(startedByText({ trigger, startedBy: { terminalId: 't1', sessionTitle: 'Release check', reason: 'green' } }), 'Started by Release check (agent)')
  assert.equal(startedByText({ trigger, startedBy: {} }), 'Started by an agent', 'a call that named no session')
  assert.equal(startedByText({ trigger }), 'Started by an agent')
  assert.equal(startedByText({ trigger: { kind: 'manual', by: 'user', test: false }, startedBy: { sessionTitle: 'Odd' } }), 'Started by you', 'only an MCP run names one')
  assert.equal(startedByText({ by: 'mcp' }), 'Started by an agent', 'a summary has no startedBy')
})

// ---- Trek steps (W6a) ----

const PROJECT = {
  terminalButtons: [
    { id: 'qb1', label: 'Linear Plan', text: 'Plan {TICKET} for [branch]' },
    { id: 'qb2', label: 'Review', text: 'Review it' }
  ],
  globalTerminalButtons: [{ id: 'gb1', label: 'Request Changes', text: 'Ask for {WHAT} and {WHY}' }],
  sessionTypes: [{ id: 'st1', name: 'Doctor Chopper', systemPrompt: '' }],
  customTags: [{ id: 'ct1', name: 'My Pr', color: '#fff' }, { id: 'ct2', name: 'Review', color: '#000' }]
}
const REFS = workflowRefsOf(PROJECT)
const step = (kind, config) => ({ id: 'x', kind, position: { x: 0, y: 0 }, config })

test('quickButtonChoices / quickButtonInputs: the list\'s buttons, the button\'s {INPUT} names', () => {
  assert.deepEqual(quickButtonChoices(REFS, 'worktree'), [{ id: 'qb1', label: 'Linear Plan' }, { id: 'qb2', label: 'Review' }])
  assert.deepEqual(quickButtonChoices(REFS, 'global'), [{ id: 'gb1', label: 'Request Changes' }])
  assert.deepEqual(quickButtonChoices(undefined, 'worktree'), [])
  assert.deepEqual(quickButtonInputs(REFS, 'worktree', 'qb1'), ['TICKET'])
  assert.deepEqual(quickButtonInputs(REFS, 'global', 'gb1'), ['WHAT', 'WHY'])
  assert.deepEqual(quickButtonInputs(REFS, 'global', 'qb1'), [], 'a worktree button under global is not found')
  assert.deepEqual(quickButtonInputs(REFS, 'worktree', 'gone'), [])
  assert.equal(quickButtonWhereOf({}), 'new')
  assert.equal(quickButtonWhereOf({ where: 'step' }), 'step')
  assert.equal(quickButtonWhereOf({ where: 'odd' }), 'new')
})

test('quickButtonInputsWith / quickButtonPicked: only the names the button asks for are written', () => {
  assert.deepEqual(quickButtonInputsWith({ A: '1', OLD: 'x' }, ['A', 'B'], 'B', '2'), { A: '1', B: '2' })
  assert.equal(quickButtonInputsWith({ OLD: 'x' }, ['A']), undefined, 'none left: the key goes')
  assert.equal(quickButtonInputsWith(undefined, []), undefined)
  assert.deepEqual(quickButtonPicked({ where: 'new', inputs: { TICKET: 'T-1', WHAT: 'w' } }, REFS, 'qb1', 'worktree'), { buttonId: 'qb1', inputs: { TICKET: 'T-1' } })
  assert.deepEqual(quickButtonPicked({ where: 'new', inputs: { TICKET: 'T-1' } }, REFS, 'qb2', 'worktree'), { buttonId: 'qb2', inputs: undefined })
  assert.deepEqual(quickButtonPicked({ where: 'global' }, REFS, 'gb1', 'global'), { buttonId: 'gb1', inputs: undefined })
  assert.deepEqual(quickButtonPicked({ where: 'step', from: 'a', inputs: { WHAT: 'w' } }, REFS, 'gb1', 'global'), { buttonId: 'gb1', inputs: { WHAT: 'w' } })
})

test('quickButtonInputsWith: an input named like an Object.prototype key is kept as a plain own key', () => {
  const out = quickButtonInputsWith({ __proto__: 'old', constructor: 'c' }, ['__proto__', 'constructor', 'toString'], '__proto__', 'new')
  assert.deepEqual(Object.keys(out), ['__proto__', 'constructor'])
  assert.equal(Object.getOwnPropertyDescriptor(out, '__proto__')?.value, 'new')
  assert.equal(Object.getPrototypeOf(out), Object.prototype, 'its prototype is untouched')
  assert.equal(JSON.parse(JSON.stringify(out)).__proto__, 'new', 'it survives a save')
  assert.equal(quickButtonInputsWith({}, ['toString']), undefined, "an inherited value isn't an input")
  const saved = JSON.parse('{"__proto__":"kept","X":"x"}')
  assert.deepEqual(Object.entries(quickButtonInputsWith(saved, ['__proto__', 'X'])), [['__proto__', 'kept'], ['X', 'x']], 'a stored one is kept')
})

test('quickButtonWhereChanged / quickButtonFromChanged: a button not in the new list is cleared; from goes when leaving step, title and agent when going to it', () => {
  const nodes = [step('action.startAgent', { prompt: 'x', where: 'global' }), step('action.startAgent', { prompt: 'x' })]
  nodes[0].id = 'ga'
  nodes[1].id = 'wa'
  const qb = (config) => ({ ...step('action.quickButton', config), id: 'q' })
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'new', buttonId: 'qb1', inputs: { TICKET: 'x' } }), nodes, REFS, 'global'), { where: 'global', buttonId: '', inputs: undefined, from: undefined })
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'new', buttonId: 'qb1', title: 't', llm: { provider: 'claude' } }), nodes, REFS, 'step'), { where: 'step', title: undefined, llm: undefined })
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'step', buttonId: 'qb1', from: 'wa' }), nodes, REFS, 'new'), { where: 'new', from: undefined })
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'new', buttonId: '' }), nodes, REFS, 'global'), { where: 'global', from: undefined })
  // Leaving step from a Global step's tab for a new worktree tab: the Global button goes
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'step', buttonId: 'gb1', from: 'ga' }), nodes, REFS, 'new'), { where: 'new', buttonId: '', inputs: undefined, from: undefined })
  // From a Global tab to a step whose tab is Global: the button stays
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'global', buttonId: 'gb1', from: 'ga' }), nodes, REFS, 'step'), { where: 'step', title: undefined, llm: undefined })
  assert.deepEqual(quickButtonFromChanged(qb({ where: 'step', buttonId: 'qb1', from: 'wa', inputs: { TICKET: 'x' } }), nodes, REFS, 'ga'), { from: 'ga', buttonId: '', inputs: undefined })
  assert.deepEqual(quickButtonFromChanged(qb({ where: 'step', buttonId: 'gb1', from: 'ga' }), nodes, REFS, 'ga'), { from: 'ga' })
  assert.deepEqual(quickButtonFromChanged(qb({ where: 'step', buttonId: 'qb1', from: 'ga' }), nodes, REFS, 'wa'), { from: 'wa' })
})

test('customTagsToggled: a chip toggles in its list and leaves the other', () => {
  assert.deepEqual(customTagsToggled({ add: [], remove: [] }, 'add', 'ct1'), { add: ['ct1'], remove: [] })
  assert.deepEqual(customTagsToggled({ add: ['ct1'], remove: [] }, 'add', 'ct1'), { add: [], remove: [] })
  assert.deepEqual(customTagsToggled({ add: ['ct1', 'ct2'], remove: [] }, 'remove', 'ct1'), { add: ['ct2'], remove: ['ct1'] })
  assert.deepEqual(customTagsToggled({ add: ['ct2'], remove: ['ct1'] }, 'remove', 'ct1'), { add: ['ct2'], remove: [] })
  assert.deepEqual(customTagsToggled({}, 'remove', 'ct2'), { add: [], remove: ['ct2'] })
})

test('nodeSummary (W6a): quick button, custom tags, speak, a typed Start agent; labels from the project, ids without it', () => {
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb1', where: 'new' }), REFS), 'Linear Plan in a new tab')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'gb1', where: 'global' }), REFS), 'Request Changes in Global')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb1', where: 'step', from: 'agent' }), REFS), "Linear Plan in agent's tab")
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: '', where: 'new' }), REFS), 'No button yet')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb9', where: 'new' }), REFS), 'qb9 (not found) in a new tab')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb1', where: 'global' }), REFS), 'qb1 (not found) in Global', 'a worktree button under global')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb1', where: 'new' })), 'qb1 in a new tab', 'no project: the id')
  // In an earlier step's tab: the list under that tab, by the graph
  const ga = { ...step('action.startAgent', { prompt: 'x', where: 'global' }), id: 'ga' }
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'gb1', where: 'step', from: 'ga' }), REFS, 'notFound', [ga]), "Request Changes in ga's tab")
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb1', where: 'step', from: 'ga' }), REFS, 'notFound', [ga]), "qb1 (not found) in ga's tab")
  assert.equal(nodeSummary(step('action.customTags', { add: ['ct1'], remove: ['ct2'] }), REFS), '+My Pr −Review')
  assert.equal(nodeSummary(step('action.customTags', { add: ['gone'], remove: [] }), REFS), '+gone')
  assert.equal(nodeSummary(step('action.customTags', { add: [], remove: [] }), REFS), 'No tags yet')
  assert.equal(nodeSummary(step('action.speak', { text: 'Done\nmore' })), 'Done')
  assert.equal(nodeSummary(step('action.speak', { text: '' })), 'Nothing to say yet')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st1', prompt: '' }), REFS), 'Doctor Chopper')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st1', prompt: 'Look\nhere' }), REFS), 'Doctor Chopper: Look')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st9', prompt: '' }), REFS), 'st9 (not found)')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st1', prompt: '' })), 'st1')
  assert.equal(nodeSummary(step('action.startAgent', { prompt: 'Fix it' }), REFS), 'Fix it', 'no type: as before')
})

test('problemsOf / isInvalid / listRowState with refs (W6a): a missing reference is an error; runBlocked ignores references', () => {
  const w = wf('qb', {
    nodes: [trigger(), step('action.quickButton', { buttonId: 'qb9', where: 'new' }), end()].map((n) => (n.id === 'x' ? { ...n, id: 'b1' } : n)),
    edges: [{ id: 'e1', from: { node: 'trigger', port: 'next' }, to: { node: 'b1' } }, { id: 'e2', from: { node: 'b1', port: 'next' }, to: { node: 'end' } }]
  })
  assert.equal(isInvalid(w), false, 'without refs, references are not checked')
  assert.equal(isInvalid(w, REFS), true)
  assert.ok(problemsOf(w, REFS).some((p) => p.nodeId === 'b1' && p.field === 'buttonId'))
  assert.equal(problemsOf(w, REFS), problemsOf(w, REFS), 'cached per refs object')
  assert.equal(listRowState(w, []).invalid, false)
  assert.equal(listRowState(w, [], REFS).invalid, true)
  assert.equal(runBlocked(w), null)
  const ok = { ...w, nodes: w.nodes.map((n) => (n.id === 'b1' ? { ...n, config: { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'T' } } } : n)) }
  assert.equal(isInvalid(ok, REFS), false)
})

test('sessionTypePicked: "None" takes the key away, never \'\' or null', () => {
  const g = { nodes: [step('action.startAgent', { prompt: 'p', sessionTypeId: 'st1' })], edges: [] }
  const none = setConfig(g, 'x', sessionTypePicked('')).nodes[0].config
  assert.equal('sessionTypeId' in none, false)
  assert.deepEqual(none, { prompt: 'p' })
  assert.equal(setConfig(g, 'x', sessionTypePicked('st2')).nodes[0].config.sessionTypeId, 'st2')
})

test('nodeSummary (W6a): a Global Start agent says " in Global"', () => {
  assert.equal(nodeSummary(step('action.startAgent', { prompt: 'Fix it', where: 'global' }), REFS), 'Fix it in Global')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st1', where: 'global' }), REFS), 'Doctor Chopper in Global')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st1', prompt: 'Look', where: 'global' }), REFS), 'Doctor Chopper: Look in Global')
  assert.equal(nodeSummary(step('action.startAgent', { prompt: '', where: 'global' })), 'No prompt yet in Global')
  assert.equal(nodeSummary(step('action.startAgent', { prompt: 'Fix it', where: 'worktree' })), 'Fix it')
})

test("nodeSummary (W6a): missing 'id' names a reference the project lacks by its id alone (a run's snapshot)", () => {
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb9', where: 'new' }), REFS, 'id'), 'qb9 in a new tab')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb1', where: 'new' }), REFS, 'id'), 'Linear Plan in a new tab', 'a known one keeps its label')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st9' }), REFS, 'id'), 'st9')
  assert.equal(nodeSummary(step('action.startAgent', { sessionTypeId: 'st1' }), REFS, 'id'), 'Doctor Chopper')
  assert.equal(nodeSummary(step('action.quickButton', { buttonId: 'qb9', where: 'new' }), REFS, 'notFound'), 'qb9 (not found) in a new tab')
})

// ---- Extras (W7c) ----

test('W7c: a quick button into an open Global tab: the place, its summary, and what a change of place keeps', () => {
  assert.equal(quickButtonWhereOf({ where: 'globalTab' }), 'globalTab')
  const qb = (config) => ({ ...step('action.quickButton', config), id: 'q' })
  // To it from a new tab: the new tab's title and agent go; a Global button stays
  const fromGlobal = qb({ buttonId: 'gb1', where: 'global', title: 'T', llm: { provider: 'claude' } })
  assert.deepEqual(quickButtonWhereChanged(fromGlobal, [fromGlobal], REFS, 'globalTab'), { where: 'globalTab', from: undefined, title: undefined, llm: undefined })
  // From a worktree tab: the worktree button goes too (the list is the Global one)
  const fromNew = qb({ buttonId: 'qb1', where: 'new' })
  assert.deepEqual(quickButtonWhereChanged(fromNew, [fromNew], REFS, 'globalTab'), { where: 'globalTab', from: undefined, title: undefined, llm: undefined, buttonId: '', inputs: undefined })
  // Away from it: its tab title goes
  const back = qb({ buttonId: 'gb1', where: 'globalTab', tabTitle: 'Claude' })
  assert.deepEqual(quickButtonWhereChanged(back, [back], REFS, 'global'), { where: 'global', from: undefined, tabTitle: undefined })
  assert.deepEqual(quickButtonWhereChanged(back, [back], REFS, 'step'), { where: 'step', title: undefined, llm: undefined, tabTitle: undefined, buttonId: '', inputs: undefined })
  // An agent of an earlier step goes when going to it from 'step'
  const fromStep = qb({ buttonId: 'gb1', where: 'step', from: 'ga', agent: 'luffy' })
  assert.deepEqual(quickButtonWhereChanged(fromStep, [fromStep], REFS, 'globalTab'), { where: 'globalTab', from: undefined, agent: undefined, title: undefined, llm: undefined })
  // Summaries
  assert.equal(nodeSummary(back, REFS), 'Request Changes in Global tab “Claude”')
  assert.equal(nodeSummary(qb({ buttonId: 'gb1', where: 'globalTab', tabTitle: '  ' }), REFS), 'Request Changes in an open Global tab')
  assert.equal(nodeSummary(qb({ buttonId: 'qb1', where: 'globalTab', tabTitle: 'Claude' }), REFS), 'qb1 (not found) in Global tab “Claude”', 'a worktree button under an open Global tab')
})

test('W7c: the ticket trigger by scope: its card line, the scope switch, the providers that can search', () => {
  const t = (config) => ({ id: 'trigger', kind: 'trigger.ticket', position: { x: 0, y: 0 }, config })
  assert.equal(nodeSummary(t({ scope: 'any', provider: 'linear', statuses: ['In Review', 'Todo'], assignedToMe: true })), 'Any ticket → In Review, Todo · mine')
  assert.equal(nodeSummary(t({ scope: 'any', provider: 'linear', statuses: ['Done'] })), 'Any ticket → Done')
  assert.equal(nodeSummary(t({ scope: 'any', provider: 'linear', statuses: [] })), 'Any ticket: no status yet')
  assert.equal(nodeSummary(t({ to: ['Done'] })), 'Ticket → Done', 'linked: unchanged')
  assert.equal(nodeSummary(t({ scope: 'linked', to: ['Done'], from: ['Todo'] })), 'Ticket Todo → Done')
  // The list row's first part
  const w = (config) => ({ nodes: [t(config)] })
  assert.equal(triggerSummary(w({ scope: 'any', provider: 'linear', statuses: ['In Review'] })), 'Any ticket in In Review')
  assert.equal(triggerSummary(w({ scope: 'any', provider: 'linear', statuses: ['In Review', 'Todo'], assignedToMe: true })), 'Any ticket in In Review, Todo · mine')
  assert.equal(triggerSummary(w({ to: ['Done'] })), 'Ticket → Done', 'linked: the card line, as before')
  // The scope switch
  assert.deepEqual(ticketScopeChanged({ to: ['Done'], from: ['Todo'] }, 'any', 'linear'), { scope: 'any', provider: 'linear', statuses: ['Done'], to: undefined, from: undefined })
  assert.deepEqual(ticketScopeChanged({ to: [] }, 'any'), { scope: 'any', provider: '', statuses: [], to: undefined, from: undefined }, 'no provider can search yet')
  assert.deepEqual(ticketScopeChanged({ scope: 'any', provider: 'linear', statuses: ['Done'], assignedToMe: true }, 'linked'), { scope: undefined, provider: undefined, statuses: undefined, assignedToMe: undefined, to: ['Done'] })
  // The provider choice
  const providers = [{ id: 'linear', name: 'Linear', canSearch: true }, { id: 'azure-devops', name: 'Azure DevOps', canSearch: false }]
  assert.deepEqual(searchProviderChoices(providers, 'linear'), [{ id: 'linear', label: 'Linear' }])
  assert.deepEqual(searchProviderChoices(providers, ''), [{ id: 'linear', label: 'Linear' }])
  assert.deepEqual(searchProviderChoices(providers, 'azure-devops'), [{ id: 'linear', label: 'Linear' }, { id: 'azure-devops', label: "Azure DevOps (can't search tickets)" }])
  assert.deepEqual(searchProviderChoices(providers, 'jira'), [{ id: 'linear', label: 'Linear' }, { id: 'jira', label: 'jira (not on in this project)' }])
  assert.deepEqual(searchProviderChoices([], ''), [])
})

test('W7c: the any-ticket trigger\'s provider select and statuses', () => {
  const providers = [{ id: 'linear', name: 'Linear', canSearch: true }, { id: 'azure-devops', name: 'Azure DevOps', canSearch: false }]
  assert.deepEqual(searchProviderSelect({ providers }, 'linear'), { options: [{ id: 'linear', label: 'Linear' }], hint: null })
  assert.deepEqual(searchProviderSelect({ providers: [providers[1]] }, ''), { options: [], hint: 'No ticket provider on in this project can search tickets' })
  assert.deepEqual(searchProviderSelect(null, 'linear'), { options: [{ id: 'linear', label: 'linear' }], hint: 'Asking the server for the ticket providers…' }, 'asking: the stored one as it is')
  assert.deepEqual(searchProviderSelect(null, ''), { options: [], hint: 'Asking the server for the ticket providers…' })
  assert.deepEqual(searchProviderSelect({ failed: 'offline' }, 'linear'), { options: [{ id: 'linear', label: 'linear' }], hint: "Couldn't list the ticket providers: offline" })
  assert.deepEqual(searchProviderSelect({ unsupported: "This server can't search tickets: update it" }, ''), { options: [], hint: "This server can't search tickets: update it" })
  // Statuses ticked and unticked, on the cleaned names
  assert.deepEqual(ticketAnyStatusesWith({ statuses: [' Todo '] }, 'Done', true), ['Todo', 'Done'])
  assert.deepEqual(ticketAnyStatusesWith({ statuses: ['Todo', 'Done'] }, 'Todo', false), ['Done'])
  assert.deepEqual(ticketAnyStatusesWith({ statuses: ['Todo'] }, 'Todo', true), ['Todo'])
  assert.deepEqual(ticketAnyStatusesWith({}, 'Todo', true), ['Todo'])
})

test('nodeSummary: Read ticket names its ticket', () => {
  assert.equal(nodeSummary({ id: 'read1', kind: 'action.readTicket', position: { x: 0, y: 0 }, config: { ticket: '{{ inputs.ticket }}' } }), 'Read {{ inputs.ticket }}')
  assert.equal(nodeSummary({ id: 'read1', kind: 'action.readTicket', position: { x: 0, y: 0 }, config: { ticket: '' } }), 'No ticket yet')
})

test('draftFromWorkflow and duplicateDraft carry notes and frames', () => {
  const note = { id: 'n1', position: { x: 0, y: 0 }, size: { w: 200, h: 120 }, text: 'x', color: 'yellow' }
  const w = { id: 'w1', name: 'A', enabled: false, version: 1, inputs: [], nodes: [], edges: [], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1, notes: [note] }
  assert.deepEqual(draftFromWorkflow(w).notes, [note])
  assert.equal('frames' in draftFromWorkflow(w), false)
  assert.deepEqual(duplicateDraft(w, ['A']).notes, [note])
})

test('nodeSummary: Set ticket assignee names who', () => {
  const n = (config) => nodeSummary({ id: 'assign1', kind: 'action.setTicketAssignee', position: { x: 0, y: 0 }, config })
  assert.equal(n({ assignee: 'me' }), 'Assign to me')
  assert.equal(n({}), 'Assign to me')
  assert.equal(n({ assignee: 'nobody' }), 'Unassign the ticket')
  assert.equal(n({ assignee: 'person', person: '{{ inputs.who }}' }), 'Assign to {{ inputs.who }}')
  assert.equal(n({ assignee: 'person', person: '' }), 'No person yet')
})

test('nodeSummary: Run workflow names its target and whether it waits', () => {
  const n = (config) => ({ id: 'x', kind: 'action.runWorkflow', position: { x: 0, y: 0 }, config })
  const review = { id: 'w2', name: 'Review', inputs: [], nodes: [{ kind: 'trigger.manual', config: {} }] }
  const refs = workflowRefsOf({ workflows: [review] })
  assert.equal(nodeSummary(n({ workflowId: 'w2', wait: true }), refs), 'Runs Review · waits')
  assert.equal(nodeSummary(n({ workflowId: 'w2' }), refs), 'Runs Review')
  assert.equal(nodeSummary(n({ workflowId: 'nope' }), refs), "Runs a workflow that's gone")
  assert.equal(nodeSummary(n({}), refs), 'No workflow yet')
})

test('canRunWorkflowsOn (2c-1): home rows; worker rows only on a 2c-1 home and while the worker is online', () => {
  const f = { workflows: true, workerWorkflows: true }
  assert.equal(canRunWorkflowsOn({ branch: 'b' }, false, f), true)
  assert.equal(canRunWorkflowsOn({ branch: null }, false, f), false, 'no branch')
  assert.equal(canRunWorkflowsOn({ branch: 'b' }, true, f), false, 'missing')
  assert.equal(canRunWorkflowsOn({ branch: 'b', worker: { id: 'w', name: 'mac' } }, false, f), true)
  assert.equal(canRunWorkflowsOn({ branch: 'b', worker: { id: 'w', name: 'mac' }, workerOffline: true }, false, f), false, 'offline worker')
  assert.equal(canRunWorkflowsOn({ branch: 'b', worker: { id: 'w', name: 'mac' } }, false, { workflows: true, workerWorkflows: false }), false, 'older home')
  assert.equal(canRunWorkflowsOn({ branch: 'b' }, false, { workflows: false, workerWorkflows: true }), false)
})
