// scripts/projectHistoryUi.test.mjs: the History page's pure helpers (src/renderer/src/projectHistory.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_FILTERS, feedQuery, matchesFilters, subjectTarget, filtersKey } from '../src/renderer/src/projectHistory.ts'

const w = (over = {}) => ({ id: 'w', at: 1, repoId: 'r', branch: 'feat', kind: 'status', actor: { kind: 'user' }, ...over })
const s = (type, kind, over = {}) => ({ id: 's', at: 1, kind, actor: { kind: 'mcp' }, subject: { type, id: 'i', name: 'N' }, ...over })

test('DEFAULT_FILTERS: Changes, every type, every repo, anyone', () => {
  assert.deepEqual(DEFAULT_FILTERS, { level: 2, types: ['worktree', 'automation', 'workflow', 'task', 'session'], repoId: null, branch: null, actor: null })
})

test('feedQuery sends only what narrows', () => {
  assert.deepEqual(feedQuery(DEFAULT_FILTERS), { level: 2 })
  assert.deepEqual(feedQuery({ ...DEFAULT_FILTERS, types: ['task'], repoId: 'r', branch: 'feat', actor: 'mcp' }, 'b4'),
    { level: 2, types: ['task'], repoId: 'r', branch: 'feat', actor: 'mcp', before: 'b4' })
  assert.deepEqual(feedQuery({ ...DEFAULT_FILTERS, branch: 'feat' }), { level: 2 }, 'a branch without its repository is not sent')
})

test('matchesFilters decides whether a live entry joins the list', () => {
  assert.equal(matchesFilters(w(), DEFAULT_FILTERS), true)
  assert.equal(matchesFilters(w({ kind: 'prWatch.on' }), DEFAULT_FILTERS), false, 'level 3 hidden at Changes')
  assert.equal(matchesFilters(s('session', 'session.started'), { ...DEFAULT_FILTERS, level: 3 }), true)
  assert.equal(matchesFilters(s('task', 'task.created'), { ...DEFAULT_FILTERS, types: ['worktree'] }), false)
  assert.equal(matchesFilters(w(), { ...DEFAULT_FILTERS, repoId: 'other' }), false)
  assert.equal(matchesFilters(s('task', 'task.started', { context: { repoId: 'r', branch: 'feat' } }), { ...DEFAULT_FILTERS, repoId: 'r', branch: 'feat' }), true)
  assert.equal(matchesFilters(s('task', 'task.created'), { ...DEFAULT_FILTERS, repoId: 'r' }), false, 'no context: not in a repo filter')
  assert.equal(matchesFilters(w(), { ...DEFAULT_FILTERS, repoId: 'r', branch: 'other' }), false)
  assert.equal(matchesFilters(w(), { ...DEFAULT_FILTERS, actor: 'mcp' }), false)
})

test('subjectTarget: where a chip leads', () => {
  assert.deepEqual(subjectTarget(w()), { kind: 'worktree', repoId: 'r', branch: 'feat' })
  assert.deepEqual(subjectTarget(s('automation', 'automation.run')), { kind: 'page', page: 'automations' })
  assert.deepEqual(subjectTarget(s('task', 'task.completed')), { kind: 'page', page: 'tasks' })
  assert.deepEqual(subjectTarget(s('session', 'session.started')), { kind: 'session', sessionId: 'i' })
  assert.equal(subjectTarget({ id: 'x', at: 1, kind: 'status', actor: { kind: 'user' } }), null, 'a worktree event without its branch leads nowhere')
})

test('filtersKey changes with any filter (a reload key)', () => {
  assert.notEqual(filtersKey(DEFAULT_FILTERS), filtersKey({ ...DEFAULT_FILTERS, level: 1 }))
  assert.notEqual(filtersKey(DEFAULT_FILTERS), filtersKey({ ...DEFAULT_FILTERS, actor: 'trek' }))
  assert.equal(filtersKey(DEFAULT_FILTERS), filtersKey({ ...DEFAULT_FILTERS }))
  assert.equal(filtersKey({ ...DEFAULT_FILTERS, types: ['task', 'worktree'] }), filtersKey({ ...DEFAULT_FILTERS, types: ['worktree', 'task'] }))
})
