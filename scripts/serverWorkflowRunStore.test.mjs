// scripts/serverWorkflowRunStore.test.mjs — workflow runs on disk (server/src/workflows/runStore.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowRunStore, MAX_RUN_FILE_BYTES } from '../server/src/workflows/runStore.ts'
import { MAX_KEPT_RUNS } from '../src/shared/model/workflows.ts'

const run = (id, over = {}) => ({ id, projectId: 'p1', workflowId: 'w1', workflowName: 'W', workflowVersion: 1, snapshot: { inputs: [], nodes: [], edges: [] }, subject: null, inputs: {}, trigger: { kind: 'manual', by: 'user' }, status: 'succeeded', steps: [], startedAt: 1, updatedAt: 1, ...over })

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-wfruns-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('save, get, list newest first; survives a reload', (t) => {
  const dir = tmp(t)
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

test('retention keeps active runs and the newest ended ones per workflow', (t) => {
  const s = new WorkflowRunStore(tmp(t))
  s.save(run('live', { startedAt: 0, status: 'running' }))
  for (let i = 1; i <= MAX_KEPT_RUNS + 3; i++) s.save(run(`r${i}`, { startedAt: i }))
  s.save(run('other', { workflowId: 'w2', startedAt: 0 }))
  const kept = s.list('p1', 'w1')
  assert.equal(kept.length, MAX_KEPT_RUNS + 1)
  assert.ok(kept.some((r) => r.id === 'live'))
  assert.ok(!kept.some((r) => r.id === 'r1'))
  assert.equal(s.list('p1', 'w2').length, 1)
})

test('removeWorkflow and removeProject; a corrupt file is set aside', (t) => {
  const dir = tmp(t)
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

test('a run that just ended is never dropped by its own save', (t) => {
  const s = new WorkflowRunStore(tmp(t))
  s.save(run('long', { startedAt: 0, status: 'running' }))
  for (let i = 1; i <= MAX_KEPT_RUNS; i++) s.save(run(`r${i}`, { startedAt: i, endedAt: i }))
  s.save(run('long', { startedAt: 0, status: 'succeeded', endedAt: 1000 }))
  assert.ok(s.get('p1', 'long'))
  assert.ok(!s.get('p1', 'r1'))
})

test('an unreadable file that cannot be set aside keeps the project memory-only and is not overwritten', (t) => {
  const dir = tmp(t)
  writeFileSync(join(dir, 'p1.json'), '{nope')
  const logs = []
  const s = new WorkflowRunStore(dir, (m) => logs.push(m), { rename: () => { throw new Error('locked') } })
  assert.equal(logs.length, 1)
  s.save(run('r1'))
  assert.equal(s.get('p1', 'r1').id, 'r1')
  assert.equal(readFileSync(join(dir, 'p1.json'), 'utf8'), '{nope')
})

test('a failing write does not throw and keeps the runs in memory', (t) => {
  const logs = []
  const s = new WorkflowRunStore(tmp(t), (m) => logs.push(m), { write: () => { throw new Error('ENOSPC') } })
  s.save(run('r1'))
  assert.equal(s.get('p1', 'r1').id, 'r1')
  assert.ok(logs.length >= 1)
})

test('ended runs keep the last 4096 characters of stdout and stderr', (t) => {
  const s = new WorkflowRunStore(tmp(t))
  const step = { nodeId: 'a', kind: 'action.shell', status: 'succeeded', outputs: { stdout: 'x'.repeat(10_000) + 'END', stderr: 'short', code: 0 }, startedAt: 1 }
  s.save(run('live', { status: 'running', steps: [structuredClone(step)] }))
  assert.equal(s.get('p1', 'live').steps[0].outputs.stdout.length, 10_003)
  s.save(run('done', { steps: [step] }))
  const out = s.get('p1', 'done').steps[0].outputs
  assert.equal(out.stdout.length, 4097)
  assert.ok(out.stdout.startsWith('…') && out.stdout.endsWith('END'))
  assert.equal(out.stderr, 'short')
  assert.equal(out.code, 0)
})

test('the project file is bounded: oldest ended runs go first, active never', (t) => {
  const s = new WorkflowRunStore(tmp(t), undefined, { maxFileBytes: 3000 })
  const pad = 'y'.repeat(1000)
  s.save(run('live', { status: 'running', startedAt: 0, error: pad }))
  for (let i = 1; i <= 5; i++) s.save(run(`r${i}`, { startedAt: i, endedAt: i, error: pad }))
  const ids = s.list('p1').map((r) => r.id)
  assert.ok(ids.includes('live'))
  assert.ok(ids.includes('r5'))
  assert.ok(!ids.includes('r1'))
  assert.ok(MAX_RUN_FILE_BYTES === 16 * 1024 * 1024)
})

test('the file bound counts bytes, not characters', (t) => {
  const s = new WorkflowRunStore(tmp(t), undefined, { maxFileBytes: 5000 })
  // 600 characters of 3 bytes each: 1800 bytes a run, so only two of three fit in 5000 bytes (they would as characters)
  const pad = '€'.repeat(600)
  for (let i = 1; i <= 3; i++) s.save(run(`r${i}`, { startedAt: i, endedAt: i, error: pad }))
  assert.deepEqual(s.list('p1').map((r) => r.id), ['r3', 'r2'])
})

test('ids with special characters round-trip through the file name', (t) => {
  const dir = tmp(t)
  new WorkflowRunStore(dir).save(run('r1', { projectId: 'a%b c', status: 'running' }))
  assert.deepEqual(new WorkflowRunStore(dir).active().map((r) => r.id), ['r1'])
})

test('malformed entries in a runs array are dropped, logged once', (t) => {
  const dir = tmp(t)
  writeFileSync(join(dir, 'p1.json'), JSON.stringify({ schema: 1, runs: [null, 5, { id: 'x' }, run('ok')] }))
  const logs = []
  const s = new WorkflowRunStore(dir, (m) => logs.push(m))
  assert.deepEqual(s.list('p1').map((r) => r.id), ['ok'])
  assert.equal(logs.length, 1)
})

test('a newer schema is named as such', (t) => {
  const dir = tmp(t)
  writeFileSync(join(dir, 'p1.json'), JSON.stringify({ schema: 2, runs: [] }))
  const logs = []
  new WorkflowRunStore(dir, (m) => logs.push(m))
  assert.match(logs[0], /newer schema 2; set aside/)
})
