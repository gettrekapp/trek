// scripts/serverProjectHistory.test.mjs: the project history: subject recording, what each change records, history.list's feed and get_project_history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryStore } from '../server/src/history/store.ts'
import { BY_TREK, recordSubject } from '../server/src/history/record.ts'
import { removeDir } from './testPlatform.mjs'

function storeFor(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-project-history-')))
  t.after(() => removeDir(dir))
  return new HistoryStore(join(dir, 'history'))
}
const subject = { type: 'task', id: 't1', name: 'Fix it' }

test('recordSubject records with the context attribution, an explicit one, and context fields', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', subject, 'task.created')
  recordSubject({ history }, 'p', subject, 'task.started', { context: { repoId: 'r', branch: 'task/fix-it' } }, BY_TREK)
  const [started, created] = history.feed('p').events
  assert.deepEqual([created.kind, created.actor, created.subject], ['task.created', { kind: 'user' }, subject])
  assert.deepEqual([started.kind, started.actor, started.context, started.repoId], ['task.started', { kind: 'trek' }, { repoId: 'r', branch: 'task/fix-it' }, undefined])
  recordSubject({}, 'p', subject, 'task.created') // no store: nothing, no throw
})

test('recordSubject folds a quick edit by the same actor into the subject\'s newest edit', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', subject, 'task.edited', {}, undefined, 1000)
  recordSubject({ history }, 'p', { ...subject, name: 'Fix it now' }, 'task.edited', {}, undefined, 2000)
  let events = history.feed('p').events
  assert.equal(events.length, 1)
  assert.deepEqual([events[0].at, events[0].subject.name], [2000, 'Fix it now'])
  recordSubject({ history }, 'p', subject, 'task.edited', {}, undefined, 2000 + 5 * 60_000)
  events = history.feed('p').events
  assert.equal(events.length, 2, 'outside the window: a new entry')
})

test('recordSubject clamps the name and detail', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', { ...subject, name: 'n'.repeat(500) }, 'task.created', { detail: 'd'.repeat(5000) })
  const [e] = history.feed('p').events
  assert.equal(e.subject.name.length, 200)
  assert.equal(e.detail.length, 2000)
})

test('recordSubject drops an empty-branch context and an empty reason instead of failing', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', subject, 'task.started', { context: { repoId: 'r', branch: '' } }, { actor: { kind: 'user' }, reason: '' })
  const [e] = history.feed('p').events
  assert.deepEqual([e.context, e.reason], [undefined, undefined])
})
