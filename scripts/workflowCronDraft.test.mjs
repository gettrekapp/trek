// scripts/workflowCronDraft.test.mjs — a Schedule trigger's cron line while it is typed (src/renderer/src/workflowGraph.ts):
// the canvas autosaves and the server stores an invalid workflow off, so a half-typed line must not reach the graph.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cronDraft, cronDraftLeft, cronDraftSynced, cronDraftTyped } from '../src/renderer/src/workflowGraph.ts'

test('cronDraftTyped: a line is applied only once it is a schedule that can run (parses, runs, not too often)', () => {
  let d = cronDraft('0 9 * * 1-5')
  assert.deepEqual(d, { typed: '0 9 * * 1-5', applied: '0 9 * * 1-5' })
  // Backspacing a field away: not a schedule yet, kept here
  let r = cronDraftTyped(d, '0 9 * *', 'UTC')
  assert.equal(r.apply, false)
  assert.deepEqual(r.draft, { typed: '0 9 * *', applied: '0 9 * * 1-5' })
  d = r.draft
  // Finishing it: applied
  r = cronDraftTyped(d, '0 9 * * 1', 'UTC')
  assert.equal(r.apply, true)
  assert.deepEqual(r.draft, { typed: '0 9 * * 1', applied: '0 9 * * 1' })
  // Too often, or never: kept here while typing
  assert.equal(cronDraftTyped(r.draft, '* 9 * * 1', 'UTC').apply, false)
  assert.equal(cronDraftTyped(r.draft, '0 0 30 2 *', 'UTC').apply, false)
  // The line that is already applied: nothing to apply
  assert.equal(cronDraftTyped(r.draft, '0 9 * * 1', 'UTC').apply, false)
})

test('cronDraftLeft: leaving the field (blur, Enter) applies what was typed, invalid or not, so its problem shows', () => {
  const typed = cronDraftTyped(cronDraft('0 9 * * 1-5'), '0 9 * *', 'UTC').draft
  const r = cronDraftLeft(typed)
  assert.equal(r.apply, true)
  assert.deepEqual(r.draft, { typed: '0 9 * *', applied: '0 9 * *' })
  assert.equal(cronDraftLeft(r.draft).apply, false, 'nothing new')
})

test('cronDraftSynced: the stored line changing elsewhere (undo, redo, another window) replaces the draft; its own apply does not', () => {
  const typed = cronDraftTyped(cronDraft('0 9 * * 1-5'), '0 9 * *', 'UTC').draft
  // Stored is still what was applied: the half-typed line stays
  assert.equal(cronDraftSynced(typed, '0 9 * * 1-5'), typed)
  // Undo took the stored line elsewhere: shown as stored
  assert.deepEqual(cronDraftSynced(typed, '30 8 * * *'), { typed: '30 8 * * *', applied: '30 8 * * *' })
})
