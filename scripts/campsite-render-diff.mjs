// scripts/campsite-render-diff.mjs — compares two campsite render folders (npm run campsite:render --
// <dir> --freeze) shot by shot: how many pixels changed and where. With --out <dir> it writes, per
// changed shot, <name>-diff.png (the after shot dimmed, changed pixels magenta) and <name>-pair.png
// (before above after). --only <prefix> compares only the shots whose names start with it. Prints
// "<n> shots, <k> changed" (a shot missing on either side or of another size counts as changed);
// exits 0 when none changed, 1 when any did, and 2 on bad arguments.
// Usage: node scripts/campsite-render-diff.mjs <before> <after> [--out <dir>] [--only <prefix>]
//        (--out=<dir> and --only=<prefix> work too)
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readPng, writePng } from './campsite-sprites/png.mjs'

const USAGE = 'usage: node scripts/campsite-render-diff.mjs <before> <after> [--out <dir>] [--only <prefix>]'
function fail(message) {
  console.error(`${message}\n${USAGE}`)
  process.exit(2)
}

/** { before, after, out, only } from the command line, in one pass */
function parse(argv) {
  const dirs = []
  const opts = { out: null, only: '' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      dirs.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq)
    if (name !== 'out' && name !== 'only') fail(`unknown option ${arg}`)
    const value = eq < 0 ? argv[++i] : arg.slice(eq + 1)
    if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) fail(`--${name} needs a value`)
    opts[name] = value
  }
  if (dirs.length !== 2) fail(dirs.length < 2 ? 'need a before and an after folder' : `too many folders: ${dirs.join(' ')}`)
  const [before, after] = dirs
  if (resolve(before) === resolve(after)) fail(`before and after are the same folder (${before})`)
  for (const d of dirs) if (!existsSync(d)) fail(`no such folder: ${d}`)
  return { before, after, ...opts }
}

const { before, after, out, only } = parse(process.argv.slice(2))
const shots = [...new Set([...readdirSync(before), ...readdirSync(after)])].filter((f) => f.endsWith('.png') && f.startsWith(only)).sort()
let changedShots = 0
for (const f of shots) {
  if (!existsSync(join(before, f)) || !existsSync(join(after, f))) {
    console.log(`${f}: missing ${existsSync(join(before, f)) ? 'after' : 'before'}`)
    changedShots++
    continue
  }
  const a = readPng(join(before, f))
  const b = readPng(join(after, f))
  if (a.width !== b.width || a.height !== b.height) {
    console.log(`${f}: size ${a.width}×${a.height} → ${b.width}×${b.height}`)
    changedShots++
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
process.exit(changedShots > 0 ? 1 : 0)
