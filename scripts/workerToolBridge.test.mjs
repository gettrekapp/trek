import test from 'node:test'
import assert from 'node:assert/strict'
import { ToolBridges, BRIDGE_CALL_MS, checkHomeTools } from '../server/src/workers/toolBridge.ts'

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

test('checkHomeTools: a list of at most 300 named tools, 1 MiB of JSON in all', () => {
  assert.deepEqual(checkHomeTools(tools), tools)
  assert.throws(() => checkHomeTools('x'), /homeTools/)
  assert.throws(() => checkHomeTools([{ name: '', description: '', inputSchema: {} }]), /homeTools\[0\]/)
  assert.throws(() => checkHomeTools(Array.from({ length: 301 }, (_, i) => ({ name: `t${i}`, description: '', inputSchema: {} }))), /300/)
  assert.throws(() => checkHomeTools([{ name: 't', description: 'x'.repeat(1024 * 1024), inputSchema: {} }]), /1 MiB/)
})

test('BRIDGE_CALL_MS covers the longest tool wait (600 s) plus a margin', () => {
  assert.ok(BRIDGE_CALL_MS >= 660_000)
})
