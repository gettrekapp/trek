// scripts/simDecoder.test.mjs — the sim client's WebCodecs decode controller (S1b-1) against a fake VideoDecoder:
// configured only on a codec or size change, Annex-B (no description), drops until a keyframe, catches up when
// the decode queue grows, recovers from a decode error, and says 'unsupported' without WebCodecs or the codec.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDecoder } from '../plugins/sim/client/decoder.ts'

function fakes({ supported = true } = {}) {
  const instances = []
  class VideoDecoder {
    static supported = supported
    static checked = []
    static async isConfigSupported(config) { VideoDecoder.checked.push(config); return { supported: VideoDecoder.supported, config } }
    constructor(init) { this.init = init; this.configs = []; this.decoded = []; this.decodeQueueSize = 0; this.state = 'unconfigured'; this.throwOnDecode = null; instances.push(this) }
    configure(config) { this.configs.push(config); this.state = 'configured' }
    decode(chunk) { if (this.throwOnDecode) throw this.throwOnDecode; this.decoded.push(chunk) }
    close() { this.state = 'closed' }
  }
  class EncodedVideoChunk { constructor(init) { Object.assign(this, init) } }
  return { VideoDecoder, EncodedVideoChunk, instances }
}

function setup(opts) {
  const f = fakes(opts)
  const frames = []
  const errors = []
  const d = createDecoder({ VideoDecoder: f.VideoDecoder, EncodedVideoChunk: f.EncodedVideoChunk, onFrame: (fr) => frames.push(fr), onError: (m) => errors.push(m) })
  return { ...f, d, frames, errors }
}

const FORMAT = { codec: 'avc1.64002A', width: 590, height: 1278, udid: 'U1' }
const key = (ts) => ({ key: true, timestampMicros: ts, au: new Uint8Array([0, 0, 0, 1, 0x65]) })
const delta = (ts) => ({ key: false, timestampMicros: ts, au: new Uint8Array([0, 0, 0, 1, 0x41]) })

test('configure: checks support, then configures Annex-B (no description) for low latency', async () => {
  const t = setup()
  await t.d.configure(FORMAT)
  assert.equal(t.instances.length, 1)
  const expected = { codec: 'avc1.64002A', codedWidth: 590, codedHeight: 1278, optimizeForLatency: true }
  assert.deepEqual(t.VideoDecoder.checked, [expected])
  assert.deepEqual(t.instances[0].configs, [expected])
  assert.equal('description' in t.instances[0].configs[0], false)
  // its output goes to onFrame
  t.instances[0].init.output('frame-1')
  assert.deepEqual(t.frames, ['frame-1'])
  assert.deepEqual(t.errors, [])
})

test('configure again with the same codec and size keeps the decoder; a change makes a new one', async () => {
  const t = setup()
  await t.d.configure(FORMAT)
  await t.d.configure({ ...FORMAT, udid: 'U2' })
  assert.equal(t.instances.length, 1)
  await t.d.configure({ ...FORMAT, width: 1278, height: 590 })
  assert.equal(t.instances.length, 2)
  assert.equal(t.instances[0].state, 'closed')
  await t.d.configure({ ...FORMAT, width: 1278, height: 590, codec: 'avc1.640028' })
  assert.equal(t.instances.length, 3)
})

test('push: drops until the first keyframe, then decodes keys and deltas with their type and timestamp', async () => {
  const t = setup()
  t.d.push(key(1)) // before configure: nothing to decode with
  await t.d.configure(FORMAT)
  t.d.push(delta(2))
  t.d.push(key(3))
  t.d.push(delta(4))
  const dec = t.instances[0].decoded
  assert.deepEqual(dec.map((c) => [c.type, c.timestamp]), [['key', 3], ['delta', 4]])
  assert.equal(dec[0].data[4], 0x65)
})

test('a reconfigure waits for a keyframe again', async () => {
  const t = setup()
  await t.d.configure(FORMAT)
  t.d.push(key(1))
  await t.d.configure({ ...FORMAT, codec: 'avc1.640028' })
  t.d.push(delta(2))
  t.d.push(key(3))
  assert.deepEqual(t.instances[1].decoded.map((c) => c.timestamp), [3])
})

test('catch-up: with more than 8 queued, deltas are dropped until the next keyframe', async () => {
  const t = setup()
  await t.d.configure(FORMAT)
  t.d.push(key(1))
  const vd = t.instances[0]
  vd.decodeQueueSize = 9
  t.d.push(delta(2))
  vd.decodeQueueSize = 0
  t.d.push(delta(3)) // still waiting for a key
  t.d.push(key(4))
  t.d.push(delta(5))
  assert.deepEqual(vd.decoded.map((c) => c.timestamp), [1, 4, 5])
  vd.decodeQueueSize = 8 // 8 is not over the limit
  t.d.push(delta(6))
  assert.deepEqual(vd.decoded.map((c) => c.timestamp), [1, 4, 5, 6])
})

test('a decode error (thrown or reported) goes to onError and resets to waiting for a keyframe on a fresh decoder', async () => {
  const t = setup()
  await t.d.configure(FORMAT)
  t.d.push(key(1))
  t.instances[0].throwOnDecode = new Error('bad bitstream')
  t.d.push(delta(2))
  assert.equal(t.errors.length, 1)
  assert.match(t.errors[0], /bad bitstream/)
  // a working decoder again, waiting for a key
  const next = t.instances.at(-1)
  assert.notEqual(next, t.instances[0])
  assert.equal(t.instances[0].state, 'closed')
  t.d.push(delta(3))
  t.d.push(key(4))
  assert.deepEqual(next.decoded.map((c) => c.timestamp), [4])
  // the decoder's own error callback does the same
  next.init.error(new Error('decoder died'))
  assert.match(t.errors[1], /decoder died/)
  const third = t.instances.at(-1)
  assert.notEqual(third, next)
  t.d.push(delta(5))
  t.d.push(key(6))
  assert.deepEqual(third.decoded.map((c) => c.timestamp), [6])
})

test('an unsupported codec says unsupported and makes no decoder', async () => {
  const t = setup({ supported: false })
  await t.d.configure(FORMAT)
  assert.deepEqual(t.errors, ['unsupported'])
  assert.equal(t.instances.length, 0)
  t.d.push(key(1)) // nothing to decode with, no throw
})

test('a rejected isConfigSupported is unsupported too', async () => {
  const f = fakes()
  f.VideoDecoder.isConfigSupported = async () => { throw new TypeError('bad config') }
  const errors = []
  const d = createDecoder({ VideoDecoder: f.VideoDecoder, EncodedVideoChunk: f.EncodedVideoChunk, onFrame() {}, onError: (m) => errors.push(m) })
  await d.configure(FORMAT)
  assert.deepEqual(errors, ['unsupported'])
})

test('no WebCodecs (VideoDecoder undefined) is unsupported on configure', async () => {
  const errors = []
  const d = createDecoder({ VideoDecoder: undefined, EncodedVideoChunk: undefined, onFrame() {}, onError: (m) => errors.push(m) })
  await d.configure(FORMAT)
  assert.deepEqual(errors, ['unsupported'])
  d.push(key(1))
  d.close()
})

test('close: closes the decoder, drops later chunks, and a configure still in its support check makes none', async () => {
  const t = setup()
  await t.d.configure(FORMAT)
  t.d.push(key(1))
  t.d.close()
  assert.equal(t.instances[0].state, 'closed')
  t.d.push(key(2))
  assert.deepEqual(t.instances[0].decoded.map((c) => c.timestamp), [1])

  const u = setup()
  const pending = u.d.configure(FORMAT)
  u.d.close()
  await pending
  assert.equal(u.instances.length, 0)
  assert.deepEqual(u.errors, [])
})

test('of two overlapping configures, only the later one makes a decoder', async () => {
  const t = setup()
  const a = t.d.configure(FORMAT)
  const b = t.d.configure({ ...FORMAT, codec: 'avc1.640028' })
  await Promise.all([a, b])
  assert.equal(t.instances.length, 1)
  assert.equal(t.instances[0].configs[0].codec, 'avc1.640028')
})

function lateSupport(f) {
  const waits = []
  f.VideoDecoder.isConfigSupported = (config) => new Promise((resolve) => waits.push(() => resolve({ supported: true, config })))
  return waits
}

test('chunks from the latest keyframe wait while the support check is pending and are decoded after it', async () => {
  const f = fakes()
  const waits = lateSupport(f)
  const d = createDecoder({ VideoDecoder: f.VideoDecoder, EncodedVideoChunk: f.EncodedVideoChunk, onFrame() {}, onError() {} })
  const p = d.configure(FORMAT)
  d.push(delta(0)) // before any keyframe: dropped
  d.push(key(1))
  d.push(delta(2))
  d.push(key(3)) // a newer keyframe starts over
  d.push(delta(4))
  waits[0]()
  await p
  assert.deepEqual(f.instances[0].decoded.map((c) => [c.type, c.timestamp]), [['key', 3], ['delta', 4]])
  d.push(delta(5))
  assert.deepEqual(f.instances[0].decoded.map((c) => c.timestamp), [3, 4, 5])
})

test('while a reconfigure is pending, chunks wait for the new decoder instead of the old one', async () => {
  const f = fakes()
  const d = createDecoder({ VideoDecoder: f.VideoDecoder, EncodedVideoChunk: f.EncodedVideoChunk, onFrame() {}, onError() {} })
  await d.configure(FORMAT)
  d.push(key(1))
  const waits = lateSupport(f)
  const p = d.configure({ ...FORMAT, codec: 'avc1.640028' })
  d.push(key(2))
  d.push(delta(3))
  waits[0]()
  await p
  assert.deepEqual(f.instances[0].decoded.map((c) => c.timestamp), [1])
  assert.deepEqual(f.instances[1].decoded.map((c) => c.timestamp), [2, 3])
})

test('what waits is capped: past 60 chunks it is dropped until the next keyframe', async () => {
  const f = fakes()
  const waits = lateSupport(f)
  const d = createDecoder({ VideoDecoder: f.VideoDecoder, EncodedVideoChunk: f.EncodedVideoChunk, onFrame() {}, onError() {} })
  const p = d.configure(FORMAT)
  d.push(key(0))
  for (let i = 1; i <= 60; i++) d.push(delta(i))
  waits[0]()
  await p
  assert.deepEqual(f.instances[0].decoded, [])
  // and by bytes: a keyframe then a delta over 512 KiB
  const g = fakes()
  const w2 = lateSupport(g)
  const e = createDecoder({ VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, onFrame() {}, onError() {} })
  const q = e.configure(FORMAT)
  e.push(key(0))
  e.push({ key: false, timestampMicros: 1, au: new Uint8Array(512 * 1024) })
  w2[0]()
  await q
  assert.deepEqual(g.instances[0].decoded, [])
})

test('a frame whose onFrame throws, or one from a replaced or closed decoder, is closed', async () => {
  const f = fakes()
  const d = createDecoder({ VideoDecoder: f.VideoDecoder, EncodedVideoChunk: f.EncodedVideoChunk, onFrame() { throw new Error('draw failed') }, onError() {} })
  await d.configure(FORMAT)
  const frame = () => { const fr = { closed: false, close() { fr.closed = true } }; return fr }
  const a = frame()
  f.instances[0].init.output(a)
  assert.equal(a.closed, true)

  const seen = []
  const g = fakes()
  const e = createDecoder({ VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, onFrame: (fr) => seen.push(fr), onError() {} })
  await e.configure(FORMAT)
  await e.configure({ ...FORMAT, codec: 'avc1.640028' })
  const b = frame()
  g.instances[0].init.output(b) // the replaced decoder's late frame
  assert.equal(b.closed, true)
  e.close()
  const c = frame()
  g.instances[1].init.output(c)
  assert.equal(c.closed, true)
  assert.deepEqual(seen, [])
})
