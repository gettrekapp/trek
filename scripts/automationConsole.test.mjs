// scripts/automationConsole.test.mjs — which run tab the Automations page shows, and its rows' marks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { consoleTab, isRunTab, runFlags, runMarks, runTabOf, shownAutomationId } from '../src/renderer/src/automationConsole.ts'

const auto = (id) => ({ kind: 'automation', automationId: id })
const t = (over = {}) => ({ worktreeId: '__global__', status: 'idle', ...over })
const terminals = {
  g1: t({ status: 'attention' }),
  r1: t({ context: auto('a1') }),
  r2: t({ context: auto('a2'), status: 'attention' })
}
const automations = [
  { id: 'a0', enabled: false },
  { id: 'a1', enabled: true },
  { id: 'a2', enabled: true }
]
const project = { automations }

test('isRunTab: only a tab with an automation context', () => {
  assert.equal(isRunTab(terminals.r1), true)
  assert.equal(isRunTab(terminals.g1), false)
  assert.equal(isRunTab(undefined), false)
})

test("runTabOf: the automation's run tab, or undefined", () => {
  assert.equal(runTabOf('a2', terminals), 'r2')
  assert.equal(runTabOf('a0', terminals), undefined)
  assert.equal(runTabOf('a1', { ...terminals, r1: undefined }), undefined)
})

test("shownAutomationId: the chosen one while it exists, else the list's first (paused ones last)", () => {
  assert.equal(shownAutomationId(automations, 'a2'), 'a2')
  assert.equal(shownAutomationId(automations, 'gone'), 'a1')
  assert.equal(shownAutomationId(automations, null), 'a1')
  assert.equal(shownAutomationId([], null), undefined)
  assert.equal(shownAutomationId(undefined, 'a1'), undefined)
})

test('consoleTab: the shown run tab only while the Automations page is open', () => {
  const base = { projectPage: 'automations', automationChosen: 'a2', project, terminals }
  assert.equal(consoleTab(base), 'r2')
  assert.equal(consoleTab({ ...base, automationChosen: null }), 'r1')
  assert.equal(consoleTab({ ...base, automationChosen: 'a0' }), null, 'never ran')
  assert.equal(consoleTab({ ...base, projectPage: 'settings' }), null)
  assert.equal(consoleTab({ ...base, projectPage: null }), null)
  assert.equal(consoleTab({ ...base, project: null }), null)
  assert.equal(consoleTab({ ...base, automationEditing: true }), null, 'the editor in the detail’s place')
})

test("runMarks and runFlags: attention and decisions of the run tabs only", () => {
  const decisions = { r1: { terminalId: 'r1' }, g1: { terminalId: 'g1' } }
  assert.deepEqual(runMarks('a1', terminals, decisions), { attention: false, decision: true })
  assert.deepEqual(runMarks('a2', terminals, decisions), { attention: true, decision: false })
  assert.deepEqual(runMarks('a0', terminals, decisions), { attention: false, decision: false })
  assert.deepEqual(runFlags(terminals, decisions), { attention: true, decisions: 1 })
  assert.deepEqual(runFlags({ g1: terminals.g1 }, decisions), { attention: false, decisions: 0 })
})
