import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveHelperCommand } from '../plugins/sim/server/helperPath.ts'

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
