// scripts/previewService.test.mjs — the preview plugin's records and service (hosted previews P2),
// over a fake host (real git) and the in-memory fake cloud.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RecordStore } from '../plugins/preview/server/records.ts'
import { PreviewService } from '../plugins/preview/server/service.ts'
import { startFakeCloud } from './previewFakeCloud.mjs'
import { makeHost } from './previewHost.mjs'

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

async function setup(t, opts = {}) {
  const h = makeHost(t, opts)
  const cloud = await startFakeCloud(opts.cloud)
  t.after(() => cloud.close())
  h.state.secrets.set('preview', JSON.stringify({ url: cloud.url, key: cloud.key }))
  h.state.repoSettings = { service: 'web', port: 80, env: 'A=1' }
  const wt = h.addWorktree('feature/x', 'fx')
  const svc = new PreviewService(h.host)
  const codeOf = (p) => p.then(() => null, (e) => ({ code: e.code, reason: e.reason ?? e.details?.reason, message: e.message }))
  return { ...h, cloud, wt, svc, codeOf }
}

test('deploy: creates the environment, uploads the worktree as it is, starts a deploy, records it', async (t) => {
  const s = await setup(t)
  writeFileSync(join(s.wt.path, 'uncommitted.txt'), 'work in progress\n')
  s.state.branchSettings['feature/x'] = { env: 'B=2' }
  const res = await s.svc.deploy('p', s.wt.id)
  assert.match(res.deployId, /^d/)
  assert.equal(res.url, 'https://x-abcdef.preview.test')
  const [env] = [...s.cloud.envs.values()]
  assert.equal(env.label, 'x')
  assert.equal(env.size, 'shared-1x')
  assert.deepEqual(env.deploys[0].request, { snapshotId: [...env.snapshots.keys()][0], composeFiles: ['docker-compose.yml'], service: 'web', port: 80, env: { A: '1', B: '2' } })
  assert.deepEqual(s.cloud.snapshotNames(env.id).sort(), ['docker-compose.yml', 'uncommitted.txt'])
  const rec = JSON.parse(readFileSync(join(s.dataDir, 'records.json'), 'utf8')).records
  const only = Object.values(rec)[0]
  assert.equal(only.environmentId, env.id)
  assert.equal(only.lastDeployId, res.deployId)
  assert.ok(only.lastSnapshotBytes > 0)
  assert.deepEqual(readdirSync(s.dataDir).filter((f) => f.startsWith('upload-')), [], 'the temp tarball is removed')
})

test('a second deploy reuses the environment; a deploy while one runs is CONFLICT busy', async (t) => {
  const s = await setup(t)
  const first = await s.svc.deploy('p', s.wt.id)
  assert.deepEqual(await s.codeOf(s.svc.deploy('p', s.wt.id)), { code: 'CONFLICT', reason: 'busy', message: 'a deploy is already running' })
  const envId = [...s.cloud.envs.keys()][0]
  s.cloud.finish(envId, 'live')
  const second = await s.svc.deploy('p', s.wt.id)
  assert.notEqual(second.deployId, first.deployId)
  assert.equal(s.cloud.envs.size, 1)
  const both = Promise.all([s.svc.deploy('p', s.wt.id), s.svc.deploy('p', s.wt.id)].map((p) => s.codeOf(p)))
  const [a, b] = await both
  assert.ok([a, b].some((r) => r?.reason === 'busy'), 'two at once here: one is refused before any upload')
})

test('settings and account problems answer before anything reaches the cloud', async (t) => {
  const s = await setup(t)
  s.state.repoSettings = { port: 80 }
  assert.equal((await s.codeOf(s.svc.deploy('p', s.wt.id))).reason, 'not-configured')
  s.state.repoSettings = { service: 'web', port: 80, env: 'bad line' }
  assert.equal((await s.codeOf(s.svc.deploy('p', s.wt.id))).code, 'BAD_REQUEST')
  s.state.repoSettings = { service: 'web', port: 80 }
  s.state.secrets.delete('preview')
  assert.equal((await s.codeOf(s.svc.deploy('p', s.wt.id))).code, 'NOT_SIGNED_IN')
  s.state.enabled = false
  assert.equal((await s.codeOf(s.svc.deploy('p', s.wt.id))).code, 'BAD_REQUEST')
  assert.deepEqual(s.cloud.calls, [])
})

test('status: none without a record; the cloud state with the url; NOT_FOUND forgets; signed-out and offline once a record exists', async (t) => {
  const s = await setup(t)
  assert.deepEqual(await s.svc.status('p', s.wt.id), { state: 'none' })
  await s.svc.deploy('p', s.wt.id)
  const envId = [...s.cloud.envs.keys()][0]
  const building = await s.svc.status('p', s.wt.id)
  assert.equal(building.state, 'building')
  assert.equal(building.url, 'https://x-abcdef.preview.test')
  s.cloud.finish(envId, 'failed', { error: 'compose up failed' })
  const failed = await s.svc.status('p', s.wt.id)
  assert.deepEqual([failed.state, failed.error], ['failed', 'compose up failed'])
  s.state.secrets.set('preview', JSON.stringify({ url: s.cloud.url, key: 'wrong-key-000' }))
  assert.equal((await s.svc.status('p', s.wt.id)).state, 'signed-out')
  s.state.secrets.set('preview', JSON.stringify({ url: 'http://127.0.0.1:1', key: s.cloud.key }))
  assert.equal((await s.svc.status('p', s.wt.id)).state, 'offline')
  s.state.secrets.set('preview', JSON.stringify({ url: s.cloud.url, key: s.cloud.key }))
  s.cloud.envs.delete(envId) // the cloud's TTL deleted it
  assert.deepEqual(await s.svc.status('p', s.wt.id), { state: 'none' })
  assert.equal(Object.keys(JSON.parse(readFileSync(join(s.dataDir, 'records.json'), 'utf8')).records).length, 0)
})

test('deploy after the cloud deleted the environment: a new one is made', async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  s.cloud.envs.clear()
  const again = await s.svc.deploy('p', s.wt.id)
  assert.equal(s.cloud.envs.size, 1)
  assert.equal([...s.cloud.envs.values()][0].deploys[0].id, again.deployId)
})

test('log: the last deploy by default, after a seq', async (t) => {
  const s = await setup(t)
  const { deployId } = await s.svc.deploy('p', s.wt.id)
  const envId = [...s.cloud.envs.keys()][0]
  s.cloud.log(envId, 'one', 'two')
  assert.deepEqual(await s.svc.log('p', s.wt.id, {}), { deployId, lines: [{ seq: 1, text: 'one' }, { seq: 2, text: 'two' }], done: false })
  assert.deepEqual((await s.svc.log('p', s.wt.id, { after: 1 })).lines, [{ seq: 2, text: 'two' }])
  const none = await setup(t)
  assert.deepEqual(await none.svc.log('p', none.wt.id, {}), { deployId: null, lines: [], done: true })
})

test('delete: the cloud environment and the record; a NOT_FOUND counts as done; nothing to delete is fine', async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  await s.svc.delete('p', s.wt.id)
  assert.equal(s.cloud.envs.size, 0)
  assert.deepEqual(await s.svc.status('p', s.wt.id), { state: 'none' })
  await s.svc.deploy('p', s.wt.id)
  s.cloud.envs.clear()
  await s.svc.delete('p', s.wt.id)
  assert.deepEqual(await s.svc.status('p', s.wt.id), { state: 'none' })
  await s.svc.delete('p', s.wt.id)
})

test('the record follows the branch: a worktree on the same branch elsewhere sees it', async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  s.worktrees.find((w) => w.id === 'fx').path = join(s.root, 'moved') // moved: same repo and branch
  assert.equal((await s.svc.status('p', s.wt.id)).state, 'building')
  assert.equal(s.svc.hasRecord('p', { repoId: 'r', branch: 'feature/x' }), true)
})

test('upload errors map: TOO_LARGE from the cloud is BAD_REQUEST too-large; the temp file is removed', async (t) => {
  const s = await setup(t, { cloud: { maxSnapshotBytes: 10 } })
  assert.equal((await s.codeOf(s.svc.deploy('p', s.wt.id))).reason, 'too-large')
  assert.deepEqual(readdirSync(s.dataDir).filter((f) => f.startsWith('upload-')), [])
})

test('deploy: an answer slower than the deploy timeout still records the deploy the cloud started', async (t) => {
  const s = await setup(t, { cloud: { delays: { deploy: 400 } } })
  const svc = new PreviewService(s.host, { timeouts: { deployTimeoutMs: 100 } })
  const res = await svc.deploy('p', s.wt.id)
  const [env] = [...s.cloud.envs.values()]
  assert.equal(env.deploys.length, 1)
  assert.equal(res.deployId, env.deploys[0].id)
  assert.equal(res.url, env.url)
  assert.equal(svc.recordOf('p', s.wt).lastDeployId, env.deploys[0].id)
})

test("deploy: the timed-out deploy is recovered even when the cloud's clock is behind the server's", async (t) => {
  const s = await setup(t, { cloud: { delays: { deploy: 400 } } })
  const svc = new PreviewService(s.host, { timeouts: { deployTimeoutMs: 150 } })
  const pending = svc.deploy('p', s.wt.id)
  // the cloud stamps its deploy a minute before the server sent the request
  let d
  while (!(d = [...s.cloud.envs.values()][0]?.deploys[0])) await new Promise((r) => setTimeout(r, 5))
  d.startedAt -= 60_000
  const res = await pending
  assert.equal(res.deployId, d.id)
  assert.equal(svc.recordOf('p', s.wt).lastDeployId, d.id)
})

test('deploy: a timeout with no new deploy in the cloud is UPSTREAM; a create timeout says the cloud deletes it after 7 days', async (t) => {
  const s = await setup(t)
  const first = await s.svc.deploy('p', s.wt.id)
  const envId = [...s.cloud.envs.keys()][0]
  s.cloud.finish(envId, 'live')
  // a server that never answers the deploy and never starts one
  const svc = new PreviewService(s.host, { timeouts: { deployTimeoutMs: 100 } })
  s.cloud.hang('deploy')
  const r = await s.codeOf(svc.deploy('p', s.wt.id))
  assert.equal(r.code, 'UPSTREAM')
  assert.equal(svc.recordOf('p', s.wt).lastDeployId, first.deployId)
  s.cloud.hang(null)

  const c = await setup(t, { cloud: { delays: { create: 400 } } })
  const svc2 = new PreviewService(c.host, { timeouts: { createTimeoutMs: 100 } })
  const r2 = await c.codeOf(svc2.deploy('p', c.wt.id))
  assert.equal(r2.code, 'UPSTREAM')
  assert.match(r2.message, /7 days/)
  assert.equal(svc2.hasRecord('p', c.wt), false)
})

test('delete while a deploy runs is CONFLICT busy; deploy + delete together never leave a silently recreated environment', async (t) => {
  // the cloud does the work at once and holds each answer back: a route's work seen = its caller holds the branch
  const s = await setup(t, { cloud: { delays: { upload: 300, delete: 300 } } })
  const until = async (ok) => {
    while (!ok()) await new Promise((r) => setTimeout(r, 5))
  }
  await s.svc.deploy('p', s.wt.id)
  const env = [...s.cloud.envs.values()][0]
  s.cloud.finish(env.id, 'live')
  const d = s.svc.deploy('p', s.wt.id)
  await until(() => env.snapshots.size === 2) // the deploy's upload reached the cloud: the deploy holds the lock
  assert.deepEqual(await s.codeOf(s.svc.delete('p', s.wt.id)), { code: 'CONFLICT', reason: 'busy', message: "a deploy is running; delete it when it's done" })
  const deployed = await d
  assert.equal(deployed.deployId, env.deploys.at(-1).id)
  assert.equal(s.cloud.envs.size, 1)
  assert.equal(s.svc.hasRecord('p', s.wt), true)
  s.cloud.finish(env.id, 'live')
  // the other order: the delete holds the branch, so the deploy is refused
  const del = s.codeOf(s.svc.delete('p', s.wt.id))
  await until(() => s.cloud.envs.size === 0) // the delete reached the cloud: it holds the lock
  assert.deepEqual(await s.codeOf(s.svc.deploy('p', s.wt.id)), { code: 'CONFLICT', reason: 'busy', message: 'the preview environment is being deleted' })
  assert.equal(await del, null)
  assert.equal(s.cloud.envs.size, 0)
  assert.equal(s.svc.hasRecord('p', s.wt), false)
})

test('a delete during a slow deploy is refused; the deploy goes on', async (t) => {
  const s = await setup(t, { cloud: { delays: { upload: 200 } } })
  const d = s.svc.deploy('p', s.wt.id)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal((await s.codeOf(s.svc.delete('p', s.wt.id))).reason, 'busy')
  assert.equal((await s.codeOf(s.svc.deleteFor('p', s.wt))).reason, 'busy')
  await d
  assert.equal(s.cloud.envs.size, 1)
})

test('records: update and forget with an environment id act only on that environment', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-rec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const r = new RecordStore(join(dir, 'records.json'))
  const key = { projectId: 'p', repoId: 'r', branch: 'b' }
  r.set(key, { environmentId: 'e2', url: 'https://u2', size: 'shared-1x' })
  r.update(key, { lastDeployId: 'd1' }, 'e1')
  r.forget(key, 'e1')
  assert.deepEqual(r.get(key), { environmentId: 'e2', url: 'https://u2', size: 'shared-1x' })
  r.update(key, { lastDeployId: 'd2' }, 'e2')
  assert.equal(r.get(key).lastDeployId, 'd2')
  r.forget(key, 'e2')
  assert.equal(r.get(key), null)
})

test("status: a late NOT_FOUND for an old environment doesn't forget a newer record", async (t) => {
  const s = await setup(t, { cloud: { delays: { status: 200 } } })
  await s.svc.deploy('p', s.wt.id)
  const old = s.svc.recordOf('p', s.wt)
  s.cloud.envs.clear()
  const pending = s.svc.status('p', s.wt.id)
  await new Promise((r) => setTimeout(r, 50))
  s.svc.records.set({ projectId: 'p', repoId: 'r', branch: 'feature/x' }, { ...old, environmentId: 'e-newer' })
  await pending
  assert.equal(s.svc.recordOf('p', s.wt).environmentId, 'e-newer')
})

test("deploy: a NOT_FOUND that isn't the environment (a lost snapshot) doesn't make a new environment", async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  const envId = [...s.cloud.envs.keys()][0]
  s.cloud.finish(envId, 'live')
  s.cloud.loseSnapshots(true)
  const r = await s.codeOf(s.svc.deploy('p', s.wt.id))
  assert.equal(r.code, 'NOT_FOUND')
  assert.match(r.message, /^no snapshot /)
  assert.deepEqual([...s.cloud.envs.keys()], [envId])
  assert.equal(s.svc.recordOf('p', s.wt).environmentId, envId)
})

test('logTail: the real end of a long log, paged', async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  const envId = [...s.cloud.envs.keys()][0]
  s.cloud.log(envId, ...Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`))
  const building = await s.svc.logTail('p', s.wt.id, 40)
  assert.equal(building.length, 40)
  assert.deepEqual([building[0], building.at(-1)], ['line 2461', 'line 2500'])
  s.cloud.finish(envId, 'live', { lines: ['done'] })
  const live = await s.svc.logTail('p', s.wt.id)
  assert.deepEqual(live.slice(-2), ['line 2500', 'done'])
  assert.equal(live.length, 40)
})

test('logTail: past ten pages (12,500 lines)', async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  const envId = [...s.cloud.envs.keys()][0]
  s.cloud.finish(envId, 'live', { lines: Array.from({ length: 12_500 }, (_, i) => `line ${i + 1}`) })
  const tail = await s.svc.logTail('p', s.wt.id, 3)
  assert.deepEqual(tail, ['line 12498', 'line 12499', 'line 12500'])
})

test('delete re-reads the worktree before acting (refresh)', async (t) => {
  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  s.state.checked.length = 0
  await s.svc.delete('p', s.wt.id)
  assert.deepEqual(s.state.checked, [[s.wt.id, { refresh: true }]])
})

test("deploy: refused CONFLICT busy while core removes or moves the worktree; nothing reaches the cloud", async (t) => {
  const s = await setup(t)
  s.host.busyWorktrees = () => [{ projectId: 'p', worktree: s.host.worktree('p', 'fx'), reason: 'the worktree is being removed' }]
  assert.deepEqual(await s.codeOf(s.svc.deploy('p', s.wt.id)), { code: 'CONFLICT', reason: 'busy', message: "the worktree is being changed; try again when it's done" })
  assert.equal(s.cloud.envs.size, 0)
  s.host.busyWorktrees = () => [{ projectId: 'p', worktree: s.host.worktree('p', 'main'), reason: 'the worktree is being removed' }]
  await s.svc.deploy('p', s.wt.id)
  assert.equal(s.cloud.envs.size, 1, 'another worktree being busy is no matter')
})

test('list: this project\'s records, no cloud call', async (t) => {
  const s = await setup(t)
  assert.deepEqual(s.svc.list('p'), [])
  await s.svc.deploy('p', s.wt.id)
  const calls = s.cloud.calls.length
  const [r] = s.svc.list('p')
  assert.equal(r.repoId, 'r')
  assert.equal(r.branch, 'feature/x')
  assert.equal(r.url, 'https://x-abcdef.preview.test')
  assert.equal(r.size, 'shared-1x')
  assert.ok(r.lastDeployAt > 0)
  assert.equal(r.environmentId, undefined, 'ids stay on the server')
  assert.deepEqual(s.svc.list('other'), [])
  assert.equal(s.cloud.calls.length, calls)
})

test('deploy with overrides uses them', async (t) => {
  const s = await setup(t)
  s.state.repoSettings = {}
  await s.svc.deploy('p', s.wt.id, { service: 'web', port: 8080 })
  const env = [...s.cloud.envs.values()][0]
  assert.deepEqual([env.deploys[0].request.service, env.deploys[0].request.port], ['web', 8080])
})

test('a create or status URL that is not https (http only on loopback) is an UPSTREAM error and is not stored', async (t) => {
  for (const bad of ['javascript:alert(1)', 'http://evil.example', 'file:///etc/passwd', 'not a url']) {
    const s = await setup(t, { cloud: { urlFor: () => bad } })
    const err = await s.codeOf(s.svc.deploy('p', s.wt.id))
    assert.equal(err?.code, 'UPSTREAM', bad)
    assert.match(err.message, /unusable URL/)
    assert.deepEqual(s.svc.list('p'), [], `${bad}: no record`)
  }
  const loop = await setup(t, { cloud: { urlFor: (sub) => `http://127.0.0.1:9/${sub}` } })
  assert.match((await loop.svc.deploy('p', loop.wt.id)).url, /^http:\/\/127\.0\.0\.1:9\//, 'http on loopback (the fake cloud) is allowed')

  const s = await setup(t)
  await s.svc.deploy('p', s.wt.id)
  const env = [...s.cloud.envs.values()][0]
  env.url = 'javascript:alert(1)'
  const err = await s.codeOf(s.svc.status('p', s.wt.id))
  assert.equal(err?.code, 'UPSTREAM')
  assert.match(err.message, /unusable URL/)
  assert.equal(s.svc.list('p')[0].url, 'https://x-abcdef.preview.test', 'the record keeps its URL')
})
