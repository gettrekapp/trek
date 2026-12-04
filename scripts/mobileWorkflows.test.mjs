// The phone's Workflows screens (W4b), their pure parts: the shared run words and Run form rules
// (src/shared/workflows/runs.ts, which the desktop re-exports), and apps/mobile/src/logic/workflows.ts
// (the list's cards and waiting cards, a workflow's runs and their paging, the Run sheet's worktree
// choices, fields, local checks and refusals, and the run view's step rows and step sheet).
import test from 'node:test'
import assert from 'node:assert/strict'
import * as sharedRuns from '../src/shared/workflows/runs.ts'
import * as desktopWorkflows from '../src/renderer/src/workflows.ts'
import * as desktopRuns from '../src/renderer/src/workflowRuns.ts'

test('shared run words and Run form rules: one copy, the desktop re-exports it', () => {
  assert.equal(desktopWorkflows.runInputsFrom, sharedRuns.runInputsFrom)
  assert.equal(desktopWorkflows.initialRunForm, sharedRuns.initialRunForm)
  assert.equal(desktopWorkflows.startedByText, sharedRuns.startedByText)
  assert.equal(desktopRuns.answeredByText, sharedRuns.answeredByText)
  assert.equal(sharedRuns.startedByText({ by: 'schedule' }), 'Started by its schedule')
  assert.equal(sharedRuns.answeredByText('phone'), 'Answered on phone')
  const defs = [{ key: 'n', label: 'N', type: 'number', required: true }]
  assert.deepEqual(sharedRuns.runInputsFrom({ n: ' 4 ' }, defs), { inputs: { n: 4 }, errors: {} })
})
