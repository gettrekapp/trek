// scripts/serverWorkflowNodes.test.mjs — a run's property values (values.ts) and the node handlers (nodes.ts), against a fake env.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runValues } from '../server/src/workflows/values.ts'

const project = {
  id: 'p1', name: 'Demo', settings: {}, globalSessions: [],
  repositories: [{
    id: 'r1', name: 'app', path: '/repo',
    branchData: { 'feat/x': { tag: 'review', customTags: ['urgent'], note: 'hi', ticket: 'TOW-1', pr: 'https://github.com/o/r/pull/3', prWatch: {} } },
    worktrees: [{ id: 'wt1', name: 'feat-x', path: '/repo-x', branch: 'feat/x', isMain: false, loaded: true, sessions: [] }]
  }]
}
const baseRun = { subject: { repositoryId: 'r1', worktreeId: 'wt1' }, inputs: { env: 'dev' }, trigger: { kind: 'manual', by: 'user' }, steps: [{ nodeId: 'sh', status: 'succeeded', outputs: { exitCode: 0 } }, { nodeId: 'bad', status: 'failed' }] }

test('runValues: subject, inputs, trigger and step outputs', () => {
  const v = runValues(project, baseRun)
  assert.deepEqual(v.worktree, { id: 'wt1', name: 'feat-x', branch: 'feat/x', path: '/repo-x', tag: 'review', customTags: ['urgent'], note: 'hi' })
  assert.deepEqual(v.ticket, { id: 'TOW-1' })
  assert.deepEqual(v.pr, { url: 'https://github.com/o/r/pull/3', watched: true })
  assert.deepEqual(v.inputs, { env: 'dev' })
  assert.deepEqual(v.trigger, { kind: 'manual', by: 'user' })
  assert.deepEqual(v.steps, { sh: { error: null, exitCode: 0 }, bad: { error: null } })
})

test('runValues: no subject, or a subject that is gone, reads as nulls', () => {
  assert.deepEqual([runValues(project, { ...baseRun, subject: null }).worktree, runValues(project, { ...baseRun, subject: { repositoryId: 'r1', worktreeId: 'gone' } }).ticket], [null, null])
})
