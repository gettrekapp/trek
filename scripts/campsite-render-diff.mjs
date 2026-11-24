// scripts/campsite-render-diff.mjs — compares two campsite render folders (npm run campsite:render --
// <dir> --freeze) shot by shot: how many pixels changed and where. With --out <dir> it writes, per
// changed shot, <name>-diff.png (the after shot dimmed, changed pixels magenta) and <name>-pair.png
// (before above after). Exit 1 when a shot is missing on either side or the sizes differ.
// Usage: node scripts/campsite-render-diff.mjs <before> <after> [--out <dir>] [--only=<prefix>]
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readPng, writePng } from './campsite-sprites/png.mjs'

const args = process.argv.slice(2)
const [before, after] = args.filter((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--out')
const outAt = args.indexOf('--out')
const out = outAt >= 0 ? args[outAt + 1] : null
const only = args.find((a) => a.startsWith('--only='))?.slice(7) ?? ''
if (!before || !after) {
  console.error('usage: node scripts/campsite-render-diff.mjs <before> <after> [--out <dir>] [--only=<prefix>]')
  process.exit(2)
}
const shots = [...new Set([...readdirSync(before), ...readdirSync(after)])].filter((f) => f.endsWith('.png') && f.startsWith(only)).sort()
let bad = false
let changedShots = 0
for (const f of shots) {
  if (!existsSync(join(before, f)) || !existsSync(join(after, f))) {
    console.log(`${f}: missing ${existsSync(join(before, f)) ? 'after' : 'before'}`)
    bad = true
    continue
  }
  const a = readPng(join(before, f))
  const b = readPng(join(after, f))
  if (a.width !== b.width || a.height !== b.height) {
    console.log(`${f}: size ${a.width}×${a.height} → ${b.width}×${b.height}`)
    bad = true
    continue
  }
  let n = 0
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1
  for (let i = 0; i < a.width * a.height; i++) {
    const k = i * 4
    if (a.data[k] === b.data[k] && a.data[k + 1] === b.data[k + 1] && a.data[k + 2] === b.data[k + 2] && a.data[k + 3] === b.data[k + 3]) continue
    n++
    const x = i % a.width
    const y = Math.floor(i / a.width)
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y)
  }
  if (n === 0) continue
  changedShots++
  console.log(`${f}: ${n} px changed in x ${x0}–${x1}, y ${y0}–${y1}`)
  if (!out) continue
  mkdirSync(out, { recursive: true })
  const name = f.slice(0, -4)
  const diff = Buffer.from(b.data)
  for (let i = 0; i < a.width * a.height; i++) {
    const k = i * 4
    const same = a.data[k] === b.data[k] && a.data[k + 1] === b.data[k + 1] && a.data[k + 2] === b.data[k + 2] && a.data[k + 3] === b.data[k + 3]
    if (same) for (let c = 0; c < 3; c++) diff[k + c] = Math.round(diff[k + c] * 0.35)
    else diff.set([255, 0, 255, 255], k)
  }
  writePng(join(out, `${name}-diff.png`), a.width, a.height, diff)
  const pair = Buffer.alloc(a.width * a.height * 2 * 4)
  pair.set(a.data, 0)
  pair.set(b.data, a.width * a.height * 4)
  writePng(join(out, `${name}-pair.png`), a.width, a.height * 2, pair)
}
console.log(`${shots.length} shots, ${changedShots} changed`)
process.exit(bad ? 1 : 0)
