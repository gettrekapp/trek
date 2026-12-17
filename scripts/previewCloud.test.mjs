// scripts/previewCloud.test.mjs — the preview plugin's trek-cloud client (hosted previews P2) against
// the in-memory fake cloud: every /v1 call, the error codes, timeouts, and the key never in an error.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fstatSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudClient, CloudError } from '../plugins/preview/server/cloud.ts'
import { startFakeCloud } from './previewFakeCloud.mjs'
import { posixOnly } from './testPlatform.mjs'

async function fake(t, opts) {
  const cloud = await startFakeCloud(opts)
  t.after(() => cloud.close())
  return cloud
}

test('create, upload, deploy, status, log, list, delete', async (t) => {
  const cloud = await fake(t)
  const c = new CloudClient({ url: cloud.url, key: cloud.key })
  const env = await c.create({ label: 'feature-x', size: 'shared-1x' })
  assert.match(env.id, /^e/)
  assert.equal(env.url, 'https://feature-x-abcdef.preview.test')
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-cloud-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 's.tar.gz'), Buffer.from('not really a tarball'))
  const snap = await c.uploadSnapshot(env.id, join(dir, 's.tar.gz'))
  assert.equal(snap.bytes, 20)
  const { deployId } = await c.deploy(env.id, { snapshotId: snap.snapshotId, composeFiles: ['docker-compose.yml'], service: 'web', port: 80, env: { A: '1' } })
  assert.equal((await c.status(env.id)).state, 'building')
  cloud.finish(env.id, 'live', { lines: ['built', 'live'] })
  const s = await c.status(env.id)
  assert.equal(s.state, 'live')
  assert.equal(s.latestDeploy.id, deployId)
  assert.deepEqual(await c.log(env.id, deployId, 0), { lines: [{ seq: 1, text: 'built' }, { seq: 2, text: 'live' }], done: true })
  assert.deepEqual(await c.log(env.id, deployId, 1), { lines: [{ seq: 2, text: 'live' }], done: true })
  assert.equal((await c.list()).length, 1)
  await c.delete(env.id)
  assert.deepEqual(await c.list(), [])
})

test('errors: the cloud code and status; NOT_FOUND, BUSY, TOO_LARGE, UNAUTHORIZED; the key never in a message', async (t) => {
  const cloud = await fake(t, { maxSnapshotBytes: 10 })
  const c = new CloudClient({ url: cloud.url, key: cloud.key })
  const code = async (p) => p.then(() => null, (e) => (assert.ok(e instanceof CloudError), assert.ok(!e.message.includes(cloud.key)), [e.code, e.status]))
  assert.deepEqual(await code(c.status('nope')), ['NOT_FOUND', 404])
  const env = await c.create({ label: 'x', size: 'shared-1x' })
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-cloud-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'big'), Buffer.alloc(11))
  assert.deepEqual(await code(c.uploadSnapshot(env.id, join(dir, 'big'))), ['TOO_LARGE', 413])
  const wrong = new CloudClient({ url: cloud.url, key: 'wrong-key-456' })
  assert.deepEqual(await code(wrong.list()), ['UNAUTHORIZED', 401])
  writeFileSync(join(dir, 'ok'), Buffer.alloc(5))
  const snap = await c.uploadSnapshot(env.id, join(dir, 'ok'))
  const req = { snapshotId: snap.snapshotId, composeFiles: ['c.yml'], service: 'web', port: 80, env: {} }
  await c.deploy(env.id, req)
  assert.deepEqual(await code(c.deploy(env.id, req)), ['BUSY', 409])
})

test('unreachable and slow: OFFLINE, with the URL host and no key', async (t) => {
  const closed = createServer()
  await new Promise((r) => closed.listen(0, '127.0.0.1', r))
  const port = closed.address().port
  await new Promise((r) => closed.close(r))
  const c = new CloudClient({ url: `http://127.0.0.1:${port}`, key: 'secret-key-789' })
  await assert.rejects(c.list(), (e) => e instanceof CloudError && e.code === 'OFFLINE' && !e.message.includes('secret-key-789'))

  const slow = createServer(() => {})
  await new Promise((r) => slow.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => (slow.closeAllConnections(), slow.close(r))))
  const s = new CloudClient({ url: `http://127.0.0.1:${slow.address().port}`, key: 'secret-key-789', timeoutMs: 200 })
  await assert.rejects(s.list(), (e) => e.code === 'OFFLINE' && /timed out/.test(e.message))
})

test('the URL: a trailing slash is fine; only https, or http on loopback', () => {
  assert.equal(new CloudClient({ url: 'https://api.example.com/', key: 'k' }).base, 'https://api.example.com')
  assert.throws(() => new CloudClient({ url: 'http://api.example.com', key: 'k' }), /https/)
  assert.throws(() => new CloudClient({ url: 'ftp://x', key: 'k' }), /https/)
  assert.equal(new CloudClient({ url: 'http://localhost:9/', key: 'k' }).base, 'http://localhost:9')
})

test('timeouts: create and deploy have their own (3 min by default), injectable; a slow answer is OFFLINE', async (t) => {
  const cloud = await fake(t, { delays: { create: 300, deploy: 300 } })
  const c = new CloudClient({ url: cloud.url, key: cloud.key, createTimeoutMs: 100, deployTimeoutMs: 100, timeoutMs: 5000 })
  await assert.rejects(c.create({ label: 'x', size: 'shared-1x' }), (e) => e instanceof CloudError && e.code === 'OFFLINE' && /timed out/.test(e.message))
  const slowOk = new CloudClient({ url: cloud.url, key: cloud.key, createTimeoutMs: 2000, deployTimeoutMs: 2000, timeoutMs: 100 })
  const env = await slowOk.create({ label: 'y', size: 'shared-1x' })
  assert.match(env.id, /^e/)
  assert.equal(cloud.envs.size, 2, 'the timed-out create still made its environment in the cloud')
})

test('deploy with an unknown snapshotId is NOT_FOUND "no snapshot <id>", as the real cloud answers', async (t) => {
  const cloud = await fake(t)
  const c = new CloudClient({ url: cloud.url, key: cloud.key })
  const env = await c.create({ label: 'x', size: 'shared-1x' })
  await assert.rejects(
    c.deploy(env.id, { snapshotId: 'snope', composeFiles: ['c.yml'], service: 'web', port: 80, env: {} }),
    (e) => e instanceof CloudError && e.code === 'NOT_FOUND' && e.status === 404 && e.message === 'no snapshot snope'
  )
})

test('a 2xx answer Trek cannot read is INTERNAL; 204 is fine; a snapshot file that cannot be read is its own error', async (t) => {
  let answer = { status: 200, body: 'not json {' }
  const raw = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(answer.body)
    })
  })
  await new Promise((r) => raw.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => (raw.closeAllConnections(), raw.close(r))))
  const c = new CloudClient({ url: `http://127.0.0.1:${raw.address().port}`, key: 'k' })
  const unreadable = (e) => e instanceof CloudError && e.code === 'INTERNAL' && /couldn't read/.test(e.message)
  await assert.rejects(c.list(), unreadable)
  answer = { status: 201, body: '{"id":"e1","url":"https://u' } // cut off
  await assert.rejects(c.create({ label: 'x', size: 'shared-1x' }), unreadable)
  answer = { status: 200, body: '' }
  await assert.rejects(c.status('e1'), unreadable)
  answer = { status: 204, body: '' }
  await c.delete('e1')

  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-cloud-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const notCloud = (e) => !(e instanceof CloudError) && /snapshot file/.test(e.message)
  await assert.rejects(async () => c.uploadSnapshot('e1', join(dir, 'missing.tar.gz')), notCloud)
  await assert.rejects(c.uploadSnapshot('e1', dir), notCloud) // a folder: stat works, reading fails
})

test('log pages hold 1000 lines; done only on a short page of a finished deploy', async (t) => {
  const cloud = await fake(t)
  const c = new CloudClient({ url: cloud.url, key: cloud.key })
  const env = await c.create({ label: 'x', size: 'shared-1x' })
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-cloud-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 's'), Buffer.alloc(5))
  const snap = await c.uploadSnapshot(env.id, join(dir, 's'))
  const { deployId } = await c.deploy(env.id, { snapshotId: snap.snapshotId, composeFiles: ['c.yml'], service: 'web', port: 80, env: {} })
  cloud.finish(env.id, 'live', { lines: Array.from({ length: 1500 }, (_, i) => `l${i + 1}`) })
  const p1 = await c.log(env.id, deployId, 0)
  assert.deepEqual([p1.lines.length, p1.done, p1.lines.at(-1).seq], [1000, false, 1000])
  const p2 = await c.log(env.id, deployId, 1000)
  assert.deepEqual([p2.lines.length, p2.done], [500, true])
})

test('create: size must be one of the three; label is required and named like the real cloud', async (t) => {
  const cloud = await fake(t)
  const c = new CloudClient({ url: cloud.url, key: cloud.key })
  const code = (p) => p.then(() => null, (e) => [e.code, e.status])
  assert.deepEqual(await code(c.create({ label: 'x', size: 'huge' })), ['BAD_REQUEST', 400])
  assert.deepEqual(await code(c.create({ label: '   ', size: 'shared-1x' })), ['BAD_REQUEST', 400])
  for (const size of ['shared-1x', 'shared-2x', 'performance-2x']) assert.ok(await c.create({ label: 'x', size }))
  assert.equal((await c.create({ label: '--Feature/Über_Fix--', size: 'shared-1x' })).url, 'https://feature-ber-fix-abcdef.preview.test')
  assert.equal((await c.create({ label: '!!!', size: 'shared-1x' })).url, 'https://env-abcdef.preview.test')
  assert.equal((await c.create({ label: 'a'.repeat(29) + '-b', size: 'shared-1x' })).url, `https://${'a'.repeat(29)}-abcdef.preview.test`)
})

/** This process's open fds on `file` (POSIX: /dev/fd, each matched by device and inode) */
function openFdsOn(file) {
  const { dev, ino } = statSync(file)
  let n = 0
  for (const name of readdirSync('/dev/fd')) {
    try {
      const s = fstatSync(Number(name))
      if (s.dev === dev && s.ino === ino) n++
    } catch {
      // closed since the listing (the listing's own fd)
    }
  }
  return n
}

test('a failed upload closes the snapshot file: a TOO_LARGE answer and a timeout', { skip: posixOnly('counts open fds through /dev/fd') }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-cloud-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const big = join(dir, 'big.bin')
  writeFileSync(big, Buffer.alloc(32 * 1024 * 1024))
  const settle = async () => {
    for (let i = 0; i < 20 && openFdsOn(big) > 0; i++) await new Promise((r) => setTimeout(r, 25))
  }
  const small = await fake(t, { maxSnapshotBytes: 10 })
  const c = new CloudClient({ url: small.url, key: small.key })
  const env = await c.create({ label: 'x', size: 'shared-1x' })
  await assert.rejects(c.uploadSnapshot(env.id, big), (e) => e.code === 'TOO_LARGE')
  await settle()
  assert.equal(openFdsOn(big), 0, 'closed after TOO_LARGE')

  const cloud = await fake(t)
  const slow = new CloudClient({ url: cloud.url, key: cloud.key, uploadTimeoutMs: 100 })
  const env2 = await slow.create({ label: 'x', size: 'shared-1x' })
  cloud.hang('upload')
  await assert.rejects(slow.uploadSnapshot(env2.id, big), (e) => e.code === 'OFFLINE' && /timed out/.test(e.message))
  await settle()
  assert.equal(openFdsOn(big), 0, 'closed after a timeout')
})
