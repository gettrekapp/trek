// scripts/learnSuggestions.test.mjs — Suggest improvements (learn plugin): a suggestion's field and draft
// checks, and its store (suggestions.json: suggestions and the sessions a suggestion pass read).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDraft, checkSuggestionInput } from '../plugins/learn/server/drafts.ts'
import { createSuggestionStore } from '../plugins/learn/server/suggestionStore.ts'

const bad = (re) => (e) => e.code === 'BAD_REQUEST' && re.test(e.message)

test('checkDraft: each target, trimmed, with its fields checked', () => {
  assert.deepEqual(checkDraft('quick-button', { list: 'global', label: ' Test ', text: 'Run npm test\n' }), { list: 'global', label: 'Test', text: 'Run npm test' })
  assert.throws(() => checkDraft('quick-button', { list: 'side', label: 'T', text: 'x' }), bad(/draft\.list/))
  assert.throws(() => checkDraft('quick-button', { list: 'worktree', label: 'a'.repeat(41), text: 'x' }), bad(/draft\.label/))
  assert.throws(() => checkDraft('quick-button', { list: 'worktree', label: 'two\nlines', text: 'x' }), bad(/one line/))
  assert.throws(() => checkDraft('quick-button', { list: 'worktree', label: 'T', text: '  ' }), bad(/draft\.text/))
  assert.deepEqual(checkDraft('automation', { name: 'PR check', prompt: 'Check PRs', cron: '0 9 * * 1-5', timezone: 'UTC' }), { name: 'PR check', prompt: 'Check PRs', cron: '0 9 * * 1-5', timezone: 'UTC' })
  assert.deepEqual(checkDraft('automation', { name: 'PR check', prompt: 'Check PRs', cron: '0 9 * * *', timezone: '' }), { name: 'PR check', prompt: 'Check PRs', cron: '0 9 * * *' })
  assert.throws(() => checkDraft('automation', { name: 'a'.repeat(81), prompt: 'p', cron: '* * * * *' }), bad(/draft\.name/))
  assert.deepEqual(checkDraft('session-type', { name: 'Reviewer', systemPrompt: 'You review.' }), { name: 'Reviewer', systemPrompt: 'You review.' })
  assert.deepEqual(checkDraft('session-type', { name: 'Reviewer', initialMessage: 'Review the diff' }), { name: 'Reviewer', systemPrompt: '', initialMessage: 'Review the diff' })
  assert.throws(() => checkDraft('session-type', { name: 'Reviewer' }), bad(/systemPrompt or initialMessage/))
  assert.deepEqual(checkDraft('task', { title: 'Write docs' }), { title: 'Write docs', details: '' })
  assert.throws(() => checkDraft('task', 'nope'), bad(/draft must be an object/))
  assert.throws(() => checkDraft('workflow', {}), bad(/target/))
})

test('checkSuggestionInput: target, title, why, evidence; a workflow keeps its graph as given', () => {
  const base = { title: ' Run the tests ', why: 'Typed 3 times.', evidence: [{ sessionId: 't1', title: 'Claude', excerpt: 'run npm test' }] }
  const qb = checkSuggestionInput({ ...base, target: 'quick-button', draft: { list: 'worktree', label: 'Test', text: 'npm test' } })
  assert.deepEqual(qb, { target: 'quick-button', title: 'Run the tests', why: 'Typed 3 times.', evidence: base.evidence, draft: { list: 'worktree', label: 'Test', text: 'npm test' } })
  const graph = { name: 'Review', nodes: [], edges: [] }
  assert.equal(checkSuggestionInput({ ...base, target: 'workflow', draft: graph }).draft, graph)
  assert.throws(() => checkSuggestionInput({ ...base, target: 'workflow', draft: 'x' }), bad(/save_workflow/))
  assert.throws(() => checkSuggestionInput({ ...base, target: 'idea', draft: {} }), bad(/target must be one of/))
  assert.throws(() => checkSuggestionInput({ ...base, title: 'a'.repeat(121), target: 'task', draft: { title: 't' } }), bad(/title/))
  assert.throws(() => checkSuggestionInput({ ...base, why: '', target: 'task', draft: { title: 't' } }), bad(/why/))
  const six = Array.from({ length: 6 }, (_, i) => ({ sessionId: `t${i}`, title: 'C', excerpt: 'x' }))
  assert.throws(() => checkSuggestionInput({ ...base, evidence: six, target: 'task', draft: { title: 't' } }), bad(/evidence/))
  assert.throws(() => checkSuggestionInput({ ...base, evidence: [{ sessionId: 't', title: 'C', excerpt: 'x'.repeat(301) }], target: 'task', draft: { title: 't' } }), bad(/excerpt/))
  assert.deepEqual(checkSuggestionInput({ ...base, evidence: undefined, target: 'task', draft: { title: 't' } }).evidence, [])
})

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-suggestions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const clock = () => {
  let n = 0
  return () => new Date(Date.UTC(2026, 11, 12, 0, 0, n++)).toISOString()
}
const sample = (title, target = 'task') => ({
  target, title, why: 'Seen twice.', evidence: [], draft: { title, details: '' }, status: 'open',
  source: { worktreeId: 'w1', branch: 'feat/x', at: '2026-12-12T00:00:00.000Z' }
})

test('suggestion store: add, list newest first, get, update, per project; survives a reload', (t) => {
  const file = join(tmp(t), 's.json')
  let n = 0
  const store = createSuggestionStore({ file, now: clock(), newId: () => `s${++n}`, warn: () => {} })
  const a = store.add('p1', sample('A'))
  const b = store.add('p1', sample('B'))
  store.add('p2', sample('C'))
  assert.deepEqual([a.id, a.createdAt === a.updatedAt], ['s1', true])
  assert.deepEqual(store.list('p1').map((s) => s.title), ['B', 'A'])
  assert.deepEqual(store.list('p3'), [])
  const u = store.update('p1', 's1', { status: 'accepted', applied: { id: 'x1', at: 'now' } })
  assert.deepEqual([u.status, u.applied, u.updatedAt > a.updatedAt], ['accepted', { id: 'x1', at: 'now' }, true])
  store.update('p1', 's2', { draft: { title: 'B2', details: 'd' } })
  assert.throws(() => store.update('p1', 'nope', { status: 'dismissed' }), (e) => e.code === 'NOT_FOUND')
  const again = createSuggestionStore({ file, warn: () => {} })
  assert.deepEqual(again.get('p1', 's2').draft, { title: 'B2', details: 'd' })
  assert.equal(again.get('p1', 'nope'), undefined)
  // Copies: changing what the store returned changes nothing stored
  again.get('p1', 's2').title = 'changed'
  assert.equal(again.get('p1', 's2').title, 'B')
})

test('suggestion store: suggestedFrom marks sessions per project, apart from anything else', (t) => {
  const store = createSuggestionStore({ file: join(tmp(t), 's.json'), warn: () => {} })
  assert.equal(store.isSuggested('p1', 't1'), false)
  store.markSuggested('p1', ['t1', 't2'])
  store.markSuggested('p1', ['t2'])
  assert.deepEqual([store.isSuggested('p1', 't1'), store.isSuggested('p1', 't2'), store.isSuggested('p2', 't1')], [true, true, false])
})

test('suggestion store: an unreadable file is set aside and the store starts empty', (t) => {
  const dir = tmp(t)
  const file = join(dir, 's.json')
  writeFileSync(file, '{not json')
  const warnings = []
  const store = createSuggestionStore({ file, warn: (m) => warnings.push(m) })
  assert.deepEqual(store.list('p1'), [])
  assert.match(warnings[0], /\[learn\] suggestions file unreadable/)
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('s.json.bad-')).length, 1)
})
