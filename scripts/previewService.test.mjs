// scripts/previewService.test.mjs — the preview plugin's records and service (hosted previews P2),
// over a fake host (real git) and the in-memory fake cloud.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RecordStore } from '../plugins/preview/server/records.ts'

test('records: per project, repository and branch; saved 0600; updated; forgotten', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-rec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'records.json')
  const r = new RecordStore(file)
  const key = { projectId: 'p', repoId: 'r', branch: 'feature/x' }
  assert.equal(r.get(key), null)
  r.set(key, { environmentId: 'e1', url: 'https://u', size: 'shared-1x' })
  r.update(key, { lastDeployId: 'd1', lastDeployAt: 5, lastSnapshotBytes: 9 })
  assert.deepEqual(new RecordStore(file).get(key), { environmentId: 'e1', url: 'https://u', size: 'shared-1x', lastDeployId: 'd1', lastDeployAt: 5, lastSnapshotBytes: 9 })
  assert.equal(new RecordStore(file).get({ ...key, branch: 'feature' }), null)
  assert.equal(statSync(file).mode & 0o777, process.platform === 'win32' ? statSync(file).mode & 0o777 : 0o600)
  r.forget(key)
  assert.equal(new RecordStore(file).get(key), null)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, records: {} })
})

test('records: an unreadable file reads as empty and is not overwritten until a write', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-rec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'records.json')
  writeFileSync(file, '{oops')
  const r = new RecordStore(file)
  assert.equal(r.get({ projectId: 'p', repoId: 'r', branch: 'b' }), null)
  assert.equal(readFileSync(file, 'utf8'), '{oops')
})
