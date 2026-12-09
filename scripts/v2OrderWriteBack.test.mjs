// The saved order's one-time write-back in the id form (applyProjection.ts): how often it tries.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrderWriteBack, ORDER_WRITE_TRIES } from '../src/renderer/src/v2/orderWriteBack.ts'

const coded = (code) => Object.assign(new Error(code), { code })
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('one write per project; later projections send nothing once it succeeded', async () => {
  const sent = []
  const writer = createOrderWriteBack()
  const write = async (order) => void sent.push(order)
  writer.offer('p1', ['r1 id:a'], write)
  writer.offer('p1', ['r1 id:a'], write)
  await settle()
  writer.offer('p1', ['r1 id:a'], write)
  assert.deepEqual(sent, [['r1 id:a']])
  // Another project writes its own once
  writer.offer('p2', ['r2 id:b'], write)
  assert.equal(sent.length, 2)
})

test('a refused write is not sent again on every patch; a transient failure tries again, a few times at most', async () => {
  const sent = []
  const writer = createOrderWriteBack()
  const failing = (code) => async (order) => {
    sent.push(order)
    throw coded(code)
  }
  writer.offer('p1', ['x'], failing('BAD_REQUEST'))
  await settle()
  for (let i = 0; i < 5; i++) {
    writer.offer('p1', ['x'], failing('BAD_REQUEST'))
    await settle()
  }
  assert.equal(sent.length, 1, 'a refusal: once')
  sent.length = 0
  for (let i = 0; i < 10; i++) {
    writer.offer('p2', ['y'], failing(i % 2 ? 'TIMEOUT' : 'NOT_CONNECTED'))
    await settle()
  }
  assert.equal(sent.length, ORDER_WRITE_TRIES, 'transient: a few tries, then no more')
  assert.ok(ORDER_WRITE_TRIES > 1)
})

test('reset (the window left the server) lets the next window try again', async () => {
  const sent = []
  const writer = createOrderWriteBack()
  const refuse = async (order) => {
    sent.push(order)
    throw coded('BAD_REQUEST')
  }
  writer.offer('p1', ['x'], refuse)
  await settle()
  writer.reset()
  writer.offer('p1', ['x'], refuse)
  assert.equal(sent.length, 2)
})

test('a reconnect gives a write that ran out of tries on a down link a few more; a done or refused one is not resent', async () => {
  const sent = []
  const writer = createOrderWriteBack()
  const failing = (code) => async (order) => {
    sent.push(order)
    throw coded(code)
  }
  for (let i = 0; i < ORDER_WRITE_TRIES + 2; i++) {
    writer.offer('p1', ['x'], failing('NOT_CONNECTED'))
    await settle()
  }
  assert.equal(sent.length, ORDER_WRITE_TRIES, 'out of tries while the link is down')
  writer.connected()
  const ok = async (order) => void sent.push(order)
  writer.offer('p1', ['x'], ok)
  await settle()
  assert.equal(sent.length, ORDER_WRITE_TRIES + 1, 'sent again once the link is back')
  writer.connected()
  writer.offer('p1', ['x'], ok)
  assert.equal(sent.length, ORDER_WRITE_TRIES + 1, 'a write that went through is not resent on the next reconnect')
  // A refusal stays refused across reconnects
  writer.offer('p2', ['y'], failing('BAD_REQUEST'))
  await settle()
  writer.connected()
  writer.offer('p2', ['y'], failing('BAD_REQUEST'))
  await settle()
  assert.equal(sent.length, ORDER_WRITE_TRIES + 2)
})
