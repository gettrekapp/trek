// scripts/workflowHeldEvents.test.mjs — 2c-2a: PR and ticket events held while a worker is offline, and their history lines
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HeldEvents, heldMarkFile } from '../server/src/workflows/heldEvents.ts'
import { recordHeldLine } from '../server/src/workflows/history.ts'
import { HistoryStore } from '../server/src/history/store.ts'
import { describeEvent } from '../src/shared/historyText.ts'
import { historyLevel } from '../src/shared/historyLevel.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-held-')); dirs.push(d); return d }

const held = (over = {}) => ({
  projectId: 'p1', workflowId: 'w1', workflowName: 'On PR', worktreeId: 'kw', repoId: 'r1', branch: 'feat/mac', workerId: 'wk1', workerName: 'mac-mini', what: 'PR event',
  subject: { repositoryId: 'r1', worktreeId: 'kw' }, fields: { kind: 'pr', test: false, event: 'checksFailed', checks: ['build'], comments: 0 }, by: 'pr', ...over
})

test('hold keeps one event per (project, workflow, worktree), newest wins, with one waiting line', () => {
  const lines = []
  const h = new HeldEvents({ line: (mark, text) => lines.push([mark.workflowId, text]) })
  h.hold(held())
  h.hold(held({ fields: { kind: 'pr', test: false, event: 'merged', checks: [], comments: 0 } }))
  h.hold(held({ workflowId: 'w2' }))
  assert.equal(h.size(), 2)
  assert.deepEqual(h.list('p1').map((e) => [e.workflowId, e.fields.event]), [['w1', 'merged'], ['w2', 'checksFailed']])
  assert.deepEqual(lines, [['w1', 'PR event for feat/mac waiting for mac-mini'], ['w2', 'PR event for feat/mac waiting for mac-mini']])
  assert.deepEqual(h.list('p2'), [])
})

test('release and drop take the event out with their line; forgetProject is silent', () => {
  const lines = []
  const h = new HeldEvents({ line: (mark, text) => lines.push(text) })
  h.hold(held())
  h.hold(held({ workflowId: 'w2', what: 'ticket event', fields: { kind: 'ticket', test: false, from: 'a', to: 'b', byWorkflow: false }, by: 'ticket', ticketId: 'ENG-7' }))
  h.hold(held({ projectId: 'p2' }))
  h.release(h.list('p1')[0])
  h.drop(h.list('p1')[0], 'the workflow is off')
  assert.deepEqual(lines.slice(3), ['PR event for feat/mac started', 'Held ticket event for feat/mac dropped: the workflow is off'])
  h.forgetProject('p2')
  assert.equal(h.size(), 0)
  assert.equal(lines.length, 5)
})

test('the marks file: what is held is saved without its trigger fields; recover writes a restart line for each and empties it', () => {
  const path = join(tempDir(), 'workflow-runs-held.json')
  const first = new HeldEvents({ line() {}, marks: heldMarkFile(path) })
  first.hold(held())
  first.hold(held({ workflowId: 'w2', branch: 'feat/b', what: 'ticket event' }))
  const saved = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(saved.length, 2)
  assert.equal('fields' in saved[0] || 'subject' in saved[0], false, 'no trigger fields on disk')
  const lines = []
  const restarted = new HeldEvents({ line: (mark, text) => lines.push([mark.workflowId, text]), marks: heldMarkFile(path) })
  restarted.recover()
  assert.deepEqual(lines, [['w1', 'Held PR event for feat/mac dropped: home restarted'], ['w2', 'Held ticket event for feat/b dropped: home restarted']])
  assert.equal(existsSync(path), false)
  restarted.recover()
  assert.equal(lines.length, 2, 'once')
})

test('recover: a marks file that cannot be emptied is logged, not thrown (the server still starts)', () => {
  const lines = []
  const marks = { load: () => [held()], save: () => { throw new Error('read-only disk') } }
  const h = new HeldEvents({ line: (mark, text) => lines.push(text), marks })
  const errors = []
  const original = console.error
  console.error = (m) => errors.push(m)
  try {
    assert.doesNotThrow(() => h.recover())
  } finally {
    console.error = original
  }
  assert.deepEqual(lines, ['Held PR event for feat/mac dropped: home restarted'])
  assert.match(errors.join('\n'), /read-only disk/)
})

test('heldMarkFile: a missing, corrupt or odd file loads as nothing usable', () => {
  const dir = tempDir()
  assert.deepEqual(heldMarkFile(join(dir, 'none.json')).load(), [])
  writeFileSync(join(dir, 'bad.json'), '{nope')
  assert.deepEqual(heldMarkFile(join(dir, 'bad.json')).load(), [])
  writeFileSync(join(dir, 'odd.json'), JSON.stringify([{ projectId: 'p1' }, 7, { ...held(), fields: undefined, subject: undefined }]))
  assert.deepEqual(heldMarkFile(join(dir, 'odd.json')).load().map((m) => m.workflowId), ['w1'])
})

test('recordHeldLine: a workflow.held entry on the workflow, with its branch as context, shown as its text at level 2', () => {
  const history = new HistoryStore(tempDir())
  recordHeldLine(history, held(), 'PR event for feat/mac waiting for mac-mini', 9_000)
  const [e] = history.feed('p1', { types: ['workflow'], level: 3 }).events
  assert.deepEqual({ ...e, id: 'x' }, {
    id: 'x', at: 9_000, kind: 'workflow.held', actor: { kind: 'trek' },
    subject: { type: 'workflow', id: 'w1', name: 'On PR' }, context: { repoId: 'r1', branch: 'feat/mac' }, to: { text: 'PR event for feat/mac waiting for mac-mini' }
  })
  assert.match(e.id, /^workflow-held:/)
  assert.equal(describeEvent(e), 'PR event for feat/mac waiting for mac-mini')
  assert.equal(historyLevel(e), 2)
  recordHeldLine(undefined, held(), 'x', 1)
})
