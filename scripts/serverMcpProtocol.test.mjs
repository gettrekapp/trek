// scripts/serverMcpProtocol.test.mjs — MCP JSON-RPC: initialize, ping, tools/list, tools/call, notifications, batches.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleMcpBody, MAX_BATCH } from '../server/src/mcp/protocol.ts'
import { mcpContent } from '../src/shared/plugins/server.ts'

const tools = [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }]
const ctx = {
  serverVersion: '0.2.0',
  instructions: 'Use these tools.',
  tools,
  call: async (name, args) => {
    if (name === 'boom') throw new Error('it broke')
    return { echoed: args }
  }
}
const body = (v) => JSON.stringify(v)

test('initialize negotiates the protocol version', async () => {
  const r = await handleMcpBody(body({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }), ctx)
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.result, {
    protocolVersion: '2025-03-26',
    capabilities: { tools: {} },
    serverInfo: { name: 'trek-dev', version: '0.2.0' },
    instructions: 'Use these tools.'
  })
  const unknown = await handleMcpBody(body({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }), ctx)
  assert.equal(unknown.json.result.protocolVersion, '2025-06-18')
})

test('ping, tools/list and an unknown method', async () => {
  assert.deepEqual((await handleMcpBody(body({ jsonrpc: '2.0', id: 1, method: 'ping' }), ctx)).json, { jsonrpc: '2.0', id: 1, result: {} })
  assert.deepEqual((await handleMcpBody(body({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), ctx)).json.result, { tools })
  assert.equal((await handleMcpBody(body({ jsonrpc: '2.0', id: 3, method: 'nope' }), ctx)).json.error.code, -32601)
})

test('tools/call: text content, isError on a throw, -32602 for an unknown tool', async () => {
  const ok = await handleMcpBody(body({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } }), ctx)
  assert.deepEqual(ok.json.result, { content: [{ type: 'text', text: JSON.stringify({ echoed: { a: 1 } }, null, 2) }], isError: false })
  const err = await handleMcpBody(body({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'boom', arguments: {} } }), { ...ctx, tools: [...tools, { name: 'boom', description: '', inputSchema: { type: 'object' } }] })
  assert.deepEqual(err.json.result, { content: [{ type: 'text', text: 'it broke' }], isError: true })
  const unknown = await handleMcpBody(body({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'missing', arguments: {} } }), ctx)
  assert.equal(unknown.json.error.code, -32602)
  assert.match(unknown.json.error.message, /Unknown tool: missing/)
})

test('notifications get 202 and no body; batches return arrays', async () => {
  const n = await handleMcpBody(body({ jsonrpc: '2.0', method: 'notifications/initialized' }), ctx)
  assert.deepEqual(n, { status: 202 })
  const batch = await handleMcpBody(body([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]), ctx)
  assert.equal(batch.status, 200)
  assert.deepEqual(batch.json.map((r) => r.id), [1, 2])
})

test('a body that is not JSON is a 400 parse error', async () => {
  const r = await handleMcpBody('{nope', ctx)
  assert.equal(r.status, 400)
  assert.equal(r.json.error.code, -32700)
})

test('an oversized batch gets one error and runs nothing', async () => {
  let calls = 0
  const counting = { ...ctx, call: async () => { calls++; return {} } }
  const entries = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'echo' } }))
  const r = await handleMcpBody(body(entries), counting)
  assert.deepEqual(r, { status: 200, json: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch too large (max 50)' } } })
  assert.equal(calls, 0)
  const ok = await handleMcpBody(body(entries.slice(0, MAX_BATCH)), counting)
  assert.equal(ok.json.length, MAX_BATCH)
})

test('an empty batch is an invalid request, not a 202', async () => {
  const r = await handleMcpBody('[]', ctx)
  assert.deepEqual(r, { status: 200, json: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } } })
})

test('ids that are not string, number or null are invalid requests', async () => {
  for (const id of [{}, [], true]) {
    const r = await handleMcpBody(body({ jsonrpc: '2.0', id, method: 'ping' }), ctx)
    assert.equal(r.status, 200)
    assert.equal(r.json.id, null)
    assert.equal(r.json.error.code, -32600)
  }
  assert.deepEqual(await handleMcpBody(body({ jsonrpc: '2.0', id: null, method: 'ping' }), ctx), { status: 202 })
  assert.equal((await handleMcpBody(body({ jsonrpc: '2.0', id: 'a', method: 'ping' }), ctx)).json.id, 'a')
})

test('tools/call passes the request signal to the tool', async () => {
  const seen = []
  const signal = new AbortController().signal
  const withSignal = { ...ctx, call: async (_name, _args, s) => { seen.push(s); return {} } }
  await handleMcpBody(body({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } }), withSignal, signal)
  await handleMcpBody(body([{ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } }]), withSignal, signal)
  assert.deepEqual(seen, [signal, signal])
})

test('tools/call: a result of MCP content items goes out as that content; invalid items are an error result', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const image = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
  const jpeg = { type: 'image', data: '/9j/', mimeType: 'image/jpeg' }
  const text = { type: 'text', text: 'hi' }
  const answer = (result) => ({ ...ctx, tools: [{ name: 'shot', description: '', inputSchema: { type: 'object' } }], call: async () => result })
  const call = async (result) => (await handleMcpBody(body({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shot', arguments: {} } }), answer(result))).json.result
  assert.deepEqual(await call(mcpContent([image, text])), { content: [image, text], isError: false })
  assert.deepEqual(await call(mcpContent([jpeg])), { content: [jpeg], isError: false })
  assert.deepEqual(await call(mcpContent(Array.from({ length: 8 }, () => text))), { content: Array.from({ length: 8 }, () => text), isError: false })
  // Only the marker makes content: a look-alike plain object is still JSON text.
  assert.deepEqual(await call({ content: [text] }), { content: [{ type: 'text', text: JSON.stringify({ content: [text] }, null, 2) }], isError: false })
  const bad = { content: [{ type: 'text', text: 'bad tool content' }], isError: true }
  for (const items of [
    [],
    Array.from({ length: 9 }, () => text),
    [{ type: 'audio', data: 'x', mimeType: 'audio/wav' }],
    [{ type: 'image', data: 5, mimeType: 'image/png' }],
    [{ type: 'image', data: 'x', mimeType: 'image/gif' }],
    [{ type: 'text', text: 7 }],
    [null]
  ]) assert.deepEqual(await call(mcpContent(items)), bad, JSON.stringify(items))
  assert.deepEqual(await call(mcpContent('nope')), bad)
})

test('tools/call: content items are rebuilt, capped and only kept with the marker; a bad one is logged', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const answer = (result) => ({ ...ctx, tools: [{ name: 'shot', description: '', inputSchema: { type: 'object' } }], call: async () => result })
  const call = async (result) => (await handleMcpBody(body({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shot', arguments: {} } }), answer(result))).json.result
  const bad = { content: [{ type: 'text', text: 'bad tool content' }], isError: true }
  // Only the listed keys go out.
  assert.deepEqual(await call(mcpContent([{ type: 'image', data: 'AA==', mimeType: 'image/png', extra: 1 }, { type: 'text', text: 'hi', annotations: {} }])), {
    content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }, { type: 'text', text: 'hi' }],
    isError: false
  })
  // A copy through JSON loses the marker: JSON text.
  const copy = JSON.parse(JSON.stringify(mcpContent([{ type: 'text', text: 'hi' }])))
  assert.deepEqual(await call(copy), { content: [{ type: 'text', text: JSON.stringify(copy, null, 2) }], isError: false })
  // The caps: 8,000,000 characters an image, 16,000,000 in all.
  const big = 'A'.repeat(8_000_000)
  assert.equal((await call(mcpContent([{ type: 'image', data: big, mimeType: 'image/png' }]))).isError, false)
  assert.deepEqual(await call(mcpContent([{ type: 'image', data: big + 'A', mimeType: 'image/png' }])), bad)
  assert.equal((await call(mcpContent([{ type: 'image', data: big, mimeType: 'image/png' }, { type: 'image', data: big, mimeType: 'image/png' }]))).isError, false)
  assert.deepEqual(await call(mcpContent([{ type: 'image', data: big, mimeType: 'image/png' }, { type: 'image', data: big, mimeType: 'image/png' }, { type: 'text', text: 'x' }])), bad)
  const warned = warn.mock.calls.map((c) => c.arguments[0])
  assert.equal(warned.length, 2)
  for (const w of warned) assert.match(w, /^\[mcp\] shot: bad tool content \(.+\)$/)
  assert.match(warned[0], /image/)
  assert.match(warned[1], /16000000|total/)
})
