import test from 'node:test'
import assert from 'node:assert/strict'
import { ToolBridges, BRIDGE_CALL_MS, checkHomeTools } from '../server/src/workers/toolBridge.ts'
import { PROMOTE_ANSWER_TIMEOUT_MS } from '../src/shared/promote.ts'

const tools = [{ name: 'list_tasks', description: 'd', inputSchema: { type: 'object' } }]
const setup = (opts = {}) => {
  const sent = []
  const b = new ToolBridges({ callMs: opts.callMs ?? 1000, newId: (() => { let n = 0; return () => `c${++n}` })() })
  b.bind('P', { caller: 'conn1', send: (event, payload) => sent.push({ event, payload }) }, tools, 'home says hi')
  return { b, sent }
}

test('a bound project lists home tools and instructions; an unbound one has no bridge', () => {
  const { b } = setup()
  assert.equal(b.has('P'), true)
  assert.equal(b.has('Q'), false)
  assert.deepEqual(b.context('P').tools, tools)
  assert.equal(b.context('P').instructions, 'home says hi')
  assert.equal(b.context('Q'), undefined)
})

test('a call becomes a worker.toolCall event and resolves with the matching result from the binding connection', async () => {
  const { b, sent } = setup()
  const p = b.context('P').call('list_tasks', { terminalId: 's1' })
  assert.deepEqual(sent, [{ event: 'worker.toolCall', payload: { projectId: 'P', callId: 'c1', tool: 'list_tasks', args: { terminalId: 's1' } } }])
  assert.equal(b.result('conn2', { projectId: 'P', callId: 'c1', result: 1 }), false) // another connection
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'nope', result: 1 }), false) // no such call
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'c1', result: { ok: true } }), true)
  assert.deepEqual(await p, { ok: true })
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'c1', result: 2 }), false) // already answered
})

test('an error result rejects with its code and message', async () => {
  const { b } = setup()
  const p = b.context('P').call('x', {})
  b.result('conn1', { projectId: 'P', callId: 'c1', error: { code: 'FORBIDDEN', message: 'not yours' } })
  await assert.rejects(p, (e) => e.code === 'FORBIDDEN' && e.message === 'not yours')
})

test('a call times out', async () => {
  const { b } = setup({ callMs: 20 })
  await assert.rejects(b.context('P').call('x', {}), (e) => e.code === 'TIMEOUT')
})

test('an abort from the agent stops waiting', async () => {
  const { b } = setup()
  const ac = new AbortController()
  const p = b.context('P').call('x', {}, ac.signal)
  ac.abort()
  await assert.rejects(p, (e) => e.code === 'ABORTED')
})

test('dropping the connection fails open calls and later calls say home is not connected; tools stay listed', async () => {
  const { b } = setup()
  const p = b.context('P').call('x', {})
  b.drop('conn1')
  await assert.rejects(p, (e) => e.code === 'NOT_CONNECTED')
  assert.equal(b.has('P'), true)
  assert.deepEqual(b.context('P').tools, tools)
  await assert.rejects(b.context('P').call('x', {}), (e) => e.code === 'NOT_CONNECTED' && /home server is not connected/.test(e.message))
})

test('a new bind replaces the connection; the old one can no longer answer', async () => {
  const { b, sent } = setup()
  b.bind('P', { caller: 'conn2', send: (event, payload) => sent.push({ event, payload, via: 2 }) }, tools, '')
  const p = b.context('P').call('x', {})
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'c1', result: 1 }), false)
  assert.equal(b.result('conn2', { projectId: 'P', callId: 'c1', result: 7 }), true)
  assert.equal(await p, 7)
})

test('a bind from a connection that already closed stores no connection: calls fail fast with NOT_CONNECTED', async () => {
  const b = new ToolBridges({ callMs: 60_000 })
  const sent = []
  b.drop('gone')
  b.bind('P', { caller: 'gone', send: (event, payload) => { sent.push({ event, payload }); return true } }, tools, 'hi')
  assert.equal(b.has('P'), true)
  assert.deepEqual(b.context('P').tools, tools)
  await assert.rejects(b.context('P').call('x', {}), (e) => e.code === 'NOT_CONNECTED' && /home server is not connected/.test(e.message))
  assert.deepEqual(sent, [], 'nothing sent on a dead connection')
})

test('a send that does not go out fails the call at once and later calls fail fast', async () => {
  const b = new ToolBridges({ callMs: 60_000 })
  let sends = 0
  b.bind('P', { caller: 'conn1', send: () => { sends++; return false } }, tools, '')
  await assert.rejects(b.context('P').call('x', {}), (e) => e.code === 'NOT_CONNECTED' && /home server is not connected/.test(e.message))
  await assert.rejects(b.context('P').call('x', {}), (e) => e.code === 'NOT_CONNECTED')
  assert.equal(sends, 1, 'the second call is not sent')
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'whatever', result: 1 }), false)
})

test('forget rejects the project\'s open calls with NOT_FOUND; other projects\' calls stay open', async () => {
  const { b } = setup()
  b.bind('Q', { caller: 'conn1', send: () => true }, tools, '')
  const p = b.context('P').call('x', {})
  const q = b.context('Q').call('x', {})
  b.forget('P')
  await assert.rejects(p, (e) => e.code === 'NOT_FOUND' && /the project was removed/.test(e.message))
  assert.equal(b.has('P'), false)
  assert.equal(b.result('conn1', { projectId: 'Q', callId: 'c2', result: 3 }), true)
  assert.equal(await q, 3)
})

test('an abort after the answer is a no-op: the result stands', async () => {
  const { b } = setup()
  const ac = new AbortController()
  const p = b.context('P').call('x', {}, ac.signal)
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'c1', result: 'done' }), true)
  ac.abort()
  assert.equal(await p, 'done')
})

test('a call opened on conn1 before a re-bind to conn2 is answered by conn1 and failed by drop(conn1)', async () => {
  const { b, sent } = setup()
  const first = b.context('P').call('x', {})
  const second = b.context('P').call('y', {})
  b.bind('P', { caller: 'conn2', send: (event, payload) => sent.push({ event, payload, via: 2 }) }, tools, '')
  assert.equal(b.result('conn2', { projectId: 'P', callId: 'c1', result: 1 }), false)
  assert.equal(b.result('conn1', { projectId: 'P', callId: 'c1', result: 1 }), true)
  assert.equal(await first, 1)
  b.drop('conn1')
  await assert.rejects(second, (e) => e.code === 'NOT_CONNECTED')
  // conn2's binding still works.
  const third = b.context('P').call('z', {})
  assert.equal(b.result('conn2', { projectId: 'P', callId: 'c3', result: 3 }), true)
  assert.equal(await third, 3)
})

test('checkHomeTools: a list of at most 300 named tools, 1 MiB of JSON in all', () => {
  assert.deepEqual(checkHomeTools(tools), tools)
  assert.throws(() => checkHomeTools('x'), /homeTools/)
  assert.throws(() => checkHomeTools([{ name: '', description: '', inputSchema: {} }]), /homeTools\[0\]/)
  assert.throws(() => checkHomeTools(Array.from({ length: 301 }, (_, i) => ({ name: `t${i}`, description: '', inputSchema: {} }))), /300/)
  assert.throws(() => checkHomeTools([{ name: 't', description: 'x'.repeat(1024 * 1024), inputSchema: {} }]), /1 MiB/)
})

test('BRIDGE_CALL_MS covers the longest tool wait (promote_to_primary, 15 min; wait_for_sessions, 600 s) plus a minute', () => {
  assert.equal(PROMOTE_ANSWER_TIMEOUT_MS, 15 * 60_000)
  assert.equal(BRIDGE_CALL_MS, Math.max(600_000, PROMOTE_ANSWER_TIMEOUT_MS) + 60_000)
  assert.equal(BRIDGE_CALL_MS, 960_000)
})
