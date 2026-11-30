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

test('the hard cap refuses keyframes too until acks and a key', () => {
  const b = createBudget(10, 40)
  const delta = new Uint8Array(10)
  const key = new Uint8Array(10); key[3] = 1
  assert.equal(b.admit(key), true)
  for (let i = 0; i < 3; i++) assert.equal(b.admit(key), true) // keys pass over the high-water mark, up to the cap
  assert.equal(b.admit(key), false) // 40 unacked
  assert.equal(b.admit(delta), false)
  b.ack(10)
  assert.equal(b.admit(delta), false) // waiting for a key
  assert.equal(b.admit(key), true)
})

test('acks ignore NaN, infinity, zero and negatives; partial acks subtract', () => {
  const b = createBudget(10, 40)
  const key = new Uint8Array(10); key[3] = 1
  for (let i = 0; i < 4; i++) b.admit(key)
  for (const bad of [NaN, -5, 0, Infinity]) b.ack(bad)
  assert.equal(b.admit(key), false)
  b.ack(5)
  assert.equal(b.admit(key), true) // 35 + 10 admitted, over cap now
  assert.equal(b.admit(key), false)
})

test('isKeyChunk edge cases', () => {
  assert.equal(isKeyChunk(new Uint8Array([0, 0, 0, 1])), true)
  assert.equal(isKeyChunk(new Uint8Array([])), false)
})

test('streamUrl: IPv6, userinfo, port, http mapping, bad inputs', () => {
  assert.equal(streamUrl('ws://[::1]:4100', '/sim/stream', ''), 'ws://[::1]:4100/sim/stream')
  assert.equal(streamUrl('ws://user:pw@h:5/x', '/a/b', ''), 'ws://h:5/a/b')
  assert.equal(streamUrl('http://h:8080', '/a/b', ''), 'ws://h:8080/a/b')
  assert.throws(() => streamUrl('ftp://h', '/a/b', ''), /scheme/)
  assert.throws(() => streamUrl('file:///x', '/a/b', ''), /host|scheme/)
  assert.throws(() => streamUrl('ws://', '/a/b', ''), /./)
})

test('unacked() reports bytes sent minus acked; acks never exceed what was sent', () => {
  const b = createBudget(10, 40)
  const delta = new Uint8Array(10)
  assert.equal(b.unacked(), 0)
  b.ack(1000) // a pre-ack banks nothing
  assert.equal(b.unacked(), 0)
  assert.equal(b.admit(delta), true)
  assert.equal(b.unacked(), 10) // the pre-ack did not cover it
  assert.equal(b.admit(delta), false) // at the mark
  b.ack(4)
  assert.equal(b.unacked(), 6)
  b.ack(1000)
  assert.equal(b.unacked(), 0)
  const key = new Uint8Array(10); key[3] = 1
  assert.equal(b.admit(key), true)
  assert.equal(b.unacked(), 10) // the surplus ack was not kept either
})
