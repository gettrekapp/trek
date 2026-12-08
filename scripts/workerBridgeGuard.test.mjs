import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgedCallProblem, isMachineLocalTool } from '../server/src/workers/bridgeGuard.ts'

const index = { worktrees: new Map([['wt1', { workerId: 'w1', repoId: 'r1', homeRepoId: 'hr1' }]]), sessions: new Map([['s1', 'w1'], ['s2', 'w2']]) }

test('machine-local tools are refused for a worker session', () => {
  for (const t of ['sim_tap', 'sim_screenshot', 'get_stack', 'start_stack', 'stop_stack', 'read_stack_log']) assert.equal(isMachineLocalTool(t), true, t)
  assert.equal(isMachineLocalTool('list_tasks'), false)
  assert.deepEqual(bridgedCallProblem({ tool: 'start_stack', args: {}, workerId: 'w1', index }), { code: 'BAD_REQUEST', message: 'start_stack is not available on worker servers yet', reason: 'worker' })
})

test('terminalId must be one of this worker\'s sessions', () => {
  assert.equal(bridgedCallProblem({ tool: 'list_tasks', args: { terminalId: 's1' }, workerId: 'w1', index }), null)
  assert.deepEqual(bridgedCallProblem({ tool: 'list_tasks', args: { terminalId: 's2' }, workerId: 'w1', index }).code, 'FORBIDDEN')
  assert.deepEqual(bridgedCallProblem({ tool: 'list_tasks', args: { terminalId: 'home-session' }, workerId: 'w1', index }).code, 'FORBIDDEN')
  assert.equal(bridgedCallProblem({ tool: 'list_tasks', args: {}, workerId: 'w1', index }), null)
  assert.equal(bridgedCallProblem({ tool: 'list_tasks', args: { terminalId: '' }, workerId: 'w1', index }), null)
  assert.equal(bridgedCallProblem({ tool: 'list_tasks', args: { terminalId: 7 }, workerId: 'w1', index }).code, 'BAD_REQUEST')
})

test('no index yet (the worker has not been mirrored): a call naming a session is refused', () => {
  assert.equal(bridgedCallProblem({ tool: 'list_tasks', args: { terminalId: 's1' }, workerId: 'w1', index: undefined }).code, 'FORBIDDEN')
})
