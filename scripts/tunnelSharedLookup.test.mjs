// scripts/tunnelSharedLookup.test.mjs — the tunnel allow-list's shared lookup: concurrent callers share one lookup,
// its answer (or failure) is reused for the TTL after it settles, then looked up again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sharedLookup } from '../server/src/tunnel/sharedLookup.ts'

const fakeClock = () => {
  let t = 1000
  return { now: () => t, advance: (ms) => (t += ms) }
}

test('callers with one key share the lookup in flight and its answer for the TTL', async () => {
  const clock = fakeClock()
  const calls = []
  let release
  const get = sharedLookup(
    (key) => {
      calls.push(key)
      return new Promise((resolve) => (release = () => resolve(`ports of ${key}`)))
    },
    { ttlMs: 2000, now: clock.now }
  )
  const a = get('p\0w')
  const b = get('p\0w')
  await Promise.resolve()
  assert.deepEqual(calls, ['p\0w'])
  release()
  assert.equal(await a, 'ports of p\0w')
  assert.equal(await b, 'ports of p\0w')
  clock.advance(1999)
  assert.equal(await get('p\0w'), 'ports of p\0w')
  assert.equal(calls.length, 1)
  // Another key looks up on its own
  const c = get('q\0w')
  await Promise.resolve()
  assert.deepEqual(calls, ['p\0w', 'q\0w'])
  release()
  await c
  // Past the TTL: looked up again
  clock.advance(1)
  const d = get('p\0w')
  await Promise.resolve()
  assert.equal(calls.length, 3)
  release()
  await d
})

test('a failure (even a synchronous throw) is shared for the TTL only', async () => {
  const clock = fakeClock()
  let n = 0
  const get = sharedLookup(
    () => {
      n += 1
      throw new Error(`boom ${n}`)
    },
    { ttlMs: 2000, now: clock.now }
  )
  await assert.rejects(get('k'), /boom 1/)
  await assert.rejects(get('k'), /boom 1/)
  clock.advance(2000)
  await assert.rejects(get('k'), /boom 2/)
})
