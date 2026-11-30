import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBudget, isKeyChunk, STREAM_HIGH_WATER } from '../src/main/streamRelayRules.ts'
import { streamUrl } from '../src/shared/plugins/streamPath.ts'

test('the stream URL takes the entry origin and an absolute path, keeping ws/wss', () => {
  assert.equal(streamUrl('ws://127.0.0.1:4100', '/sim/stream', 'projectId=p'), 'ws://127.0.0.1:4100/sim/stream?projectId=p')
  assert.equal(streamUrl('wss://trek.example.com/base/', '/sim/stream', 'a=1'), 'wss://trek.example.com/sim/stream?a=1')
  assert.equal(streamUrl('https://h', '/sim/stream', ''), 'wss://h/sim/stream')
  assert.throws(() => streamUrl('ws://h', 'sim/stream', ''), /path/)
})

test('isKeyChunk reads bit 0 of the first u32be', () => {
  assert.equal(isKeyChunk(new Uint8Array([0, 0, 0, 1, 9])), true)
  assert.equal(isKeyChunk(new Uint8Array([0, 0, 0, 2, 9])), false)
  assert.equal(isKeyChunk(new Uint8Array([0, 0])), false)
})

test('the budget drops deltas over the high-water mark until a keyframe, and acks free it', () => {
  const b = createBudget()
  const delta = new Uint8Array(1024)
  const key = new Uint8Array(1024); key[3] = 1
  let sent = 0
  while (b.admit(delta)) sent++
  assert.equal(sent, Math.ceil(STREAM_HIGH_WATER / 1024))
  assert.equal(b.admit(delta), false)       // still over and waiting for a key
  b.ack(STREAM_HIGH_WATER)                   // the renderer caught up
  assert.equal(b.admit(delta), false)       // waiting for a key even after the ack
  assert.equal(b.admit(key), true)          // a keyframe resumes
  assert.equal(b.admit(delta), true)
})
