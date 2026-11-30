// scripts/simChunks.test.mjs — the sim client's /sim/stream parsing (S1b-1): a binary message is u32be flags
// (bit 0 key) · u64be timestampMicros · an Annex-B access unit; the format text message names codec and size.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseChunk, parseFormat } from '../plugins/sim/client/chunks.ts'

function chunk(flags, ts, au) {
  const out = new Uint8Array(12 + au.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, flags)
  view.setBigUint64(4, BigInt(ts))
  out.set(au, 12)
  return out
}

test('a chunk: flags bit 0 is the keyframe, the timestamp a Number, the rest the access unit', () => {
  const au = new Uint8Array([0, 0, 0, 1, 0x65, 9])
  const key = parseChunk(chunk(1, 1_234_567_890_123, au))
  assert.equal(key.key, true)
  assert.equal(key.timestampMicros, 1_234_567_890_123)
  assert.equal(typeof key.timestampMicros, 'number')
  assert.deepEqual([...key.au], [...au])
  const delta = parseChunk(chunk(2, 5, au))
  assert.equal(delta.key, false)
  assert.equal(delta.timestampMicros, 5)
})

test('a chunk inside a larger buffer (byteOffset) parses from its own start', () => {
  const inner = chunk(1, 42, new Uint8Array([7, 8]))
  const big = new Uint8Array(inner.length + 5)
  big.set(inner, 5)
  const c = parseChunk(big.subarray(5))
  assert.equal(c.key, true)
  assert.equal(c.timestampMicros, 42)
  assert.deepEqual([...c.au], [7, 8])
})

test('a chunk shorter than its 12-byte header is null; exactly 12 bytes is an empty access unit', () => {
  assert.equal(parseChunk(new Uint8Array(11)), null)
  assert.equal(parseChunk(new Uint8Array(0)), null)
  assert.equal(parseChunk(chunk(1, 0, new Uint8Array(0))).au.length, 0)
})

test('format: the happy path', () => {
  assert.deepEqual(parseFormat(JSON.stringify({ type: 'format', codec: 'avc1.64002A', width: 590, height: 1278, udid: 'U1' })),
    { codec: 'avc1.64002A', width: 590, height: 1278, udid: 'U1' })
})

test('format: a bad codec, missing or wrong fields, another type or non-JSON is null', () => {
  const ok = { type: 'format', codec: 'avc1.640028', width: 10, height: 20, udid: 'U' }
  for (const bad of [
    { ...ok, codec: 'hvc1.1.6.L93' },
    { ...ok, codec: 'avc1.64002' },
    { ...ok, codec: 7 },
    { ...ok, width: undefined },
    { ...ok, height: 1.5 },
    { ...ok, width: '10' },
    { ...ok, udid: undefined },
    { ...ok, type: 'welcome' }
  ]) assert.equal(parseFormat(JSON.stringify(bad)), null, JSON.stringify(bad))
  assert.equal(parseFormat('not json'), null)
  assert.equal(parseFormat('null'), null)
  assert.equal(parseFormat('"format"'), null)
})
