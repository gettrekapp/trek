// scripts/campsite-sprites-export.mjs — writes the campsite's art as it is drawn in code today into
// plugins/campsite/sprites/ (PNGs, 1 px per cell, frames side by side, and sprites.json). A one-time
// step (campsite pixel sprites, part 1): once you edit the sprites they are the source, so it refuses
// to run over a folder holding anything but README.md unless given --force (which keeps README.md and
// replaces the rest).
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SPRITES } from './campsite-sprites.mjs'
import { artPart } from './campsite-sprites/art.mjs'
import { hikerPart } from './campsite-sprites/hikerLayers.mjs'
import { writePng } from './campsite-sprites/png.mjs'
import { strip, toRgba } from './campsite-sprites/raster.mjs'
import { sceneryPart } from './campsite-sprites/scenery.mjs'

// Everything is built before anything is deleted, so a part that throws leaves the folder as it was
const parts = [hikerPart(), artPart(), sceneryPart()]
const sheets = {}
const grids = []
for (const { name, frames, scale } of parts.flatMap((p) => p.sheets)) {
  if (Object.hasOwn(sheets, name)) throw new Error(`two sheets named ${name}`)
  grids.push([name, strip(frames)])
  sheets[name] = frames.length > 1 ? { w: frames[0].w, h: frames[0].h, frames: frames.length, scale } : { w: frames[0].w, h: frames[0].h, scale }
}
const extra = {}
for (const { meta } of parts)
  for (const k of Object.keys(meta)) {
    if (k === 'sheets' || k === 'version') throw new Error(`a part's meta has ${k}, which the exporter writes`)
    if (Object.hasOwn(extra, k)) throw new Error(`two parts' meta have ${k}`)
    extra[k] = meta[k]
  }
const sorted = Object.fromEntries(Object.keys(sheets).sort().map((k) => [k, sheets[k]]))
const meta = { version: 1, sheets: sorted, ...extra }

const held = existsSync(SPRITES) ? readdirSync(SPRITES).filter((e) => e !== 'README.md') : []
if (held.length > 0 && !process.argv.includes('--force')) {
  console.error(`${SPRITES} already holds sprites (maybe your edits). Pass --force to replace them with the code's art.`)
  process.exit(1)
}
for (const e of held) rmSync(join(SPRITES, e), { recursive: true, force: true })
for (const [name, g] of grids) writePng(join(SPRITES, `${name}.png`), g.w, g.h, toRgba(g))
writeFileSync(join(SPRITES, 'sprites.json'), `${JSON.stringify(meta, null, 2)}\n`)
console.log(`campsite sprites: wrote ${Object.keys(sheets).length} sheets to ${SPRITES}`)
