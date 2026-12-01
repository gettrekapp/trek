// scripts/simOwned.test.mjs — the sim plugin's own-device registry (iOS Simulator S3): devices.json records keyed by
// project, repository and branch, the boot limit, and a bad file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOwned, ownName, DEFAULT_BOOT_LIMIT } from '../plugins/sim/server/owned.ts'

const tmp = () => join(mkdtempSync(join(tmpdir(), 'trek-sim-owned-')), 'devices.json')
const rec = (over = {}) => ({ udid: 'C1', projectId: 'p', repoId: 'r', branch: 'b', name: 'Trek – a – b', ...over })

test('empty without a file; add, find by key and by udid, remove; saved 0600 and read back', () => {
  const file = tmp()
  let now = 1000
  const o = createOwned({ file, now: () => now, log: () => {} })
  assert.deepEqual(o.all(), [])
  assert.equal(o.bootLimit(), DEFAULT_BOOT_LIMIT)
  o.add(rec())
  assert.equal(o.find('p', 'r', 'b').udid, 'C1')
  assert.equal(o.find('p', 'r', 'other'), undefined)
  assert.equal(o.byUdid('C1').branch, 'b')
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const again = createOwned({ file, now: () => now, log: () => {} })
  assert.deepEqual(again.find('p', 'r', 'b'), { ...rec(), createdAt: 1000, lastUsed: 1000 })
  again.remove('C1')
  assert.deepEqual(createOwned({ file, log: () => {} }).all(), [])
})

test('touch moves lastUsed; saved only once the saved one is a minute old', () => {
  const file = tmp()
  let now = 1000
  const o = createOwned({ file, now: () => now, log: () => {} })
  o.add(rec())
  now = 30_000
  o.touch('C1')
  assert.equal(o.byUdid('C1').lastUsed, 30_000)
  assert.equal(createOwned({ file, log: () => {} }).byUdid('C1').lastUsed, 1000, 'under a minute: memory only')
  now = 62_000
  o.touch('C1')
  assert.equal(createOwned({ file, log: () => {} }).byUdid('C1').lastUsed, 62_000)
  o.touch('nope')
})

test('a save that fails is logged; memory stays authoritative', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-sim-owned-'))
  writeFileSync(join(dir, 'f'), '')
  const logs = []
  // The parent is a file: every save fails.
  const o = createOwned({ file: join(dir, 'f', 'devices.json'), log: (m) => logs.push(m) })
  assert.equal(o.add(rec()).udid, 'C1')
  assert.equal(o.find('p', 'r', 'b').udid, 'C1')
  o.remove('C1')
  assert.deepEqual(o.all(), [])
  assert.equal(logs.filter((m) => /could not save devices\.json/.test(m)).length, 2)
})

test('boot limit: whole numbers 1–10, saved', () => {
  const file = tmp()
  const o = createOwned({ file, log: () => {} })
  o.setBootLimit(5)
  assert.equal(createOwned({ file, log: () => {} }).bootLimit(), 5)
  for (const bad of [0, 11, 2.5, '3', null, Number.NaN]) assert.throws(() => o.setBootLimit(bad), /whole number from 1 to 10/)
})

test('a bad file is set aside as devices.json.bad and the registry starts empty', () => {
  const file = tmp()
  writeFileSync(file, '{not json')
  const logs = []
  const o = createOwned({ file, log: (m) => logs.push(m) })
  assert.deepEqual(o.all(), [])
  assert.ok(existsSync(`${file}.bad`))
  assert.match(logs.join('\n'), /devices\.json/)
  const original = JSON.stringify({ version: 1, bootLimit: 99, own: [{ ...rec(), createdAt: 1, lastUsed: 1 }, { udid: 'X' }] })
  writeFileSync(file, original)
  const logs2 = []
  const o2 = createOwned({ file, log: (m) => logs2.push(m) })
  assert.deepEqual(o2.all().map((r) => r.udid), ['C1'])
  assert.equal(o2.bootLimit(), DEFAULT_BOOT_LIMIT)
  // A dropped record: the original is kept as devices.json.bad before anything overwrites it.
  assert.equal(readFileSync(`${file}.bad`, 'utf8'), original)
  assert.match(logs2.join('\n'), /devices\.json\.bad/)
  o2.touch('C1')
  writeFileSync(file, JSON.stringify({ version: 1, own: 'nope' }))
  createOwned({ file, log: () => {} })
  assert.equal(readFileSync(`${file}.bad`, 'utf8'), JSON.stringify({ version: 1, own: 'nope' }))
})

test('ownName: Trek – repo – branch, at most 100 characters', () => {
  assert.equal(ownName('a', 'feature-x'), 'Trek – a – feature-x')
  assert.equal(ownName('a', 'b'.repeat(200)).length, 100)
  // By code points: an emoji is never cut in half.
  const cut = ownName('a', '😀'.repeat(200))
  assert.equal(Array.from(cut).length, 100)
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut))
})

test('worktreeId and goneSince are kept; markGone and clearGone save', () => {
  const file = tmp()
  let now = 1000
  const o = createOwned({ file, now: () => now, log: () => {} })
  o.add(rec({ worktreeId: 'w1' }))
  assert.equal(createOwned({ file, log: () => {} }).byUdid('C1').worktreeId, 'w1')
  now = 2000
  o.markGone('C1')
  assert.equal(createOwned({ file, log: () => {} }).byUdid('C1').goneSince, 2000)
  now = 3000
  o.markGone('C1')
  assert.equal(o.byUdid('C1').goneSince, 2000, 'the first time stays')
  o.clearGone('C1')
  assert.equal(createOwned({ file, log: () => {} }).byUdid('C1').goneSince, undefined)
  // An old record without them still loads
  writeFileSync(file, JSON.stringify({ version: 1, own: [{ ...rec(), createdAt: 1, lastUsed: 1 }, { ...rec({ udid: 'C2' }), createdAt: 1, lastUsed: 1, worktreeId: 5 }] }))
  assert.deepEqual(createOwned({ file, log: () => {} }).all().map((r) => r.udid), ['C1'])
})
