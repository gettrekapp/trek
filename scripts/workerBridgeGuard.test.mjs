import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgedCallProblem, isMachineLocalTool } from '../server/src/workers/bridgeGuard.ts'

const index = { worktrees: new Map([['wt1', { workerId: 'w1', repoId: 'r1', homeRepoId: 'hr1' }]]), sessions: new Map([['s1', 'w1'], ['s2', 'w2'], ['hs', 'w1']]) }
const notHome = () => false
const ask = (args, over = {}) => bridgedCallProblem({ tool: 'list_tasks', args, workerId: 'w1', index, isHomeSession: notHome, ...over })
const UNKNOWN = 'terminalId is not a session on this worker server (or home has not seen it yet)'

test('machine-local tools are refused for a worker session', () => {
  for (const t of ['sim_tap', 'sim_screenshot', 'get_stack', 'start_stack', 'stop_stack', 'read_stack_log']) assert.equal(isMachineLocalTool(t), true, t)
  assert.equal(isMachineLocalTool('list_tasks'), false)
  assert.deepEqual(ask({}, { tool: 'start_stack' }), { code: 'BAD_REQUEST', message: 'start_stack is not available on worker servers yet' })
})

test('terminalId must be one of this worker\'s sessions', () => {
  assert.equal(ask({ terminalId: 's1' }), null)
  assert.deepEqual(ask({ terminalId: 's2' }), { code: 'FORBIDDEN', message: UNKNOWN })
  assert.deepEqual(ask({ terminalId: 'home-session' }), { code: 'FORBIDDEN', message: UNKNOWN })
  assert.equal(ask({}), null)
  assert.equal(ask({ terminalId: '' }), null)
  assert.equal(ask({ terminalId: 7 }).code, 'BAD_REQUEST')
})

test("a terminalId that is one of home's own sessions is refused, whatever the index says", () => {
  const isHomeSession = (id) => id === 'hs'
  assert.deepEqual(ask({ terminalId: 'hs' }, { isHomeSession }), { code: 'FORBIDDEN', message: "terminalId is one of the home server's own sessions, not this worker's" })
  assert.equal(ask({ terminalId: 's1' }, { isHomeSession }), null)
})

test('no index yet (the worker has not been mirrored): a call naming a session is refused', () => {
  assert.deepEqual(ask({ terminalId: 's1' }, { index: undefined }), { code: 'FORBIDDEN', message: UNKNOWN })
})
