// scripts/campsiteSprites.test.mjs — the campsite's sprites (plugins/campsite/sprites/): the generator
// that decodes the folder into shared/sprites.gen.ts and spriteMeta.gen.ts, the codec, and the real sprites.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { PNG } from 'pngjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSheets, renderMeta, renderModule } from './campsite-sprites.mjs'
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

test('readSheets refuses a key or palette colour that is not lowercase #rrggbb, naming the field (palettes: numbers and flags skipped, pineRust and snow may be null)', () => {
  const base = () => ({
    version: 1,
    sheets: {},
    hiker: { keys: { jacket: '#d97757' }, colors: { hairs: ['#3b2a1a'], jackets: { claude: '#d97757' }, neutralJacket: '#a08a6a' } },
    tent: { keys: ['#c08a2e', '#9c6f22'], colors: [['#c08a2e', '#9c6f22']] },
    signs: { attention: { sheet: 'ui/a', key: '#e2a336' } },
    lights: { sheet: 'b', key: '#ffd27a', colors: ['#ffd27a'], unlit: '#4a4552' },
    scenery: { keys: { ridgeTop: '#2b2436', peakTop: '#352c47' }, flowers: { bloomKey: '#b98aa8', blooms: ['#b98aa8'] } },
    palettes: { dusk: { sky: '#1a1622', starAlpha: 0.5, pineRust: null, snow: null, lights: true }, winter: { sky: '#1a1622', pineRust: '#8a4b2a', snow: '#e8eef2' } }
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
    [(m) => (m.scenery.flowers.blooms[0] = '#b98aa8ff'), /scenery\.flowers\.blooms\[0\]/],
    [(m) => (m.palettes.dusk.sky = '#1A1622'), /palettes\.dusk\.sky/],
    [(m) => (m.palettes.winter.snow = '#eee'), /palettes\.winter\.snow/],
    [(m) => (m.palettes.dusk.sky = null), /palettes\.dusk\.sky/],
    [(m) => (m.palettes.dusk.ledge = 'slate'), /palettes\.dusk\.ledge/]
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
    assert.match(run.stdout + run.stderr, /campsite sprites: (up to date|.*\.gen\.ts (is|are) stale)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('renderModule writes SHEETS and re-exports META; renderMeta writes META alone; the same text every time', () => {
  const dir = folder({ version: 1, sheets: { a: { w: 1, h: 1 } } }, { a: rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 1, 1) })
  try {
    const text = renderModule(readSheets(dir))
    assert.match(text, /^\/\/ GENERATED/)
    assert.match(text, /export const SHEETS/)
    assert.match(text, /"a": \{"w":1,"h":1,"frames":1,"palette":\["#111111"\],"cells":"a"\}/)
    assert.match(text, /^export \{ META \} from '\.\/spriteMeta\.gen\.ts'$/m)
    assert.doesNotMatch(text, /export const META/)
    assert.equal(renderModule(readSheets(dir)), text)
    const meta = renderMeta(readSheets(dir))
    assert.match(meta, /^\/\/ GENERATED/)
    assert.match(meta, /export const META: SpriteMeta = \{/)
    assert.doesNotMatch(meta, /SHEETS|"cells"/)
    assert.equal(renderMeta(readSheets(dir)), meta)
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
import { GENERATED, GENERATED_META, buildGenerated } from './campsite-sprites.mjs'
import { META, SHEETS } from '../plugins/campsite/shared/sprites.gen.ts'
import { hasSheet } from '../plugins/campsite/shared/spriteData.ts'

test('sprites.gen.ts and spriteMeta.gen.ts are current with plugins/campsite/sprites/ (run `npm run campsite:sprites`)', () => {
  const built = buildGenerated()
  assert.deepEqual(built.map(([file]) => file), [GENERATED, GENERATED_META])
  for (const [file, text] of built) assert.equal(readFileSync(file, 'utf8').replace(/\r/g, ''), text, file)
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
import { lookFor, withKit } from '../plugins/campsite/shared/hiker.ts'

test('pixels() draws a geared look in its kit pack colour; the same (memoised) drawing whatever order the kit tiers come in', () => {
  const look = lookFor('t-42', 'claude')
  const fills = (rects) => new Set(rects.map((r) => r.fill))
  const kitPack = META.hiker.colors.kitPacks[1]
  assert.ok(fills(pixels(look, 'stand')).has(look.pack))
  assert.ok(!fills(pixels(look, 'stand')).has(kitPack))
  const geared = withKit(look, { pack: 2, boots: 1, hat: 3, tool: 2 })
  for (const pose of ['stand', 'walk', 'chop']) {
    assert.ok(fills(pixels(geared, pose)).has(kitPack), pose)
    assert.ok(!fills(pixels(geared, pose)).has(look.pack), pose)
  }
  const reordered = withKit(look, { tool: 2, hat: 3, boots: 1, pack: 2 })
  assert.notEqual(JSON.stringify(reordered), JSON.stringify(geared))
  assert.deepEqual(pixels(reordered, 'walk', 1), pixels(geared, 'walk', 1))
  assert.equal(pixels(reordered, 'walk', 1), pixels(geared, 'walk', 1))
  assert.notDeepEqual(pixels(geared, 'walk', 1), pixels(look, 'walk', 1))
})

// ---- The sprites' structure: what the app needs of the folder, so an edit can't quietly break it ----
import { FRAMES, POSES } from '../plugins/campsite/shared/pixels.ts'
import { HATS } from '../plugins/campsite/shared/hiker.ts'
import { BUILDING_IDS } from '../plugins/campsite/shared/catalog.ts'
import { SPECIES } from '../plugins/campsite/shared/wildlife.ts'
import { SUMMIT } from '../plugins/campsite/shared/trails.ts'
import { HIKER_H, HIKER_W } from '../plugins/campsite/shared/sprites.ts'

/** A sheet's size and frames as sprites.json lists them (frames default to 1) */
const listed = (name) => ({ w: META.sheets[name].w, h: META.sheets[name].h, frames: META.sheets[name].frames ?? 1 })

test('every hiker sheet is 12×16 per frame', () => {
  const hikers = Object.keys(META.sheets).filter((n) => n.startsWith('hikers/'))
  assert.ok(hikers.length > 0)
  assert.deepEqual([HIKER_W, HIKER_H], [12, 16])
  for (const name of hikers) {
    assert.deepEqual([META.sheets[name].w, META.sheets[name].h], [12, 16], name)
    assert.equal(SHEETS[name].cells.length, 12 * 16 * SHEETS[name].frames, name)
  }
})

test("every pose but sleep has a body sheet with the pose's frames; a front mask, where there is one, matches", () => {
  for (const pose of POSES) {
    if (pose === 'sleep') continue
    assert.ok(hasSheet(`hikers/body/${pose}`), pose)
    assert.equal(listed(`hikers/body/${pose}`).frames, FRAMES[pose], pose)
    if (hasSheet(`hikers/front/${pose}`)) assert.equal(listed(`hikers/front/${pose}`).frames, FRAMES[pose], `front ${pose}`)
  }
  for (const name of Object.keys(META.sheets).filter((n) => /^hikers\/(body|front)\//.test(n))) assert.ok(POSES.includes(name.split('/')[2]), `${name} is no pose`)
})

test('every hat, the kit (hats and tools 1–3, its pack), the pack, the beard, the held gear (3 frames) and sleep (2 frames) have sheets', () => {
  for (const hat of HATS) assert.ok(hasSheet(`hikers/hats/${hat}`), hat)
  for (const tier of [1, 2, 3]) {
    assert.ok(hasSheet(`hikers/kit/hat-${tier}`), `kit hat ${tier}`)
    assert.ok(hasSheet(`hikers/kit/tool-${tier}`), `kit tool ${tier}`)
  }
  for (const name of ['hikers/pack', 'hikers/kit/pack', 'hikers/beard']) assert.equal(listed(name).frames, 1, name)
  for (const gear of ['pole', 'map', 'mug', 'compass']) assert.equal(listed(`hikers/held/${gear}`).frames, 3, gear)
  assert.equal(listed('hikers/sleep').frames, 2)
  assert.equal(META.hiker.colors.kitPacks.length, 3)
})

test("each building's and icon's tier list is non-empty and names existing sheets", () => {
  const placed = ['cabins', 'lake', 'garden', 'shed', 'signpost', 'tower']
  for (const [table, ids] of [
    [META.buildings, placed],
    [META.icons, BUILDING_IDS]
  ]) {
    for (const id of ids) {
      assert.ok(Array.isArray(table[id]) && table[id].length > 0, id)
      for (const sheet of table[id]) assert.ok(hasSheet(sheet), `${id}: ${sheet}`)
    }
  }
})

test('the tent keys, the scenery keys and the hiker keys are each distinct colours', () => {
  for (const [what, keys] of [
    ['tent.keys', META.tent.keys],
    ['scenery.keys', Object.values(META.scenery.keys)],
    ['hiker.keys', Object.values(META.hiker.keys)]
  ]) {
    assert.ok(keys.length > 1, what)
    assert.equal(new Set(keys).size, keys.length, `${what} repeats a colour`)
  }
})

test('every species in wildlife.ts has a sheet with 2 frames', () => {
  for (const s of SPECIES) assert.equal(listed(`animals/${s.id}`).frames, 2, s.id)
})

test("every mountain width's ledges (one per stage) and cairn lie within its sheet's box", () => {
  assert.equal(META.scenery.mountains.length, 5)
  for (const m of META.scenery.mountains) {
    const { w, h } = listed(m.sheet)
    const inside = (x, y, width, what) => {
      assert.ok(x >= m.x && x + width <= m.x + w, `${m.sheet} ${what}: x ${x}–${x + width} outside ${m.x}–${m.x + w}`)
      assert.ok(y >= m.y && y <= m.y + h, `${m.sheet} ${what}: y ${y} outside ${m.y}–${m.y + h}`)
    }
    assert.deepEqual(
      m.ledges.map((l) => l.stage),
      Array.from({ length: SUMMIT + 1 }, (_, i) => i),
      m.sheet
    )
    for (const l of m.ledges) inside(l.x, l.y, l.w, `ledge ${l.stage}`)
    inside(m.cairn.x, m.cairn.y, 0, 'cairn')
  }
})

test("the server's camp loads spriteMeta.gen.ts, never the sheets in sprites.gen.ts", async (t) => {
  const { registerHooks } = await import('node:module')
  if (typeof registerHooks !== 'function') return t.skip('module.registerHooks needs Node 22.15+')
  const hook = [
    "import { registerHooks } from 'node:module'",
    'const seen = []',
    'registerHooks({ load(url, ctx, next) { seen.push(url); return next(url, ctx) } })',
    "process.on('exit', () => console.log(JSON.stringify(seen.filter((u) => u.endsWith('.gen.ts')).map((u) => u.split('/').pop()))))"
  ].join('\n')
  const load = (entry) => {
    const run = spawnSync(process.execPath, ['--no-warnings', '--import', `data:text/javascript,${encodeURIComponent(hook)}`, '--input-type=module', '-e', `await import(${JSON.stringify(new URL(entry, import.meta.url).href)})`], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout.trim().split('\n').pop())
  }
  assert.deepEqual(load('../plugins/campsite/server/index.ts'), ['spriteMeta.gen.ts'])
  // The hook does see the sheets when they load
  assert.ok(load('../plugins/campsite/shared/pixels.ts').includes('sprites.gen.ts'))
})

// sprites.json's `scale` sets how big each sheet draws on the strip: the code reads it (sheetScale), never a constant of its own
import { BOARD_SCALE, BULB, buildingDrawn, buildingScale, fireRing } from '../plugins/campsite/shared/buildingPixels.ts'
import { BOARD_H, BOARD_W } from '../plugins/campsite/shared/board.ts'
import { DOG_GRID, DOG_H, DOG_SCALE, DOG_W } from '../plugins/campsite/shared/dog.ts'
import { animalDrawn, animalSize } from '../plugins/campsite/shared/animalPixels.ts'
import { HEART_SCALE, offstage, signBoxes } from '../plugins/campsite/shared/stage.ts'
import { HIKER_SCALE, HIKER_STRIP_H, HIKER_W as HIKER_DRAWN_W, LOG_W, TENT_W } from '../plugins/campsite/shared/layout.ts'
import { sheetRects } from '../plugins/campsite/shared/spriteData.ts'
import { sheetScale } from '../plugins/campsite/shared/spriteScale.ts'
import { scaleGroups } from '../plugins/campsite/shared/sprites.ts'
import { CAIRN, FLAG, PLANTED, cairnBox, mountain } from '../plugins/campsite/shared/mountain.ts'
import { backdropPieces, firePieces, logPiece, tentPiece } from '../plugins/campsite/shared/scenery.ts'
import { PALETTES } from '../plugins/campsite/shared/world.ts'

const scaleOfSheet = (name) => META.sheets[name].scale ?? 1

test("every sheet's scale is a number above 0; the sheets drawn as one share a scale (the dog, the hiker's layers, the cairn, each building's tiers, the noticeboard)", () => {
  for (const [name, entry] of Object.entries(META.sheets)) {
    if (entry.scale === undefined) continue
    assert.ok(typeof entry.scale === 'number' && Number.isFinite(entry.scale) && entry.scale > 0, `${name}: ${entry.scale}`)
  }
  const groups = new Map(scaleGroups(META))
  for (const [group, sheets] of groups) assert.equal(new Set(sheets.map(scaleOfSheet)).size, 1, group)
  // Every group is there
  assert.ok(groups.get('the dog (dog/*)').length >= 3)
  assert.ok(groups.get('the hiker (hikers/*)').length > 10)
  assert.equal(groups.get('the noticeboard (buildings/board, buildings/board-unread)').length, 2)
  for (const id of ['lake', 'garden', 'shed', 'tower']) assert.ok(groups.has(`buildings.${id}'s tiers`), id)
})

test('readSheets refuses a scale that is not a number above 0, and sheets drawn as one at different scales', () => {
  const a = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 1, 1)
  for (const bad of [0, -2, 'big', null, true]) {
    const dir = folder({ version: 1, sheets: { s: { w: 1, h: 1, scale: bad } } }, { s: a })
    try {
      assert.throws(() => readSheets(dir), new RegExp(`sprites\\.json's s has scale ${JSON.stringify(bad).replace(/"/g, '"')}; use a number above 0`), String(bad))
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
  const mixed = folder({ version: 1, sheets: { 'dog/run': { w: 1, h: 1, scale: 3 }, 'dog/sit': { w: 1, h: 1, scale: 2 } } }, { 'dog/run': a, 'dog/sit': a })
  const tiers = folder({ version: 1, buildings: { shed: ['b/shed-1', 'b/shed-2'] }, sheets: { 'b/shed-1': { w: 1, h: 1, scale: 2 }, 'b/shed-2': { w: 1, h: 1 } } }, { 'b/shed-1': a, 'b/shed-2': a })
  const fine = folder({ version: 1, sheets: { 'dog/run': { w: 1, h: 1, scale: 1.5 }, 'dog/sit': { w: 1, h: 1, scale: 1.5 }, other: { w: 1, h: 1, scale: 4 } } }, { 'dog/run': a, 'dog/sit': a, other: a })
  try {
    assert.throws(() => readSheets(mixed), /sprites\.json: the dog \(dog\/\*\) must share one scale, but dog\/run has 3 and dog\/sit has 2/)
    assert.throws(() => readSheets(tiers), /buildings\.shed's tiers must share one scale, but b\/shed-1 has 2 and b\/shed-2 has 1/)
    assert.doesNotThrow(() => readSheets(fine))
  } finally {
    for (const d of [mixed, tiers, fine]) rmSync(d, { recursive: true })
  }
})

test("the strip draws each sheet at its listed scale: the dog, each animal, each building and the board, the heart, the hikers, the signs, the trails and the scenery", () => {
  assert.equal(sheetScale('dog/run'), scaleOfSheet('dog/run'))
  assert.throws(() => sheetScale('no/such'), /no sprite no\/such/)
  // The dog
  assert.equal(DOG_SCALE, scaleOfSheet('dog/run'))
  assert.deepEqual([DOG_W, DOG_H], [META.sheets['dog/run'].w * DOG_SCALE, META.sheets['dog/run'].h * DOG_SCALE])
  assert.deepEqual([DOG_GRID.w, DOG_GRID.h], [META.sheets['dog/run'].w, META.sheets['dog/run'].h])
  // Each animal at its own scale
  for (const name of Object.keys(META.sheets).filter((n) => n.startsWith('animals/'))) {
    const id = name.slice('animals/'.length)
    assert.deepEqual(animalDrawn(id), { w: animalSize(id).w * scaleOfSheet(name), h: animalSize(id).h * scaleOfSheet(name) }, id)
  }
  // Each building's footprint, and the board
  for (const [id, sheets] of Object.entries(META.buildings)) {
    assert.equal(buildingScale(id), scaleOfSheet(sheets[0]), id)
    assert.deepEqual(buildingDrawn(id), { w: META.sheets[sheets[0]].w * scaleOfSheet(sheets[0]), h: META.sheets[sheets[0]].h * scaleOfSheet(sheets[0]) }, id)
  }
  assert.equal(BOARD_SCALE, scaleOfSheet('buildings/board'))
  assert.deepEqual([BOARD_W, BOARD_H], [META.sheets['buildings/board'].w * BOARD_SCALE, META.sheets['buildings/board'].h * BOARD_SCALE])
  // The heart
  assert.equal(HEART_SCALE, scaleOfSheet('ui/heart'))
  // The hikers: their 12×16 grid at the hiker sheets' scale; they walk off a hiker and a half past the edge
  assert.equal(HIKER_SCALE, scaleOfSheet('hikers/body/stand'))
  assert.deepEqual([HIKER_DRAWN_W, HIKER_STRIP_H], [HIKER_W * HIKER_SCALE, HIKER_H * HIKER_SCALE])
  assert.equal(offstage(10, 800), -1.5 * HIKER_DRAWN_W)
  // The signs: each at its sheet's scale, centred over the hiker, a hiker cell above its head
  for (const sign of Object.keys(META.signs)) {
    const sheet = META.signs[sign].sheet
    const s = scaleOfSheet(sheet)
    const r = sheetRects(sheet)[0]
    const b = signBoxes(sign, '#000000')
    assert.equal(b[0].w, r.w * s, sign)
    const left = Math.min(...b.map((x) => x.x))
    const right = Math.max(...b.map((x) => x.x + x.w))
    assert.ok(left >= HIKER_DRAWN_W / 2 - (META.sheets[sheet].w * s) / 2 && right <= HIKER_DRAWN_W / 2 + (META.sheets[sheet].w * s) / 2, sign)
    assert.ok(Math.max(...b.map((x) => x.y + x.h)) <= -HIKER_SCALE, `${sign}: above the head`)
  }
  // The trails: the flags and the cairn
  assert.deepEqual(FLAG, { w: META.sheets['trails/flag'].w * scaleOfSheet('trails/flag'), h: META.sheets['trails/flag'].h * scaleOfSheet('trails/flag') })
  assert.deepEqual(PLANTED, { w: META.sheets['trails/flag-planted'].w * scaleOfSheet('trails/flag-planted'), h: META.sheets['trails/flag-planted'].h * scaleOfSheet('trails/flag-planted') })
  assert.deepEqual(CAIRN, { w: META.sheets['trails/cairn-1'].w * scaleOfSheet('trails/cairn-1'), h: META.sheets['trails/cairn-1'].h * scaleOfSheet('trails/cairn-1') })
  const m = mountain(500, 2000)
  assert.equal(m.scale, scaleOfSheet(m.sheet))
  assert.deepEqual([cairnBox(m).w, cairnBox(m).h], [CAIRN.w, CAIRN.h])
  // The scenery: every piece carries its sheet's scale; the ridge and the ground tile at their drawn width; the tent and the log at theirs
  for (const piece of [...backdropPieces(1200, PALETTES.dusk), tentPiece(300, 'wt'), logPiece(200), ...Object.values(firePieces(400)).flat()]) assert.equal(piece.scale, scaleOfSheet(piece.sheet), piece.sheet)
  const ridgeW = META.sheets[META.scenery.ridge.sheet].w * scaleOfSheet(META.scenery.ridge.sheet)
  // Wide enough for two tiles whatever the scale
  const ridge = backdropPieces(ridgeW + 10, PALETTES.dusk).filter((p) => p.sheet === META.scenery.ridge.sheet)
  assert.equal(ridge.length, 2)
  assert.equal(ridge[1].x - ridge[0].x, ridgeW)
  assert.equal(TENT_W, META.sheets[META.scenery.tent.sheet].w * scaleOfSheet(META.scenery.tent.sheet))
  assert.equal(LOG_W, META.sheets[META.scenery.log.sheet].w * scaleOfSheet(META.scenery.log.sheet))
  // The fire ring and the bulb
  const ring = META.scenery.fire.rings['2']
  assert.ok(fireRing(500, 2).every((b) => b.h === scaleOfSheet(ring.sheet)))
  assert.deepEqual(BULB, { w: META.sheets[META.lights.sheet].w * scaleOfSheet(META.lights.sheet), h: META.sheets[META.lights.sheet].h * scaleOfSheet(META.lights.sheet) })
})

test("a building's tiers keep tier 1's size (it is placed by its tier-1 footprint)", () => {
  for (const [id, sheets] of Object.entries(META.buildings)) {
    const { w, h } = META.sheets[sheets[0]]
    for (const s of sheets) assert.deepEqual([META.sheets[s].w, META.sheets[s].h], [w, h], `${id}: ${s}`)
  }
})
