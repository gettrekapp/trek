// scripts/campsiteRenderDiff.test.mjs — scripts/campsite-render-diff.mjs: its arguments, what it
// counts as changed and its exit codes, run on two small folders of PNGs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writePng } from './campsite-sprites/png.mjs'

const SCRIPT = join(import.meta.dirname, 'campsite-render-diff.mjs')

/** A 2×1 RGBA image: the first pixel `c`, the second black */
const img = (c) => new Uint8Array([c, c, c, 255, 0, 0, 0, 255])

/** before/ and after/ in a temp dir; shots: { name: [beforeShade | null, afterShade | null] } */
function render(shots) {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-render-diff-'))
  for (const side of ['before', 'after']) mkdirSync(join(dir, side))
  for (const [name, [b, a]] of Object.entries(shots)) {
    if (b !== null) writePng(join(dir, 'before', `${name}.png`), 2, 1, img(b))
    if (a !== null) writePng(join(dir, 'after', `${name}.png`), 2, 1, img(a))
  }
  return dir
}

const run = (dir, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test('render diff: no change prints "0 changed" and exits 0; a changed shot exits 1', () => {
  const same = render({ 'a-one': [10, 10], 'b-two': [20, 20] })
  const changed = render({ 'a-one': [10, 10], 'b-two': [20, 99] })
  try {
    const ok = run(same, 'before', 'after')
    assert.equal(ok.code, 0, ok.err)
    assert.match(ok.out, /^2 shots, 0 changed$/m)
    const bad = run(changed, 'before', 'after')
    assert.equal(bad.code, 1)
    assert.match(bad.out, /^b-two\.png: 1 px changed in x 0–0, y 0–0$/m)
    assert.match(bad.out, /^2 shots, 1 changed$/m)
  } finally {
    for (const d of [same, changed]) rmSync(d, { recursive: true, force: true })
  }
})

test('render diff: a shot missing on one side counts as changed', () => {
  const dir = render({ 'a-one': [10, 10], 'b-two': [20, null] })
  try {
    const r = run(dir, 'before', 'after')
    assert.equal(r.code, 1)
    assert.match(r.out, /^b-two\.png: missing after$/m)
    assert.match(r.out, /^2 shots, 1 changed$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('render diff: --out and --only take a value as the next argument or after =, in any position', () => {
  const dir = render({ 'a-one': [10, 11], 'b-two': [20, 21] })
  try {
    for (const args of [
      ['before', 'after', '--only=a-', '--out=o1'],
      ['--only', 'a-', 'before', '--out', 'o1', 'after']
    ]) {
      rmSync(join(dir, 'o1'), { recursive: true, force: true })
      const r = run(dir, ...args)
      assert.equal(r.code, 1, args.join(' '))
      assert.match(r.out, /^1 shots, 1 changed$/m, args.join(' '))
      assert.deepEqual(readdirSync(join(dir, 'o1')).sort(), ['a-one-diff.png', 'a-one-pair.png'], args.join(' '))
    }
    const all = run(dir, 'before', 'after')
    assert.match(all.out, /^2 shots, 2 changed$/m)
    assert.ok(!existsSync(join(dir, 'before', 'a-one-diff.png')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('render diff refuses bad arguments with exit 2: --out with no value, an unknown flag, the same folder twice, a missing folder', () => {
  const dir = render({ 'a-one': [10, 10] })
  try {
    for (const [args, why] of [
      [['before', 'after', '--out'], /--out needs a value/],
      [['before', '--out', '--only=a', 'after'], /--out needs a value/],
      [['before', 'after', '--out='], /--out needs a value/],
      [['before', 'after', '--only'], /--only needs a value/],
      [['before', 'after', '--fast'], /unknown option --fast/],
      [['before', 'after', '--outdir=x'], /unknown option --outdir=x/],
      [['before', 'before'], /same folder/],
      [['before', './before/'], /same folder/],
      [['before'], /need a before and an after folder/],
      [['before', 'after', 'extra'], /too many folders/],
      [['before', 'nowhere'], /no such folder: nowhere/]
    ]) {
      const r = run(dir, ...args)
      assert.equal(r.code, 2, args.join(' '))
      assert.match(r.err, why, args.join(' '))
      assert.match(r.err, /usage: node scripts\/campsite-render-diff\.mjs/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
