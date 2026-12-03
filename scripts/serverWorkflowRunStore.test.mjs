// scripts/serverWorkflowRunStore.test.mjs — workflow runs on disk (server/src/workflows/runStore.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { MAX_KEPT_RUNS } from '../src/shared/model/workflows.ts'

const run = (id, over = {}) => ({ id, projectId: 'p1', workflowId: 'w1', workflowName: 'W', workflowVersion: 1, snapshot: { inputs: [], nodes: [], edges: [] }, subject: null, inputs: {}, trigger: { kind: 'manual', by: 'user' }, status: 'succeeded', steps: [], startedAt: 1, updatedAt: 1, ...over })

test('save, get, list newest first; survives a reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-wfruns-'))
  const s = new WorkflowRunStore(dir)
  s.save(run('r1', { startedAt: 1 }))
  s.save(run('r2', { startedAt: 2, status: 'waiting' }))
  s.save(run('r1', { startedAt: 1, status: 'failed' }))
  const again = new WorkflowRunStore(dir)
  assert.deepEqual(again.list('p1', 'w1').map((r) => [r.id, r.status]), [['r2', 'waiting'], ['r1', 'failed']])
  assert.equal(again.get('p1', 'r1').status, 'failed')
  assert.equal(again.get('p1', 'nope'), undefined)
  assert.deepEqual(again.active().map((r) => r.id), ['r2'])
})

test('retention keeps active runs and the newest ended ones per workflow', () => {
  const s = new WorkflowRunStore(mkdtempSync(join(tmpdir(), 'trek-wfruns-')))
  s.save(run('live', { startedAt: 0, status: 'running' }))
  for (let i = 1; i <= MAX_KEPT_RUNS + 3; i++) s.save(run(`r${i}`, { startedAt: i }))
  s.save(run('other', { workflowId: 'w2', startedAt: 0 }))
  const kept = s.list('p1', 'w1')
  assert.equal(kept.length, MAX_KEPT_RUNS + 1)
  assert.ok(kept.some((r) => r.id === 'live'))
  assert.ok(!kept.some((r) => r.id === 'r1'))
  assert.equal(s.list('p1', 'w2').length, 1)
})

test('removeWorkflow and removeProject; a corrupt file is set aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-wfruns-'))
  writeFileSync(join(dir, 'p9.json'), '{nope')
  const logs = []
  const s = new WorkflowRunStore(dir, (m) => logs.push(m))
  assert.deepEqual(s.list('p9'), [])
  assert.ok(readdirSync(dir).some((f) => f.startsWith('p9.json.bad-')))
  assert.equal(logs.length, 1)
  s.save(run('r1'))
  s.removeWorkflow('p1', 'w1')
  assert.deepEqual(s.list('p1'), [])
  s.save(run('r2'))
  s.removeProject('p1')
  assert.deepEqual(new WorkflowRunStore(dir).list('p1'), [])
})
