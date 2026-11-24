// scripts/campsiteSprites.test.mjs — the campsite's sprites (plugins/campsite/sprites/): the generator
// that decodes the folder into shared/sprites.gen.ts, the codec, and the real sprites.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { PNG } from 'pngjs'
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

test('readSheets decodes frames, palettes and cells; frames default to 1', () => {
  const a = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 2, 1)
  const b = rectsGrid([{ x: 1, y: 0, w: 1, h: 1, fill: '#222222' }], 2, 1)
  const dir = folder({ version: 1, sheets: { 'x/walk': { w: 2, h: 1, frames: 2, scale: 3 }, 'y/one': { w: 2, h: 1 } } }, { 'x/walk': strip([a, b]), 'y/one': a })
  try {
    const { sheets } = readSheets(dir)
    assert.deepEqual(sheets['x/walk'], { w: 2, h: 1, frames: 2, palette: ['#111111', '#222222'], cells: 'a..b' })
    assert.deepEqual(sheets['y/one'], { w: 2, h: 1, frames: 1, palette: ['#111111'], cells: 'a.' })
    assert.deepEqual(decodeSheet(sheets['x/walk']), [['#111111', null], [null, '#222222']])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readSheets refuses partial alpha, a size that is not w × frames by h, and a listed sheet with no PNG', () => {
  const g = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 3, 1)
  const odd = folder({ version: 1, sheets: { s: { w: 2, h: 1, frames: 2 } } }, { s: g })
  const tall = folder({ version: 1, sheets: { s: { w: 3, h: 2 } } }, { s: g })
  const unsized = folder({ version: 1, sheets: { s: { frames: 1 } } }, { s: g })
  const missing = folder({ version: 1, sheets: { gone: { w: 1, h: 1 } } }, {})
  const soft = mkdtempSync(join(tmpdir(), 'campsite-sprites-'))
  writeFileSync(join(soft, 'sprites.json'), JSON.stringify({ version: 1, sheets: { s: { w: 1, h: 1 } } }))
  writePng(join(soft, 's.png'), 1, 1, new Uint8Array([10, 20, 30, 128]))
  try {
    assert.throws(() => readSheets(odd), /s\.png is 3×1 px, but sprites\.json says 2 frames of 2×1 \(4×1\); resize the PNG or fix s in sprites\.json/)
    assert.throws(() => readSheets(tall), /s\.png is 3×1 px, but sprites\.json says 1 frame of 3×2/)
    assert.throws(() => readSheets(unsized), /sprites\.json's s needs a frame size/)
    assert.throws(() => readSheets(missing), /no gone\.png; add the PNG or remove gone/)
    assert.throws(() => readSheets(soft), /s\.png: pixel 0,0 is partly transparent/)
  } finally {
    for (const d of [odd, tall, unsized, missing, soft]) rmSync(d, { recursive: true, force: true })
  }
})

test('readSheets refuses a PNG that sprites.json does not list (a stray copy)', () => {
  const a = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 1, 1)
  const dir = folder({ version: 1, sheets: { 'x/walk': { w: 1, h: 1 } } }, { 'x/walk': a, 'x/walk copy': a })
  try {
    assert.throws(() => readSheets(dir), /x\/walk copy\.png is not in sprites\.json's sheets; delete it/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readSheets refuses a key colour that is not lowercase #rrggbb, naming the field', () => {
  const base = () => ({
    version: 1,
    sheets: {},
    hiker: { keys: { jacket: '#d97757' }, colors: { hairs: ['#3b2a1a'], jackets: { claude: '#d97757' }, neutralJacket: '#a08a6a' } },
    tent: { keys: ['#c08a2e', '#9c6f22'], colors: [['#c08a2e', '#9c6f22']] },
    signs: { attention: { sheet: 'ui/a', key: '#e2a336' } },
    lights: { sheet: 'b', key: '#ffd27a', colors: ['#ffd27a'], unlit: '#4a4552' },
    scenery: { keys: { ridgeTop: '#2b2436', peakTop: '#352c47' }, flowers: { bloomKey: '#b98aa8', blooms: ['#b98aa8'] } }
  })
  const cases = [
    [(m) => (m.hiker.keys.jacket = '#D97757'), /hiker\.keys\.jacket/],
    [(m) => (m.hiker.colors.hairs[0] = '#3b2a1'), /hiker\.colors\.hairs\[0\]/],
    [(m) => (m.hiker.colors.jackets.claude = 'orange'), /hiker\.colors\.jackets\.claude/],
    [(m) => (m.hiker.colors.neutralJacket = '#A08A6A'), /hiker\.colors\.neutralJacket/],
    [(m) => (m.tent.keys[1] = '#9C6F22'), /tent\.keys\[1\]/],
    [(m) => (m.tent.colors[0][0] = '#fff'), /tent\.colors\[0\]\[0\]/],
    [(m) => (m.signs.attention.key = 'E2A336'), /signs\.attention\.key/],
    [(m) => (m.lights.unlit = '#4A4552'), /lights\.unlit/],
    [(m) => (m.lights.colors[0] = null), /lights\.colors\[0\]/],
    [(m) => (m.scenery.keys.peakTop = '#352C47'), /scenery\.keys\.peakTop/],
    [(m) => (m.scenery.flowers.bloomKey = '#B98AA8'), /scenery\.flowers\.bloomKey/],
    [(m) => (m.scenery.flowers.blooms[0] = '#b98aa8ff'), /scenery\.flowers\.blooms\[0\]/]
  ]
  const ok = folder(base(), {})
  try {
    assert.doesNotThrow(() => readSheets(ok))
  } finally {
    rmSync(ok, { recursive: true, force: true })
  }
  for (const [spoil, field] of cases) {
    const m = base()
    spoil(m)
    const dir = folder(m, {})
    try {
      assert.throws(() => readSheets(dir), (e) => field.test(e.message) && /lowercase #rrggbb/.test(e.message), String(field))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('readSheets refuses a PNG with no alpha channel (RGB or grey without tRNS)', () => {
  const dir = folder({ version: 1, sheets: { rgb: { w: 2, h: 1 }, grey: { w: 2, h: 1 } } }, {})
  try {
    const png = new PNG({ width: 2, height: 1 })
    png.data = Buffer.from([10, 20, 30, 255, 0, 0, 0, 0])
    writeFileSync(join(dir, 'rgb.png'), PNG.sync.write(png, { colorType: 2 }))
    writeFileSync(join(dir, 'grey.png'), PNG.sync.write(png, { colorType: 0 }))
    assert.equal(readFileSync(join(dir, 'rgb.png'))[25], 2)
    assert.throws(() => readSheets(dir), /grey\.png has no alpha channel/)
    rmSync(join(dir, 'grey.png'))
    writeFileSync(join(dir, 'sprites.json'), JSON.stringify({ version: 1, sheets: { rgb: { w: 2, h: 1 } } }))
    assert.throws(() => readSheets(dir), /rgb\.png has no alpha channel, so its clear cells would turn opaque/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the generator runs from a symlinked path (--check really checks)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-sprites-link-'))
  try {
    const link = join(dir, 'gen.mjs')
    try {
      symlinkSync(join(import.meta.dirname, 'campsite-sprites.mjs'), link)
    } catch (e) {
      // Windows without Developer Mode can't make symlinks
      if (e.code === 'EPERM') return t.skip('symlinks need privileges here')
      throw e
    }
    // Run, it says up to date or stale. Skipped (the entry check failing), it says nothing
    const run = spawnSync(process.execPath, [link, '--check'], { encoding: 'utf8' })
    assert.match(run.stdout + run.stderr, /campsite sprites: (up to date|sprites\.gen\.ts is stale)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('renderModule writes SHEETS and META, the same text every time', () => {
  const dir = folder({ version: 1, sheets: { a: { w: 1, h: 1 } } }, { a: rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 1, 1) })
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

// ---- The real sprites (plugins/campsite/sprites/, decoded into sprites.gen.ts) ----
import { GENERATED, buildGenerated } from './campsite-sprites.mjs'
import { META, SHEETS } from '../plugins/campsite/shared/sprites.gen.ts'
import { hasSheet, hikerRects } from '../plugins/campsite/shared/spriteData.ts'

test('sprites.gen.ts is current with plugins/campsite/sprites/ (run `npm run campsite:sprites`)', () => {
  assert.equal(readFileSync(GENERATED, 'utf8').replace(/\r/g, ''), buildGenerated())
})

test('every sheet sprites.json names elsewhere exists', () => {
  const named = [
    ...Object.values(META.buildings).flat(),
    ...Object.values(META.icons).flat(),
    META.lights.sheet,
    ...Object.values(META.signs).map((s) => s.sheet),
    META.scenery.star,
    META.scenery.moon.sheet,
    META.scenery.moon.bite,
    META.scenery.ridge.sheet,
    META.scenery.ground.sheet,
    META.scenery.tent.sheet,
    META.scenery.log.sheet,
    ...META.scenery.pines.map((p) => p.sheet),
    META.scenery.fire.hearth.sheet,
    ...META.scenery.fire.flames.map((p) => p.sheet),
    ...META.scenery.fire.embers.map((p) => p.sheet),
    ...Object.values(META.scenery.fire.rings).map((p) => p.sheet),
    ...META.scenery.mountains.map((m) => m.sheet),
    META.scenery.flowers.short,
    META.scenery.flowers.tall,
    ...Object.values(META.scenery.particles)
  ]
  for (const name of named) assert.ok(hasSheet(name), name)
  for (const name of Object.keys(META.sheets)) assert.ok(hasSheet(name), name)
  assert.equal(Object.keys(SHEETS).length, Object.keys(META.sheets).length)
})

// The hikers draw from the sprites (pixel sprites, part 2); the render gate (scripts/campsite-render-diff.mjs) checks what they look like
import { pixels } from '../plugins/campsite/shared/pixels.ts'
import { lookFor } from '../plugins/campsite/shared/hiker.ts'

test('pixels() draws from the sprites, the same array for the same hiker', () => {
  const look = lookFor('t-42', 'claude')
  for (const pose of ['stand', 'walk', 'sleep', 'chop']) assert.deepEqual(pixels(look, pose, 1), hikerRects(look, pose, 1))
  assert.equal(pixels(look, 'stand', 0), pixels({ ...look }, 'stand', 0))
})
