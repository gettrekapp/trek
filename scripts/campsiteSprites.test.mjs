// scripts/campsiteSprites.test.mjs — the campsite's sprites (plugins/campsite/sprites/): the generator
// that decodes the folder into shared/sprites.gen.ts, the codec, and the real sprites.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSheets, renderModule } from './campsite-sprites.mjs'
import { writePng } from './campsite-sprites/png.mjs'
import { rectsGrid, strip, toRgba } from './campsite-sprites/raster.mjs'
import { decodeSheet, gridRects } from '../plugins/campsite/shared/sprites.ts'

/** A sprites folder in a temp dir: sprites.json and { name: grid } PNGs */
function folder(meta, pngs) {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-sprites-'))
  writeFileSync(join(dir, 'sprites.json'), JSON.stringify(meta))
  for (const [name, g] of Object.entries(pngs)) writePng(join(dir, `${name}.png`), g.w, g.h, toRgba(g))
  return dir
}

test('readSheets decodes frames, palettes and cells; a PNG not in sprites.json is one frame', () => {
  const a = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 2, 1)
  const b = rectsGrid([{ x: 1, y: 0, w: 1, h: 1, fill: '#222222' }], 2, 1)
  const dir = folder({ version: 1, sheets: { 'x/walk': { frames: 2, scale: 3 } } }, { 'x/walk': strip([a, b]), 'y/one': a })
  try {
    const { sheets } = readSheets(dir)
    assert.deepEqual(sheets['x/walk'], { w: 2, h: 1, frames: 2, palette: ['#111111', '#222222'], cells: 'a..b' })
    assert.deepEqual(sheets['y/one'], { w: 2, h: 1, frames: 1, palette: ['#111111'], cells: 'a.' })
    assert.deepEqual(decodeSheet(sheets['x/walk']), [['#111111', null], [null, '#222222']])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readSheets refuses partial alpha, frames that do not divide, and a listed sheet with no PNG', () => {
  const g = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 3, 1)
  const odd = folder({ version: 1, sheets: { s: { frames: 2 } } }, { s: g })
  const missing = folder({ version: 1, sheets: { gone: {} } }, {})
  const soft = mkdtempSync(join(tmpdir(), 'campsite-sprites-'))
  writeFileSync(join(soft, 'sprites.json'), JSON.stringify({ version: 1, sheets: {} }))
  writePng(join(soft, 's.png'), 1, 1, new Uint8Array([10, 20, 30, 128]))
  try {
    assert.throws(() => readSheets(odd), /not 2 equal frames/)
    assert.throws(() => readSheets(missing), /no gone\.png/)
    assert.throws(() => readSheets(soft), /partly transparent/)
  } finally {
    for (const d of [odd, missing, soft]) rmSync(d, { recursive: true, force: true })
  }
})

test('renderModule writes SHEETS and META, the same text every time', () => {
  const dir = folder({ version: 1, sheets: {} }, { a: rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 1, 1) })
  try {
    const text = renderModule(readSheets(dir))
    assert.match(text, /^\/\/ GENERATED/)
    assert.match(text, /export const SHEETS/)
    assert.match(text, /"a": \{"w":1,"h":1,"frames":1,"palette":\["#111111"\],"cells":"a"\}/)
    assert.match(text, /export const META: SpriteMeta = \{/)
    assert.equal(renderModule(readSheets(dir)), text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gridRects joins runs of a colour in a row, mapping colours', () => {
  const cells = ['#111111', '#111111', null, '#222222', null, null]
  assert.deepEqual(gridRects(cells, 3, 2, { '#222222': '#333333' }), [
    { x: 0, y: 0, w: 2, h: 1, fill: '#111111' },
    { x: 0, y: 1, w: 1, h: 1, fill: '#333333' }
  ])
})
