// scripts/simInput.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseInput, MAX_TEXT, truncateText } from '../plugins/sim/shared/input.ts'

test('valid messages parse to the same shape', () => {
  for (const m of [
    { t: 'touch', phase: 'down', x: 0, y: 1 },
    { t: 'touch', phase: 'move', x: 0.5, y: 0.25 },
    { t: 'touch', phase: 'up', x: 1, y: 0 },
    { t: 'tap', x: 0.845, y: 0.497 },
    { t: 'key', dir: 'down', usage: 0x04 },
    { t: 'key', dir: 'up', usage: 0xe3 },
    { t: 'text', text: 'hello' },
    { t: 'button', name: 'home' },
    { t: 'rotate', to: 'landscapeLeft' }
  ]) assert.deepEqual(parseInput(JSON.stringify(m)), m)
})

test('invalid messages are null', () => {
  for (const raw of [
    'nope', '[]', 'null', '{}',
    JSON.stringify({ t: 'touch', phase: 'tap', x: 0, y: 0 }),
    JSON.stringify({ t: 'tap', x: 1.5, y: 0 }),
    JSON.stringify({ t: 'tap', x: 0.5 }),
    JSON.stringify({ t: 'touch', phase: 'down', x: -0.01, y: 0 }),
    JSON.stringify({ t: 'touch', phase: 'down', x: 0, y: 1.01 }),
    JSON.stringify({ t: 'touch', phase: 'down', x: 'a', y: 0 }),
    JSON.stringify({ t: 'touch', phase: 'down', x: NaN, y: 0 }),
    JSON.stringify({ t: 'key', dir: 'down', usage: 3 }),
    JSON.stringify({ t: 'key', dir: 'down', usage: 0xe8 }),
    JSON.stringify({ t: 'key', dir: 'down', usage: 4.5 }),
    JSON.stringify({ t: 'text', text: '' }),
    JSON.stringify({ t: 'text', text: 'x'.repeat(MAX_TEXT + 1) }),
    JSON.stringify({ t: 'button', name: 'applePay' }),
    JSON.stringify({ t: 'rotate', to: 'faceUp' }),
    JSON.stringify({ t: 'what' })
  ]) assert.equal(parseInput(raw), null, raw.slice(0, 60))
})

test('extra fields are dropped', () => {
  assert.deepEqual(parseInput(JSON.stringify({ t: 'button', name: 'siri', extra: 1 })), { t: 'button', name: 'siri' })
})

test('key usage bounds and exact-length text', () => {
  assert.ok(parseInput(JSON.stringify({ t: 'key', dir: 'down', usage: 0x04 })))
  assert.ok(parseInput(JSON.stringify({ t: 'key', dir: 'up', usage: 0xe7 })))
  assert.equal(parseInput(JSON.stringify({ t: 'key', dir: 'down', usage: 0x03 })), null)
  assert.ok(parseInput(JSON.stringify({ t: 'text', text: 'x'.repeat(MAX_TEXT) })))
})

test('truncateText cuts at a code-point boundary', () => {
  assert.equal(truncateText('abc', 5), 'abc')
  assert.equal(truncateText('abcdef', 3), 'abc')
  assert.equal(truncateText('ab😀cd', 3), 'ab') // the emoji straddles the limit
  assert.equal(truncateText('ab😀cd', 4), 'ab😀')
  const long = 'x'.repeat(MAX_TEXT - 1) + '😀'
  assert.equal(truncateText(long), 'x'.repeat(MAX_TEXT - 1))
  assert.equal(truncateText('x'.repeat(MAX_TEXT + 10)).length, MAX_TEXT)
})
