import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamPath, streamQuery } from '../src/shared/plugins/streamPath.ts'

test('a plugin reaches only /<its id>/<name>', () => {
  assert.equal(streamPath('sim', 'stream'), '/sim/stream')
  for (const bad of ['', 'a/b', '..', 'x y', 'a'.repeat(65), 'str%65am']) assert.throws(() => streamPath('sim', bad), /stream name/)
  assert.throws(() => streamPath('Sim', 'stream'), /plugin id/)
})

test('the query keeps only string values with safe keys, sorted', () => {
  assert.equal(streamQuery({ worktreeId: 'w 1', projectId: 'p' }), 'projectId=p&worktreeId=w+1')
  assert.throws(() => streamQuery({ 'a b': 'x' }), /query key/)
  assert.throws(() => streamQuery({ k: 1 }), /query value/)
  assert.throws(() => streamQuery(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']))), /too many/)
})

test('query values round-trip special characters; exactly 16 keys passes', () => {
  const value = 'a&b=c%d é☃'
  const q = streamQuery({ k: value })
  assert.equal(new URLSearchParams(q).get('k'), value)
  assert.doesNotThrow(() => streamQuery(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, 'v']))))
})
