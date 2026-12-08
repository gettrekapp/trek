import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKnowledgeStore, checkEntryInput } from '../plugins/learn/server/store.ts'

const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-store-'))
  let n = 0
  const store = createKnowledgeStore({ file: join(dir, 'knowledge.json'), now: () => '2026-12-08T00:00:00.000Z', newId: () => `id${++n}`, warn: () => {} })
  return { dir, store }
}
const src = { worktreeId: 'w1', branch: 'b', sessionId: 't1', at: '2026-12-08T00:00:00.000Z' }

test('create, then update merges tags/paths and appends sources; persisted', () => {
  const { dir, store } = fresh()
  const a = store.save('p1', { kind: 'decision', title: 'Use sqlite', body: 'Why: one binary', tags: ['DB'], paths: ['src/db.ts'] }, [src])
  assert.deepEqual([a.id, a.created], ['id1', true])
  const b = store.save('p1', { id: 'id1', kind: 'decision', title: 'Use SQLite', body: 'Why: one binary.', tags: ['storage'], paths: ['src/db.ts'] }, [{ ...src, sessionId: 't2' }])
  assert.equal(b.created, false)
  const e = store.get('p1', 'id1')
  assert.deepEqual([e.title, e.tags, e.paths, e.sources.map((s) => s.sessionId)], ['Use SQLite', ['db', 'storage'], ['src/db.ts'], ['t1', 't2']])
  const again = createKnowledgeStore({ file: join(dir, 'knowledge.json'), warn: () => {} })
  assert.equal(again.get('p1', 'id1').title, 'Use SQLite')
})

test('supersedes marks the old entry; projects are separate; delete', () => {
  const { store } = fresh()
  store.save('p1', { kind: 'convention', title: 'Old', body: 'x' }, [])
  const n = store.save('p1', { kind: 'convention', title: 'New', body: 'y', supersedes: 'id1' }, [])
  assert.deepEqual([store.get('p1', 'id1').status, store.get('p1', 'id1').supersededBy], ['superseded', n.id])
  assert.deepEqual(store.list('p2'), [])
  store.delete('p1', 'id1')
  assert.equal(store.get('p1', 'id1'), undefined)
})

test('learned set: add, has, forget by worktree sessions', () => {
  const { store } = fresh()
  store.markLearned('p1', ['t1', 't2'])
  assert.deepEqual([store.isLearned('p1', 't1'), store.isLearned('p1', 't3')], [true, false])
  assert.equal(store.forget('p1', ['t1', 't9']), 1, 'only the sessions actually learned count')
  assert.equal(store.isLearned('p1', 't1'), false)
  assert.equal(store.forget('p9', ['t1']), 0, 'a project with nothing learned')
})

test('an update appends only sources it does not have yet (same session in the same worktree)', () => {
  const { store } = fresh()
  store.save('p1', { kind: 'decision', title: 'T', body: 'B' }, [src])
  store.save('p1', { id: 'id1', kind: 'decision', title: 'T', body: 'B2' }, [{ ...src, at: '2026-12-09T00:00:00.000Z' }, { ...src, worktreeId: 'w2' }, { ...src, sessionId: 't2' }, { ...src, sessionId: 't2' }])
  assert.deepEqual(store.get('p1', 'id1').sources.map((s) => `${s.worktreeId}/${s.sessionId}`), ['w1/t1', 'w2/t1', 'w1/t2'])
})

test('unknown id to update or supersede is NOT_FOUND; bad input is BAD_REQUEST', () => {
  const { store } = fresh()
  assert.throws(() => store.save('p1', { id: 'nope', kind: 'decision', title: 't', body: 'b' }, []), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => store.save('p1', { kind: 'decision', title: 't', body: 'b', supersedes: 'nope' }, []), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => checkEntryInput({ kind: 'idea', title: 't', body: 'b' }), (e) => e.code === 'BAD_REQUEST' && /kind/.test(e.message))
  assert.throws(() => checkEntryInput({ kind: 'decision', title: '', body: 'b' }), (e) => /title/.test(e.message))
  assert.throws(() => checkEntryInput({ kind: 'decision', title: 'x'.repeat(121), body: 'b' }), (e) => /title/.test(e.message))
  assert.throws(() => checkEntryInput({ kind: 'decision', title: 't', body: 'b', tags: Array.from({ length: 13 }, (_, i) => `t${i}`) }), (e) => /tags/.test(e.message))
})

test('a malformed file is kept aside and the store starts empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-store-'))
  const file = join(dir, 'knowledge.json')
  writeFileSync(file, '{not json')
  const warns = []
  const store = createKnowledgeStore({ file, warn: (m) => warns.push(m) })
  assert.deepEqual(store.list('p1'), [])
  assert.ok(readdirSync(dir).some((f) => f.startsWith('knowledge.json.bad-')))
  assert.equal(warns.length, 1)
  store.save('p1', { kind: 'decision', title: 't', body: 'b' }, [])
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).projects.p1.entries.length, 1)
})

test('replaceLists sets tags/paths to the input lists instead of merging', () => {
  const { store } = fresh()
  store.save('p1', { kind: 'decision', title: 't', body: 'b', tags: ['a', 'b'], paths: ['x.ts'] }, [])
  store.save('p1', { id: 'id1', kind: 'decision', title: 't', body: 'b', tags: ['a'], paths: [] }, [], { replaceLists: true })
  const e = store.get('p1', 'id1')
  assert.deepEqual([e.tags, e.paths], [['a'], []])
})

test('a merge past the limits is BAD_REQUEST and changes nothing', () => {
  const { store } = fresh()
  const tags = (from, n) => Array.from({ length: n }, (_, i) => `t${from + i}`)
  store.save('p1', { kind: 'decision', title: 't', body: 'b', tags: tags(0, 8) }, [])
  assert.throws(() => store.save('p1', { id: 'id1', kind: 'decision', title: 'changed', body: 'b', tags: tags(8, 5) }, [src]), (e) => e.code === 'BAD_REQUEST' && /tags: at most 12 after merging with the entry's 8/.test(e.message))
  const paths = (from, n) => Array.from({ length: n }, (_, i) => `p${from + i}.ts`)
  store.save('p1', { kind: 'decision', title: 'u', body: 'b', paths: paths(0, 15) }, [])
  assert.throws(() => store.save('p1', { id: 'id2', kind: 'decision', title: 'u', body: 'b', paths: paths(15, 6) }, []), (e) => e.code === 'BAD_REQUEST' && /paths/.test(e.message))
  const e = store.get('p1', 'id1')
  assert.deepEqual([e.title, e.tags.length, e.sources.length], ['t', 8, 0])
})

test('an entry cannot supersede itself', () => {
  const { store } = fresh()
  store.save('p1', { kind: 'decision', title: 't', body: 'b' }, [])
  assert.throws(() => store.save('p1', { id: 'id1', kind: 'decision', title: 't', body: 'b', supersedes: 'id1' }, []), (e) => e.code === 'BAD_REQUEST')
})

test('reads create no projects; get and list return copies; missing project fields are filled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-store-'))
  const file = join(dir, 'knowledge.json')
  writeFileSync(file, JSON.stringify({ version: 1, projects: { p1: {} } }))
  const store = createKnowledgeStore({ file, newId: () => 'id1', warn: () => {} })
  assert.deepEqual(store.list('p1'), [])
  assert.equal(store.isLearned('p1', 't1'), false)
  assert.throws(() => store.save('p2', { id: 'nope', kind: 'decision', title: 't', body: 'b' }, []), (e) => e.code === 'NOT_FOUND')
  store.markLearned('p1', ['t1'])
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).projects), ['p1'])
  store.save('p1', { kind: 'decision', title: 't', body: 'b', tags: ['x'] }, [])
  store.get('p1', 'id1').tags.push('mutated')
  store.list('p1')[0].title = 'mutated'
  assert.deepEqual([store.get('p1', 'id1').tags, store.get('p1', 'id1').title], [['x'], 't'])
})
