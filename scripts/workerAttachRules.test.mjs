import test from 'node:test'
import assert from 'node:assert/strict'
import { attachFlow, reattachFlow, scrubSecret, windowAttachProblem, workerAttachProblem } from '../src/main/workerAttachRules.ts'
import { sameServerUrl } from '../src/shared/appServerRules.ts'

const side = (over = {}) => ({ url: 'wss://b.example/', connected: true, capabilities: ['worker'], serverId: 'B', ...over })

test('a connected worker-capable server on another machine may be attached', () => {
  assert.equal(workerAttachProblem({ home: side({ url: 'wss://a.example/', serverId: 'A' }), worker: side() }), null)
})

test('refusals, each with its reason', () => {
  const home = side({ url: 'wss://a.example/', serverId: 'A' })
  assert.match(workerAttachProblem({ home: side({ connected: false }), worker: side() }), /not connected to this window's server/i)
  assert.match(workerAttachProblem({ home, worker: side({ connected: false }) }), /not connected to that server/i)
  assert.match(workerAttachProblem({ home: { ...home, capabilities: [] }, worker: side() }), /this window's server is too old/i)
  assert.match(workerAttachProblem({ home, worker: side({ capabilities: [] }) }), /that server is too old/i)
  assert.match(workerAttachProblem({ home, worker: side({ serverId: 'A' }) }), /this window's own server/i)
  assert.match(workerAttachProblem({ home, worker: side({ url: 'ws://127.0.0.1:7788/' }) }), /loopback/i)
})

test('two servers on this machine (both loopback) may be paired', () => {
  assert.equal(workerAttachProblem({ home: side({ url: 'ws://127.0.0.1:1/', serverId: 'A' }), worker: side({ url: 'ws://localhost:2/' }) }), null)
})

test('the same entry for home and worker is refused', () => {
  assert.match(windowAttachProblem({ serverEntryId: 'a', projectId: 'p' }, 'a', 'p', 'a'), /this window's own server/i)
})

test("home must be the window's own server and project", () => {
  const target = { serverEntryId: 'home', projectId: 'p1' }
  assert.equal(windowAttachProblem(target, 'home', 'p1', 'w'), null)
  assert.match(windowAttachProblem(null, 'home', 'p1', 'w'), /window has no project/i)
  assert.match(windowAttachProblem(target, 'other', 'p1', 'w'), /not this window's server/i)
  assert.match(windowAttachProblem(target, 'home', 'p2', 'w'), /not this window's project/i)
})

test('scrubSecret takes every copy of the token out of a message', () => {
  assert.equal(scrubSecret('bad token abc123 (abc123)', 'abc123'), 'bad token [token] ([token])')
  assert.equal(scrubSecret('no token here', 'abc123'), 'no token here')
  assert.equal(scrubSecret('kept as is', ''), 'kept as is')
})

test('sameServerUrl compares normalised URLs; false when either does not parse', () => {
  assert.equal(sameServerUrl('wss://b.example', 'wss://B.example/'), true)
  assert.equal(sameServerUrl('ws://127.0.0.1:7788/', 'ws://127.0.0.1:7788'), true)
  assert.equal(sameServerUrl('wss://b.example/', 'wss://c.example/'), false)
  assert.equal(sameServerUrl('wss://b.example:1/', 'wss://b.example:2/'), false)
  assert.equal(sameServerUrl('not a url', 'not a url'), false)
  assert.equal(sameServerUrl('', 'wss://b.example/'), false)
  assert.equal(sameServerUrl(' wss://b.example ', 'wss://b.example/'), true, 'trimmed')
})

const TOKEN = 'tok_SECRET_123'
const coded = (code, message) => Object.assign(new Error(message), { code })
const flow = (over = {}) => ({
  workerName: 'Builder',
  windowProblem: () => null,
  mint: async () => ({ token: TOKEN, name: 'worker-trek-abcd1234' }),
  ...over
})

test('attachFlow hands the minted token to home and returns exactly {workerId}', async () => {
  let sent = null
  const result = await attachFlow({ ...flow(), home: async (token) => { sent = token; return { workerId: 'w1', extra: TOKEN } } })
  assert.equal(sent, TOKEN)
  assert.deepEqual(result, { workerId: 'w1' })
})

test('reattachFlow resolves to undefined', async () => {
  assert.equal(await reattachFlow({ ...flow(), home: async () => null }), undefined)
})

test("home's refusal never carries the token, and names the token to revoke", async () => {
  await assert.rejects(
    attachFlow({ ...flow(), home: async (token) => { throw coded('INVALID', `bad token ${token} for ${token}`) } }),
    (err) => {
      assert.ok(err instanceof Error)
      assert.ok(!err.message.includes(TOKEN), err.message)
      assert.equal(err.code, undefined)
      assert.match(err.message, /^This window's server did not take the worker: bad token \[token\]/)
      assert.match(err.message, /A token named worker-trek-abcd1234 was made on Builder; remove it there with `trek-server token revoke worker-trek-abcd1234`\./)
      assert.doesNotMatch(err.message, /may have gone through/)
      return true
    }
  )
})

test('a timeout or lost connection to home says the attach may have gone through', async () => {
  for (const code of ['TIMEOUT', 'NOT_CONNECTED']) {
    await assert.rejects(attachFlow({ ...flow(), home: async () => { throw coded(code, 'no answer') } }), /may have gone through: check Settings → Servers before trying again/)
  }
})

test('a failed mint is a plain Error and home is never called', async () => {
  let called = false
  await assert.rejects(
    attachFlow({ ...flow({ mint: async () => { throw coded('FORBIDDEN', 'nope') } }), home: async () => { called = true } }),
    (err) => err.code === undefined && /That server did not make a worker token: nope/.test(err.message)
  )
  assert.equal(called, false)
})

test('an empty or missing minted token is refused before home is called', async () => {
  for (const token of ['', undefined, 42]) {
    let called = false
    await assert.rejects(attachFlow({ ...flow({ mint: async () => ({ token, name: 'n' }) }), home: async () => { called = true } }), /did not make a worker token/)
    assert.equal(called, false)
  }
})

test('the window is checked again after the mint, before home is called', async () => {
  let called = false
  let checks = 0
  await assert.rejects(
    attachFlow({ ...flow({ windowProblem: () => (++checks >= 1 ? "That is not this window's project" : null) }), home: async () => { called = true } }),
    (err) => !err.message.includes(TOKEN) && /not this window's project/.test(err.message) && /trek-server token revoke worker-trek-abcd1234/.test(err.message)
  )
  assert.equal(called, false)
})
