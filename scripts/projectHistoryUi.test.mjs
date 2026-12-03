// scripts/projectHistoryUi.test.mjs: the History page's pure helpers (src/renderer/src/projectHistory.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_FILTERS, feedQuery, matchesFilters, subjectTarget, filtersKey, historyTypes, availableFilters, toggledFilters, withoutRepo } from '../src/renderer/src/projectHistory.ts'
import { v2Features } from '../src/renderer/src/backendFeatures.ts'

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
  assert.deepEqual(subjectTarget(s('workflow', 'workflow.run'), new Set(['i'])), { kind: 'workflow', workflowId: 'i' }, 'a workflow in the project opens on the Workflows page')
  assert.equal(subjectTarget(s('workflow', 'workflow.run'), new Set(['other'])), null, 'a deleted workflow leads nowhere')
  assert.equal(subjectTarget(s('workflow', 'workflow.run'), null), null, 'no Workflows page in this window: nowhere')
  assert.equal(subjectTarget(s('workflow', 'workflow.run')), null, 'no workflows known: nowhere')
  assert.equal(subjectTarget({ id: 'x', at: 1, kind: 'status', actor: { kind: 'user' } }), null, 'a worktree event without its branch leads nowhere')
})

test('filtersKey changes with any filter (a reload key)', () => {
  assert.notEqual(filtersKey(DEFAULT_FILTERS), filtersKey({ ...DEFAULT_FILTERS, level: 1 }))
  assert.notEqual(filtersKey(DEFAULT_FILTERS), filtersKey({ ...DEFAULT_FILTERS, actor: 'trek' }))
  assert.equal(filtersKey(DEFAULT_FILTERS), filtersKey({ ...DEFAULT_FILTERS }))
  assert.equal(filtersKey({ ...DEFAULT_FILTERS, types: ['task', 'worktree'] }), filtersKey({ ...DEFAULT_FILTERS, types: ['worktree', 'task'] }))
})

test('the workflow type only with the workflows capability: its chip, and in a types request', () => {
  const old = v2Features(['history', 'projectHistory'])
  const now = v2Features(['history', 'projectHistory', 'workflows'])
  assert.deepEqual([old.workflows, now.workflows], [false, true])
  assert.deepEqual(historyTypes(old), ['worktree', 'automation', 'task', 'session'])
  assert.deepEqual(historyTypes(now), ['worktree', 'automation', 'workflow', 'task', 'session'])
  const oldTypes = historyTypes(old)
  assert.deepEqual(feedQuery(availableFilters(DEFAULT_FILTERS, oldTypes), undefined, oldTypes), { level: 2 }, 'every type the server knows: none sent')
  assert.deepEqual(feedQuery(availableFilters({ ...DEFAULT_FILTERS, types: ['workflow', 'task'] }, oldTypes), undefined, oldTypes), { level: 2, types: ['task'] })
  assert.deepEqual(availableFilters({ ...DEFAULT_FILTERS, types: ['workflow'] }, oldTypes).types, oldTypes, 'nothing left: every type it knows')
  assert.deepEqual(feedQuery({ ...DEFAULT_FILTERS, types: ['workflow'] }), { level: 2, types: ['workflow'] })
})

test('stored filters keep choices in terms of every type: a type this server lacks stays on', () => {
  const oldTypes = ['worktree', 'automation', 'task', 'session']
  const shown = availableFilters(DEFAULT_FILTERS, oldTypes)
  const off = toggledFilters(shown, 'task', oldTypes)
  assert.deepEqual(off.types, ['worktree', 'automation', 'workflow', 'session'], 'workflow stays on in storage')
  assert.deepEqual(availableFilters(off, oldTypes).types, ['worktree', 'automation', 'session'])
  assert.deepEqual(toggledFilters(availableFilters(off, oldTypes), 'task', oldTypes).types, ['worktree', 'automation', 'workflow', 'task', 'session'])
  const one = availableFilters({ ...DEFAULT_FILTERS, types: ['task'] }, oldTypes)
  assert.equal(toggledFilters(one, 'task', oldTypes), null, 'the last type shown stays on')
  assert.deepEqual(toggledFilters(DEFAULT_FILTERS, 'workflow', ['worktree', 'automation', 'workflow', 'task', 'session']).types, ['worktree', 'automation', 'task', 'session'])
})

test('a stale repository filter is stored without its repository, its types untouched', () => {
  const chosen = { ...DEFAULT_FILTERS, types: ['workflow', 'task'], repoId: 'gone', branch: 'b' }
  assert.deepEqual(withoutRepo(chosen), { ...chosen, repoId: null, branch: null })
})
