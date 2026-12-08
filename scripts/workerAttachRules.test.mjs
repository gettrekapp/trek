import test from 'node:test'
import assert from 'node:assert/strict'
import { scrubSecret, windowAttachProblem, workerAttachProblem } from '../src/main/workerAttachRules.ts'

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
