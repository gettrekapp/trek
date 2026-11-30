// scripts/simFrames.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeJson, encodeVideo, FrameDecoder, KIND_JSON, KIND_VIDEO, MAX_FRAME_BYTES, encodeStreamChunk, isKeyFrameAU } from '../plugins/sim/shared/frames.ts'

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
  const frame = (kind, payload) => { const b = Buffer.alloc(5 + payload.length); b.writeUInt32BE(1 + payload.length, 0); b[4] = kind; payload.copy(b, 5); return b }
  assert.throws(() => new FrameDecoder(() => {}).push(frame(0x51, Buffer.from('x'))), /kind/)
  assert.throws(() => new FrameDecoder(() => {}).push(frame(KIND_JSON, Buffer.from('{'))), /JSON/)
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
