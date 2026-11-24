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
import { hasSheet, hikerRects, sheetRects, sheetSize } from '../plugins/campsite/shared/spriteData.ts'
import { sweepHikers } from './campsite-sprites/hikerSweep.mjs'
import { hikerPart } from './campsite-sprites/hikerLayers.mjs'
import { artPart } from './campsite-sprites/art.mjs'
import { sceneryPart } from './campsite-sprites/scenery.mjs'
import { heartPixels, rasterize } from '../plugins/campsite/shared/stage.ts'
import { DOG_GRID, DOG_POSES, dogPixels } from '../plugins/campsite/shared/dog.ts'
import { ANIMAL_IDS, animalPixels, animalSize } from '../plugins/campsite/shared/animalPixels.ts'
import { BOARD_SIZE, boardArt, buildingArt, iconArt } from '../plugins/campsite/shared/buildingPixels.ts'
import { BUILDING_IDS, building } from '../plugins/campsite/shared/catalog.ts'
import { CAIRN_GRID, FLAG, PLANTED, cairnRects, flagRects } from '../plugins/campsite/shared/mountain.ts'
import { tentColors } from '../plugins/campsite/shared/layout.ts'
import { HAIRS, HAT_COLORS, JACKETS, NEUTRAL_JACKET, PACKS, PANTS, SKINS } from '../plugins/campsite/shared/hiker.ts'
import { KIT_BOOTS, KIT_HATS, KIT_PACKS } from '../plugins/campsite/shared/pixels.ts'
import { PALETTES } from '../plugins/campsite/shared/world.ts'

const drawsAs = (a, b, w, h, what) => assert.ok(Buffer.from(rasterize(a, w, h)).equals(Buffer.from(rasterize(b, w, h))), what)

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

test('the colour lists and palettes are the code\'s, at the same lengths and order', () => {
  const c = META.hiker.colors
  assert.deepEqual(c.hatColors, [...HAT_COLORS])
  assert.deepEqual(c.hairs, [...HAIRS])
  assert.deepEqual(c.skins, [...SKINS])
  assert.deepEqual(c.packs, [...PACKS])
  assert.deepEqual(c.pants, [...PANTS])
  assert.deepEqual(c.jackets, { ...JACKETS })
  assert.equal(c.neutralJacket, NEUTRAL_JACKET)
  assert.deepEqual([c.kitPacks, c.kitBoots, c.kitHats], [[...KIT_PACKS], [...KIT_BOOTS], [...KIT_HATS]])
  assert.deepEqual(META.palettes, PALETTES)
})

// Parity with the code that draws today. Removed in part 2, when the sprites become the source.
test('the sprites are the exporter\'s: every sheet\'s frames and scale, and the meta', () => {
  const parts = [hikerPart(), artPart(), sceneryPart()]
  const sheets = parts.flatMap((p) => p.sheets)
  assert.deepEqual(new Set(sheets.map((s) => s.name)), new Set(Object.keys(SHEETS)))
  for (const { name, frames, scale } of sheets) {
    assert.deepEqual(decodeSheet(SHEETS[name]), frames.map((f) => f.cells), name)
    assert.equal(META.sheets[name].scale, scale, `${name}'s scale`)
  }
  for (const part of parts) for (const k of Object.keys(part.meta)) assert.deepEqual(META[k], JSON.parse(JSON.stringify(part.meta[k])), k)
})

test('the sprites draw every hiker as the code does', () => {
  assert.ok(sweepHikers(hikerRects) > 100_000)
})

test('the sprites draw the dog, wildlife, buildings, icons, board, flags, cairns and heart as the code does', () => {
  for (const pose of DOG_POSES) for (const f of [0, 1]) drawsAs(sheetRects(`dog/${pose}`, f), dogPixels(pose, f), DOG_GRID.w, DOG_GRID.h, `dog ${pose} ${f}`)
  for (const id of ANIMAL_IDS) {
    const { w, h } = animalSize(id)
    for (const f of [0, 1]) drawsAs(sheetRects(`animals/${id}`, f), animalPixels(id, f), w, h, `${id} ${f}`)
  }
  for (const [id, tiers] of Object.entries(META.buildings))
    tiers.forEach((name, i) => {
      const art = buildingArt(id, i + 1)
      assert.deepEqual(sheetSize(name), { w: art.w, h: art.h, frames: 1 })
      drawsAs(sheetRects(name), art.rects, art.w, art.h, `${id} ${i + 1}`)
    })
  for (const id of BUILDING_IDS)
    for (let t = 1; t <= building(id).tiers.length; t++) {
      const art = iconArt(id, t)
      drawsAs(sheetRects(META.icons[id][t - 1]), art.rects, art.w, art.h, `icon ${id} ${t}`)
    }
  drawsAs(sheetRects('buildings/board'), boardArt(false).rects, BOARD_SIZE.w, BOARD_SIZE.h, 'board')
  drawsAs(sheetRects('buildings/board-unread'), boardArt(true).rects, BOARD_SIZE.w, BOARD_SIZE.h, 'board unread')
  const [k0, k1] = META.tent.keys
  for (const id of ['a', 'feature/x', 'wt-7', 'main']) {
    const [main, shade] = tentColors(id)
    drawsAs(sheetRects('trails/flag', 0, { [k0]: main, [k1]: shade }), flagRects(id, false), FLAG.w, FLAG.h, `flag ${id}`)
    drawsAs(sheetRects('trails/flag-planted', 0, { [k0]: main, [k1]: shade }), flagRects(id, true), PLANTED.w, PLANTED.h, `planted ${id}`)
  }
  for (let n = 1; n <= 6; n++) drawsAs(sheetRects(`trails/cairn-${n}`), cairnRects(n), CAIRN_GRID.w, CAIRN_GRID.h, `cairn ${n}`)
  // The heart's sheet is its 7×6 grid (it draws at HEART_SCALE)
  assert.deepEqual(sheetSize('ui/heart'), { w: 7, h: 6, frames: 1 })
  drawsAs(sheetRects('ui/heart'), heartPixels(), 7, 6, 'heart')
})
