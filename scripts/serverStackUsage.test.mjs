// scripts/serverStackUsage.test.mjs — stack.usage: the project's starting and running dev stacks against its
// maxRunningStacks. Stub stack.sh and docker first on PATH (scripts/machineHarness.mjs); no real stack runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, refused, setup, skip } from './machineHarness.mjs'

test('stack.usage counts the project\'s starting stacks against its limit', { skip }, async (t) => {
  const s = await setup(t, { stackBody: 'if [ "$1" = up ]; then sleep 30; fi' })
  const ref = { projectId: s.projectId, worktreeId: s.worktreeAt(s.feature).id }
  s.projects.apply(s.projectId, (d) => {
    d.settings.maxRunningStacks = 2
  })
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 0, max: 2 })
  assert.equal((await s.call('stack.up', { ...ref, starter: false })).ok, true)
  t.after(() => s.call('stack.down', ref))
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 1, max: 2 })
  assert.equal(calls().filter((c) => c.startsWith('stack|')).length, 1, 'usage runs no stack.sh')
})

test('stack.usage without a limit has max null; a project that is not there is refused', { skip }, async (t) => {
  const s = await setup(t)
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 0, max: null })
  refused(await s.call('stack.usage', { projectId: 'nope' }), 'NOT_FOUND')
})
