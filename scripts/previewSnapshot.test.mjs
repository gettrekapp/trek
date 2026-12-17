// scripts/previewSnapshot.test.mjs — the preview plugin's snapshot (hosted previews P2): git's files
// (tracked, untracked, not ignored) into a tar.gz with Node streams; symlinks stored as links; files
// deleted since git listed them skipped; long names through PAX headers; the size cap. Extracted with
// the system tar to check it (skipped on Windows).
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { posixOnly } from './testPlatform.mjs'
import { linkTarget, listSnapshotFiles, readable, writeSnapshot } from '../plugins/preview/server/snapshot.ts'

const skip = posixOnly('POSIX tar and symlinks')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    try {
      resolve(execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: opts.maxBytes ?? 64 * 1024 * 1024 }))
    } catch (e) {
      reject(e)
    }
  })

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-snap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 't@t')
  git(dir, 'config', 'user.name', 't')
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n*.log\n')
  writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n')
  mkdirSync(join(dir, 'web'))
  writeFileSync(join(dir, 'web', 'run.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(join(dir, 'web', 'run.sh'), 0o755)
  writeFileSync(join(dir, 'gone.txt'), 'tracked then deleted\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'init')
  unlinkSync(join(dir, 'gone.txt'))
  writeFileSync(join(dir, 'untracked.txt'), 'new and uncommitted\n')
  writeFileSync(join(dir, 'debug.log'), 'ignored\n')
  mkdirSync(join(dir, 'node_modules'))
  writeFileSync(join(dir, 'node_modules', 'big.js'), 'ignored\n')
  symlinkSync('docker-compose.yml', join(dir, 'link.yml'))
  const deep = join(dir, 'a'.repeat(60), 'b'.repeat(60))
  mkdirSync(deep, { recursive: true })
  writeFileSync(join(deep, 'c'.repeat(40) + '.txt'), 'long path\n')
  return dir
}

test('the file list: tracked and untracked, not ignored, sorted, no duplicates', { skip }, async (t) => {
  const dir = repo(t)
  const files = (await listSnapshotFiles(run, dir)).map((f) => f.path)
  assert.deepEqual(files, [...files].sort())
  for (const f of ['.gitignore', 'docker-compose.yml', 'web/run.sh', 'untracked.txt', 'link.yml']) assert.ok(files.includes(f), f)
  for (const f of ['debug.log', 'node_modules/big.js']) assert.ok(!files.includes(f), f)
  assert.ok(files.includes('gone.txt'), 'git still lists a deleted tracked file; the writer skips it')
})

test('the tar.gz: extracts with the system tar, contents, modes and the symlink as a link', { skip }, async (t) => {
  const dir = repo(t)
  const out = join(mkdtempSync(join(tmpdir(), 'trek-preview-out-')), 'snap.tar.gz')
  t.after(() => rmSync(join(out, '..'), { recursive: true, force: true }))
  const files = await listSnapshotFiles(run, dir)
  const res = await writeSnapshot(dir, files, out, { maxBytes: 10 * 1024 * 1024 })
  assert.equal(res.bytes, statSync(out).size)
  assert.equal(res.files, files.length - 1, 'gone.txt skipped')
  const x = mkdtempSync(join(tmpdir(), 'trek-preview-x-'))
  t.after(() => rmSync(x, { recursive: true, force: true }))
  execFileSync('tar', ['-xzf', out, '-C', x])
  assert.equal(readFileSync(join(x, 'docker-compose.yml'), 'utf8'), 'services:\n  web:\n    image: nginx\n')
  assert.equal(readFileSync(join(x, 'untracked.txt'), 'utf8'), 'new and uncommitted\n')
  assert.equal(statSync(join(x, 'web', 'run.sh')).mode & 0o111, 0o111)
  assert.ok(lstatSync(join(x, 'link.yml')).isSymbolicLink())
  assert.equal(readlinkSync(join(x, 'link.yml')), 'docker-compose.yml')
  assert.equal(readFileSync(join(x, 'a'.repeat(60), 'b'.repeat(60), 'c'.repeat(40) + '.txt'), 'utf8'), 'long path\n')
  assert.equal(existsSync(join(x, 'gone.txt')), false)
  assert.equal(existsSync(join(x, 'debug.log')), false)
})

test('over the cap: TOO_LARGE naming the size, the partial file removed', { skip }, async (t) => {
  const dir = repo(t)
  const { randomBytes } = await import('node:crypto')
  writeFileSync(join(dir, 'noise.bin'), randomBytes(300 * 1024))
  const outDir = mkdtempSync(join(tmpdir(), 'trek-preview-out-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const out = join(outDir, 'snap.tar.gz')
  const files = await listSnapshotFiles(run, dir)
  await assert.rejects(writeSnapshot(dir, files, out, { maxBytes: 100 * 1024 }), (e) => {
    assert.equal(e.code, 'BAD_REQUEST')
    assert.equal(e.reason ?? e.details?.reason, 'too-large')
    assert.match(e.message, /over 100 KB/)
    return true
  })
  assert.equal(existsSync(out), false)
})

const withTimeout = (p, ms, label) => {
  let timer
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: no answer in ${ms} ms`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

test('a cap crossed in the final flush: rejects too-large at once, the partial file removed', { skip }, async (t) => {
  const { randomBytes } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-flush-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = []
  for (let i = 0; i < 40; i++) {
    writeFileSync(join(dir, `f${i}.bin`), randomBytes(50 * 1024))
    files.push(`f${i}.bin`)
  }
  const full = await writeSnapshot(dir, files, join(dir, 'full.tgz'), { maxBytes: 1e9 })
  for (const delta of [1, 100, 1000]) {
    const out = join(dir, `o${delta}.tgz`)
    await assert.rejects(withTimeout(writeSnapshot(dir, files, out, { maxBytes: full.bytes - delta }), 5000, `cap - ${delta}`), (e) => {
      assert.equal(e.reason ?? e.details?.reason, 'too-large', e.message)
      return true
    })
    assert.equal(existsSync(out), false, `cap - ${delta}: partial file removed`)
  }
  const exact = await writeSnapshot(dir, files, join(dir, 'exact.tgz'), { maxBytes: full.bytes })
  assert.equal(exact.bytes, full.bytes)
})

test('backpressure: waiting for drain leaves no listeners behind (no MaxListenersExceededWarning)', { skip }, async (t) => {
  const { randomBytes } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-drain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'noise.bin'), randomBytes(4 * 1024 * 1024))
  const warnings = []
  const onWarning = (w) => warnings.push(w)
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  await writeSnapshot(dir, ['noise.bin'], join(dir, 'out.tgz'), { maxBytes: 1e9 })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(warnings.filter((w) => w.name === 'MaxListenersExceededWarning').map((w) => w.message), [])
})

const extract = (t, out) => {
  const x = mkdtempSync(join(tmpdir(), 'trek-preview-x-'))
  t.after(() => rmSync(x, { recursive: true, force: true }))
  execFileSync('tar', ['-xzf', out, '-C', x])
  return x
}

test("tracked files take git's mode: executable in the index, not on disk, is stored 0755", { skip }, async (t) => {
  const dir = repo(t)
  writeFileSync(join(dir, 'start.sh'), '#!/bin/sh\n')
  git(dir, 'add', 'start.sh')
  git(dir, 'update-index', '--chmod=+x', 'start.sh')
  git(dir, 'commit', '-q', '-m', 'exec')
  chmodSync(join(dir, 'start.sh'), 0o644) // as a Windows checkout gives it
  const entries = await listSnapshotFiles(run, dir)
  assert.equal(entries.find((e) => e.path === 'start.sh').gitMode, '100755')
  assert.equal(entries.find((e) => e.path === 'untracked.txt').gitMode, undefined)
  const out = join(dir, '..', `${dir.split('/').pop()}.tgz`)
  t.after(() => rmSync(out, { force: true }))
  await writeSnapshot(dir, entries, out, { maxBytes: 10 * 1024 * 1024 })
  const x = extract(t, out)
  assert.equal(statSync(join(x, 'start.sh')).mode & 0o777, 0o755)
  assert.equal(statSync(join(x, 'docker-compose.yml')).mode & 0o777, 0o644)
})

test('a symlink git tracks but the checkout wrote as a file (core.symlinks=false) is stored as a link', { skip }, async (t) => {
  const dir = repo(t)
  writeFileSync(join(dir, 'alias.yml'), 'docker-compose.yml')
  const blob = git(dir, 'hash-object', '-w', 'alias.yml').trim()
  git(dir, 'update-index', '--add', '--cacheinfo', `120000,${blob},alias.yml`)
  git(dir, 'commit', '-q', '-m', 'link')
  assert.ok(lstatSync(join(dir, 'alias.yml')).isFile())
  const entries = await listSnapshotFiles(run, dir)
  assert.equal(entries.find((e) => e.path === 'alias.yml').gitMode, '120000')
  const out = join(dir, '..', `${dir.split('/').pop()}.tgz`)
  t.after(() => rmSync(out, { force: true }))
  await writeSnapshot(dir, entries, out, { maxBytes: 10 * 1024 * 1024 })
  const x = extract(t, out)
  assert.ok(lstatSync(join(x, 'alias.yml')).isSymbolicLink())
  assert.equal(readlinkSync(join(x, 'alias.yml')), 'docker-compose.yml')
  assert.ok(lstatSync(join(x, 'link.yml')).isSymbolicLink(), 'a real symlink on disk stays a link')
})

test('writeSnapshot still takes plain paths', { skip }, async (t) => {
  const dir = repo(t)
  const out = join(dir, '..', `${dir.split('/').pop()}.tgz`)
  t.after(() => rmSync(out, { force: true }))
  const res = await writeSnapshot(dir, ['docker-compose.yml', 'web/run.sh'], out, { maxBytes: 10 * 1024 * 1024 })
  assert.equal(res.files, 2)
  const x = extract(t, out)
  assert.equal(statSync(join(x, 'web', 'run.sh')).mode & 0o777, 0o755)
})

const asRoot = typeof process.getuid === 'function' && process.getuid() === 0
test('an unreadable file: BAD_REQUEST naming it, pointing at .gitignore, the partial file removed', { skip: skip || (asRoot ? 'root reads a chmod 000 file' : false) }, async (t) => {
  const dir = repo(t)
  writeFileSync(join(dir, 'secret.key'), 'nope\n')
  chmodSync(join(dir, 'secret.key'), 0o000)
  const out = join(dir, '..', `${dir.split('/').pop()}.tgz`)
  t.after(() => rmSync(out, { force: true }))
  const entries = await listSnapshotFiles(run, dir)
  await assert.rejects(writeSnapshot(dir, entries, out, { maxBytes: 10 * 1024 * 1024 }), (e) => {
    assert.equal(e.code, 'BAD_REQUEST')
    assert.match(e.message, /secret\.key/)
    assert.match(e.message, /\.gitignore/)
    return true
  })
  assert.equal(existsSync(out), false)
})

test('a file of 8 GiB or more: BAD_REQUEST naming it (the tar size field holds less)', { skip: posixOnly('a sparse file') }, async (t) => {
  const { truncateSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-huge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'huge.img'), '')
  truncateSync(join(dir, 'huge.img'), 8 * 1024 ** 3) // sparse: no disk used
  const out = join(dir, 'out.tgz')
  await assert.rejects(withTimeout(writeSnapshot(dir, ['huge.img'], out, { maxBytes: 1e9 }), 5000, '8 GiB'), (e) => {
    assert.equal(e.code, 'BAD_REQUEST', e.message)
    assert.match(e.message, /huge\.img/)
    return true
  })
  assert.equal(existsSync(out), false)
})

test("linkTarget: a Windows symlink's target is stored with '/' separators; elsewhere as it is", () => {
  assert.equal(linkTarget('..\\shared\\config.yml', 'win32'), '../shared/config.yml')
  assert.equal(linkTarget('C:\\abs\\x', 'win32'), 'C:/abs/x')
  assert.equal(linkTarget('a\\b', 'linux'), 'a\\b') // a backslash is a name character on POSIX
  assert.equal(linkTarget('../x/y', 'darwin'), '../x/y')
})

test('readable: a file in use (EBUSY, as Windows answers a locked file) is BAD_REQUEST naming it, like permission denied', async () => {
  const fail = (code) => () => {
    throw Object.assign(new Error(code), { code })
  }
  for (const code of ['EBUSY', 'EACCES', 'EPERM']) {
    await assert.rejects(readable('db/data.sqlite', fail(code)), (e) => e.code === 'BAD_REQUEST' && e.message.includes('db/data.sqlite'), code)
  }
  assert.equal(await readable('gone.txt', fail('ENOENT')), undefined)
  await assert.rejects(readable('x', fail('EIO')), (e) => e.code === 'EIO')
})
