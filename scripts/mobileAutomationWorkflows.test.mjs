// scripts/mobileAutomationWorkflows.test.mjs — the phone's automations that run a workflow (automationWorkflows): its
// line in the prompt's place, its card, its runs that open workflow runs, Run now's refusal, and a save that leaves it be.
import test from 'node:test'
import assert from 'node:assert/strict'
import { automationCard, automationInput, runNowRefusal, runRows, workflowLine } from '../apps/mobile/src/logic/automations.ts'
import { ClientError } from '../src/shared/client/index.ts'

const T = Date.UTC(2026, 0, 5, 9, 0)
const auto = (over = {}) => ({ id: 'a', name: 'Nightly', prompt: '', schedule: { cron: '0 9 * * *', tz: 'UTC' }, enabled: true, createdAt: T, lastSlot: T, history: [], workflow: { workflowId: 'w1', worktree: { repoId: 'r1', branch: 'main' }, inputs: { target: 'api' } }, ...over })
const workflows = [{ id: 'w1', name: 'Nightly checks' }]

test('workflowLine: the workflow by name and its branch; a deleted one says so; none for a prompt automation', () => {
  assert.equal(workflowLine(auto(), workflows), 'Runs workflow Nightly checks on main')
  assert.equal(workflowLine(auto({ workflow: { workflowId: 'gone' } }), workflows), 'Runs workflow a deleted workflow')
  assert.equal(workflowLine(auto({ workflow: undefined }), workflows), null)
})

test('automationCard: a workflow automation\'s card names its workflow where an agent would be', () => {
  assert.equal(automationCard(auto(), T, [], workflows).agent, 'Runs workflow Nightly checks on main')
})

test('runRows: a run that started a workflow run opens it', () => {
  const rows = runRows(auto({ history: [{ at: T, trigger: 'schedule', outcome: 'ran', workflowRunId: 'run2' }, { at: T - 1, trigger: 'manual', outcome: 'failed', error: 'the workflow is disabled' }] }), [], T)
  assert.deepEqual(rows.map((r) => [r.workflowRunId, r.sessionId, r.error]), [['run2', undefined, undefined], [undefined, undefined, 'the workflow is disabled']])
})

test('runNowRefusal: a workflow\'s own CONFLICT is said as the server says it', () => {
  assert.equal(runNowRefusal(new ClientError('CONFLICT', 'Nightly: previous run still working')), 'The previous run is still working.')
  assert.equal(runNowRefusal(new ClientError('CONFLICT', 'Nightly checks is already running on this worktree')), 'Nightly checks is already running on this worktree')
})

test('automationInput: On / Off sends no workflow field, so the server keeps it', () => {
  assert.equal('workflow' in automationInput(auto(), { enabled: false }), false)
})
