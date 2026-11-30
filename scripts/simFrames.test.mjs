// scripts/simFrames.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeJson, encodeVideo, FrameDecoder, KIND_JSON, KIND_VIDEO, MAX_FRAME_BYTES, encodeStreamChunk, isKeyFrameAU } from '../plugins/sim/shared/frames.ts'

// A raw frame with an arbitrary kind byte and payload, for malformed-input cases.
const rawFrame = (kind, payload) => {
  const b = Buffer.alloc(5 + payload.length)
  b.writeUInt32BE(1 + payload.length, 0)
  b[4] = kind
  payload.copy(b, 5)
  return b
}

// Copies the AU out of each video frame, as the doc comment asks callers to do.
const collect = (out) => (f) => out.push(f.kind === KIND_VIDEO ? { ...f, au: Buffer.from(f.au) } : f)

test('a JSON frame round-trips, split across arbitrary chunk boundaries', () => {
  const bytes = Buffer.concat([encodeJson({ id: 1, op: 'list' }), encodeJson({ event: 'hello', ok: true })])
  const out = []
  const dec = new FrameDecoder((f) => out.push(f))
  for (let i = 0; i < bytes.length; i += 3) dec.push(bytes.subarray(i, i + 3))
  assert.deepEqual(out, [{ kind: KIND_JSON, json: { id: 1, op: 'list' } }, { kind: KIND_JSON, json: { event: 'hello', ok: true } }])
})

test('a video frame carries stream id, keyframe flag, timestamp and the AU', () => {
  const au = Buffer.from([0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 9])
  const out = []
  new FrameDecoder((f) => out.push(f)).push(encodeVideo(7, true, 123456789n, au))
  assert.equal(out.length, 1)
  assert.equal(out[0].kind, KIND_VIDEO)
  assert.equal(out[0].streamId, 7)
  assert.equal(out[0].key, true)
  assert.equal(out[0].timestampMicros, 123456789n)
  assert.deepEqual(Buffer.from(out[0].au), au)
})

test('an oversize length is a protocol error', () => {
  const bad = Buffer.alloc(5)
  bad.writeUInt32BE(MAX_FRAME_BYTES + 1, 0)
  bad[4] = KIND_JSON
  assert.throws(() => new FrameDecoder(() => {}).push(bad), /too large/)
})

test('an unknown kind or bad JSON is a protocol error', () => {
  assert.throws(() => new FrameDecoder(() => {}).push(rawFrame(0x51, Buffer.from('x'))), /kind/)
  assert.throws(() => new FrameDecoder(() => {}).push(rawFrame(KIND_JSON, Buffer.from('{'))), /JSON/)
})

test('stream chunk header: flags then timestamp then AU', () => {
  const chunk = encodeStreamChunk(true, 42n, Buffer.from([9, 9]))
  assert.equal(chunk.readUInt32BE(0), 1)
  assert.equal(chunk.readBigUInt64BE(4), 42n)
  assert.deepEqual([...chunk.subarray(12)], [9, 9])
})

test('isKeyFrameAU finds an IDR slice (type 5) after start codes of 3 or 4 bytes', () => {
  assert.equal(isKeyFrameAU(Buffer.from([0, 0, 1, 0x65, 1])), true)
  assert.equal(isKeyFrameAU(Buffer.from([0, 0, 0, 1, 0x41, 1])), false)
})

test('isKeyFrameAU finds an IDR behind a 4-byte start code', () => {
  assert.equal(isKeyFrameAU(Buffer.from([0, 0, 0, 1, 0x65, 1])), true)
})

test('isKeyFrameAU finds an IDR after SPS and PPS NAL units', () => {
  const au = Buffer.from([0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 3])
  assert.equal(isKeyFrameAU(au), true)
})

test('several whole frames, JSON and video mixed, in one push', () => {
  const out = []
  const dec = new FrameDecoder(collect(out))
  dec.push(Buffer.concat([
    encodeJson({ a: 1 }),
    encodeVideo(3, false, 5n, Buffer.from([1])),
    encodeJson({ b: 2 }),
    encodeVideo(4, true, 6n, Buffer.from([2, 3]))
  ]))
  assert.deepEqual(out.map((f) => f.kind), [KIND_JSON, KIND_VIDEO, KIND_JSON, KIND_VIDEO])
  assert.deepEqual(out[0].json, { a: 1 })
  assert.equal(out[1].streamId, 3)
  assert.equal(out[1].key, false)
  assert.deepEqual(out[2].json, { b: 2 })
  assert.equal(out[3].streamId, 4)
  assert.equal(out[3].key, true)
  assert.deepEqual([...out[3].au], [2, 3])
})

test('a J and a V frame fed one byte at a time, splitting the length and the 16-byte video header', () => {
  const out = []
  const dec = new FrameDecoder(collect(out))
  const bytes = Buffer.concat([encodeJson({ id: 2 }), encodeVideo(5, false, 9n, Buffer.from([0, 0, 1, 0x41, 7]))])
  for (let i = 0; i < bytes.length; i++) dec.push(bytes.subarray(i, i + 1))
  assert.equal(out.length, 2)
  assert.deepEqual(out[0].json, { id: 2 })
  assert.equal(out[1].streamId, 5)
  assert.equal(out[1].timestampMicros, 9n)
  assert.deepEqual([...out[1].au], [0, 0, 1, 0x41, 7])
})

test('a ~1 MB video frame pushed in 64 KiB chunks round-trips', () => {
  const au = Buffer.alloc(1024 * 1024)
  for (let i = 0; i < au.length; i++) au[i] = (i * 31) & 0xff
  const frame = encodeVideo(9, true, 1n, au)
  const out = []
  const dec = new FrameDecoder(collect(out))
  for (let i = 0; i < frame.length; i += 64 * 1024) dec.push(frame.subarray(i, i + 64 * 1024))
  assert.equal(out.length, 1)
  assert.equal(out[0].streamId, 9)
  assert.equal(out[0].key, true)
  assert.deepEqual(out[0].au, au)
})

test('encoders refuse a frame over MAX_FRAME_BYTES', () => {
  assert.throws(() => encodeVideo(1, false, 0n, Buffer.alloc(MAX_FRAME_BYTES)), /too large/)
  assert.throws(() => encodeJson({ s: 'x'.repeat(MAX_FRAME_BYTES) }), /too large/)
})

test('a zero-length frame is a protocol error', () => {
  const zero = Buffer.alloc(4)
  assert.throws(() => new FrameDecoder(() => {}).push(zero), /empty/)
})

test('a short video payload is a protocol error', () => {
  assert.throws(() => new FrameDecoder(() => {}).push(rawFrame(KIND_VIDEO, Buffer.alloc(4))), /short video/)
})

test('a JSON array or null is a protocol error', () => {
  assert.throws(() => new FrameDecoder(() => {}).push(rawFrame(KIND_JSON, Buffer.from('[]'))), /not an object/)
  assert.throws(() => new FrameDecoder(() => {}).push(rawFrame(KIND_JSON, Buffer.from('null'))), /not an object/)
})

test('key:false round-trips as not a keyframe', () => {
  const out = []
  new FrameDecoder(collect(out)).push(encodeVideo(1, false, 0n, Buffer.from([1])))
  assert.equal(out[0].key, false)
})

test('flags 0x3 still decode as a keyframe (only bit 0 is read)', () => {
  const payload = Buffer.alloc(16 + 2)
  payload.writeUInt32BE(5, 0)
  payload.writeUInt32BE(3, 4)
  payload.writeBigUInt64BE(1n, 8)
  payload.set([0, 1], 16)
  const out = []
  new FrameDecoder(collect(out)).push(rawFrame(KIND_VIDEO, payload))
  assert.equal(out[0].key, true)
  assert.equal(out[0].streamId, 5)
})

test('after a protocol error the decoder ignores later pushes', () => {
  const out = []
  const dec = new FrameDecoder(collect(out))
  assert.throws(() => dec.push(Buffer.alloc(4)), /empty/)
  assert.doesNotThrow(() => dec.push(encodeJson({ ok: 1 })))
  assert.equal(out.length, 0)
})
