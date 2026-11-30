import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveHelperCommand, helperCandidates } from '../plugins/sim/server/helperPath.ts'
import { posixOnly } from './testPlatform.mjs'

const skip = posixOnly('the fixtures are POSIX paths')

const hostWith = (value) => ({ testCommand: (_name, fallback) => (value === undefined ? fallback : value) })

test('resolution order: TREK_SIM_PATH, then the first existing candidate, then a bare name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'simpath-'))
  const first = join(dir, 'packaged')
  const second = join(dir, 'dev')
  const missing = join(dir, 'nope')
  writeFileSync(second, '')
  assert.equal(resolveHelperCommand(hostWith('/abs/trek-sim'), [first, second]), '/abs/trek-sim')
  assert.equal(resolveHelperCommand(hostWith(undefined), [missing, second]), second)
  writeFileSync(first, '')
  assert.equal(resolveHelperCommand(hostWith(undefined), [first, second]), first)
  assert.equal(resolveHelperCommand(hostWith(undefined), [missing]), 'trek-sim')
})

test('a TREK_SIM_PATH that is not absolute fails closed, not to a candidate', () => {
  assert.equal(resolveHelperCommand(hostWith(null), [import.meta.filename]), '')
})

test('Trek.app: Resources/bin first, nothing inside app.asar', { skip }, () => {
  const dir = '/A/Trek.app/Contents/Resources/app.asar/out/server'
  const list = helperCandidates({ dir })
  assert.deepEqual(list, ['/A/Trek.app/Contents/Resources/bin/trek-sim'])
})

test('app.asar.unpacked is not app.asar', { skip }, () => {
  const list = helperCandidates({ dir: '/A/Trek.app/Contents/Resources/app.asar.unpacked/out/server' })
  assert.ok(list.includes('/A/Trek.app/Contents/Resources/app.asar.unpacked/out/server/bin/trek-sim'))
})

test('server tarball: <root>/bin/trek-sim first', { skip }, () => {
  assert.equal(helperCandidates({ dir: '/opt/trek-server-x' })[0], '/opt/trek-server-x/bin/trek-sim')
})

test('dev lists: .build/release before the universal build, in the bundle and in source runs', { skip }, () => {
  const order = (list) => {
    const r = list.findIndex((c) => c.endsWith('.build/release/trek-sim'))
    const u = list.findIndex((c) => c.endsWith('.build/apple/Products/Release/trek-sim'))
    assert.ok(r >= 0 && u > r)
  }
  order(helperCandidates({ dir: '/repo/out/server' }))
  order(helperCandidates({ dir: '', esmRoot: '/repo' }))
  assert.equal(helperCandidates({ dir: '', esmRoot: '/repo' })[0], '/repo/bin/trek-sim')
})

test('TREK_SIM_PATH still wins over a candidate that exists', { skip }, () => {
  assert.equal(resolveHelperCommand(hostWith('/abs/x'), [import.meta.filename]), '/abs/x')
})

test('a dir outside any asar gets no Resources/bin entry', { skip }, () => {
  assert.ok(helperCandidates({ dir: '/opt/trek/out/server' }).every((c) => !c.includes('Resources')))
})

test('a source run from inside app.asar is filtered too', { skip }, () => {
  assert.deepEqual(helperCandidates({ dir: '', esmRoot: '/A/Trek.app/Contents/Resources/app.asar' }), [])
})
