import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchKnowledge, snippet } from '../plugins/learn/shared/search.ts'

const e = (id, o) => ({ id, kind: 'decision', title: '', body: '', tags: [], paths: [], sources: [], status: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01', ...o })
const entries = [
  e('a', { title: 'Use sqlite for storage', body: 'One binary.', tags: ['db'], updatedAt: '2026-02-01' }),
  e('b', { title: 'Retry policy', body: 'We use sqlite here too in tests.', paths: ['server/src/db/retry.ts'] }),
  e('c', { kind: 'convention', title: 'No docker in tests', body: 'User said so.', tags: ['tests'] }),
  e('d', { title: 'Old sqlite choice', status: 'superseded', supersededBy: 'a' })
]

test('title > tag > path > body; superseded hidden by default', () => {
  assert.deepEqual(searchKnowledge(entries, { query: 'sqlite' }).map((r) => r.id), ['a', 'b'])
  assert.deepEqual(searchKnowledge(entries, { query: 'sqlite', includeSuperseded: true }).map((r) => r.id), ['a', 'd', 'b'])
})

test('kind filter, paths boost and paths-only listing', () => {
  assert.deepEqual(searchKnowledge(entries, { query: 'tests', kind: 'convention' }).map((r) => r.id), ['c'])
  assert.deepEqual(searchKnowledge(entries, { query: '', paths: ['server/src/db'] }).map((r) => r.id), ['b'])
  assert.deepEqual(searchKnowledge(entries, { query: 'use', paths: ['server/src/db/retry.ts'] }).map((r) => r.id)[0], 'b')
})

test('every term counts; no hit, no result; limit', () => {
  assert.deepEqual(searchKnowledge(entries, { query: 'zzz' }), [])
  assert.equal(searchKnowledge(entries, { query: 'sqlite', limit: 1 }).length, 1)
  assert.deepEqual(searchKnowledge(entries, { query: '' }), [])
})

test('result shape and snippet around the first body hit', () => {
  const [r] = searchKnowledge(entries, { query: 'binary' })
  assert.deepEqual(Object.keys(r).sort(), ['id', 'kind', 'paths', 'score', 'snippet', 'status', 'tags', 'title', 'updatedAt'])
  assert.equal(snippet('x'.repeat(300) + ' needle ' + 'y'.repeat(300), ['needle']).includes('needle'), true)
  assert.ok(snippet('a'.repeat(1000), []).length <= 201)
})

test('a non-finite limit means 10; paths match case-insensitively and with backslashes', () => {
  const many = Array.from({ length: 15 }, (_, i) => e(`m${i}`, { title: `sqlite ${i}` }))
  assert.equal(searchKnowledge(many, { query: 'sqlite', limit: NaN }).length, 10)
  assert.equal(searchKnowledge(many, { query: 'sqlite', limit: Infinity }).length, 10)
  assert.deepEqual(searchKnowledge(entries, { query: '', paths: ['Server/SRC/db'] }).map((r) => r.id), ['b'])
  assert.deepEqual(searchKnowledge(entries, { query: '', paths: ['server\\src\\db\\retry.ts'] }).map((r) => r.id), ['b'])
  assert.deepEqual(searchKnowledge(entries, { query: '', paths: ['.\\server\\src\\'] }).map((r) => r.id), ['b'])
})

test('limit is capped at 50, or at maxLimit when given (the Settings view)', () => {
  const many = Array.from({ length: 250 }, (_, i) => e(`m${i}`, { title: `sqlite ${i}` }))
  assert.equal(searchKnowledge(many, { query: 'sqlite', limit: 500 }).length, 50)
  assert.equal(searchKnowledge(many, { query: 'sqlite', limit: 500, maxLimit: 200 }).length, 200)
  assert.equal(searchKnowledge(many, { query: 'sqlite', limit: 120, maxLimit: 200 }).length, 120)
})
