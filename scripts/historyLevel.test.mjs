// scripts/historyLevel.test.mjs: every history kind's level (Milestones 1, Changes 2, Everything 3).
import test from 'node:test'
import assert from 'node:assert/strict'
import { historyLevel, subjectType } from '../src/shared/historyLevel.ts'
import { HISTORY_KINDS } from '../src/shared/model/history.ts'

const e = (kind, over = {}) => ({ id: 'x', at: 1, repoId: 'r', branch: 'b', kind, actor: { kind: 'user' }, ...over })
const s = (kind, type, over = {}) => ({ id: 'x', at: 1, kind, actor: { kind: 'user' }, subject: { type, id: 'i', name: 'n' }, ...over })

test('milestones', () => {
  for (const k of ['created', 'removed', 'promoted', 'demoted', 'moved.out', 'moved.in']) assert.equal(historyLevel(e(k)), 1, k)
  assert.equal(historyLevel(e('pr', { to: { text: 'https://x/pull/1' } })), 1)
  assert.equal(historyLevel(e('prWatch.off', { to: { text: 'merged' } })), 1)
  assert.equal(historyLevel(s('task.completed', 'task')), 1)
  assert.equal(historyLevel(s('task.started', 'task')), 1)
  assert.equal(historyLevel(s('automation.created', 'automation')), 1)
  assert.equal(historyLevel(s('automation.deleted', 'automation')), 1)
  assert.equal(historyLevel(s('automation.run', 'automation', { to: { text: 'failed' } })), 1)
})

test('changes', () => {
  for (const k of ['status', 'label.added', 'label.removed', 'note', 'ticket']) assert.equal(historyLevel(e(k)), 2, k)
  for (const k of ['ticket.status', 'pr.comment']) assert.equal(historyLevel(e(k)), 2, k)
  assert.equal(historyLevel(e('pr')), 2, 'unlinked')
  for (const k of ['task.created', 'task.edited', 'task.reopened', 'task.archived', 'task.unarchived', 'task.deleted']) assert.equal(historyLevel(s(k, 'task')), 2, k)
  for (const k of ['automation.edited', 'automation.enabled', 'automation.disabled']) assert.equal(historyLevel(s(k, 'automation')), 2, k)
  assert.equal(historyLevel(s('automation.run', 'automation', { to: { text: 'ran' } })), 2)
  // 2c-2a: a held trigger event's line (waiting, started, dropped)
  assert.equal(historyLevel(s('workflow.held', 'workflow', { to: { text: 'PR event for feat/mac waiting for mac-mini' } })), 2)
})

test('everything', () => {
  assert.equal(historyLevel(e('prWatch.on')), 3)
  assert.equal(historyLevel(e('prWatch.off')), 3)
  assert.equal(historyLevel(s('automation.run', 'automation', { to: { text: 'skipped' } })), 3)
  for (const k of ['session.started', 'session.closed', 'session.decision']) assert.equal(historyLevel(s(k, 'session')), 3, k)
  assert.equal(historyLevel(e('from.the.future')), 3)
})

test('every known kind has a level, and subjectType says worktree for no subject', () => {
  for (const k of HISTORY_KINDS) assert.ok([1, 2, 3].includes(historyLevel(e(k))), k)
  assert.equal(subjectType(e('created')), 'worktree')
  assert.equal(subjectType(s('task.created', 'task')), 'task')
})
