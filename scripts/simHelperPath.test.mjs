import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveHelperCommand, helperCandidates } from '../plugins/sim/server/helperPath.ts'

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

test('Trek.app: Resources/bin first, nothing inside app.asar', () => {
  const dir = '/A/Trek.app/Contents/Resources/app.asar/out/server'
  const list = helperCandidates({ dir })
  assert.equal(list[0], '/A/Trek.app/Contents/Resources/bin/trek-sim')
  assert.ok(list.every((c) => !c.includes('app.asar/')))
})

test('app.asar.unpacked is not app.asar', () => {
  const list = helperCandidates({ dir: '/A/Trek.app/Contents/Resources/app.asar.unpacked/out/server' })
  assert.ok(list.includes('/A/Trek.app/Contents/Resources/app.asar.unpacked/out/server/bin/trek-sim'))
})

test('server tarball: <root>/bin/trek-sim first', () => {
  assert.equal(helperCandidates({ dir: '/opt/trek-server-x' })[0], '/opt/trek-server-x/bin/trek-sim')
})

test('dev lists: .build/release before the universal build, in the bundle and in source runs', () => {
  const order = (list) => {
    const r = list.findIndex((c) => c.endsWith('.build/release/trek-sim'))
    const u = list.findIndex((c) => c.endsWith('.build/apple/Products/Release/trek-sim'))
    assert.ok(r >= 0 && u > r)
  }
  order(helperCandidates({ dir: '/repo/out/server' }))
  order(helperCandidates({ dir: '', esmRoot: '/repo' }))
  assert.equal(helperCandidates({ dir: '', esmRoot: '/repo' })[0], '/repo/bin/trek-sim')
})

test('TREK_SIM_PATH still wins over a candidate that exists', () => {
  assert.equal(resolveHelperCommand(hostWith('/abs/x'), [import.meta.filename]), '/abs/x')
})
