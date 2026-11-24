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

// sprites.json's `scale` is informational: the code draws each group at its own constant, so the listed scale must match it
import { BUILDING_SCALE } from '../plugins/campsite/shared/buildingPixels.ts'
import { DOG_SCALE } from '../plugins/campsite/shared/dog.ts'
import { ANIMAL_SCALE } from '../plugins/campsite/shared/animalPixels.ts'
import { HEART_SCALE, signBoxes } from '../plugins/campsite/shared/stage.ts'
import { HIKER_W as HIKER_DRAWN_W } from '../plugins/campsite/shared/layout.ts'
import { sheetRects } from '../plugins/campsite/shared/spriteData.ts'

test("each sheet's listed scale is the scale the code draws it at (BUILDING_SCALE, DOG_SCALE, ANIMAL_SCALE, HEART_SCALE, the hikers' and signs' 3×, else 1×)", () => {
  const signScale = (sign) => {
    const r = sheetRects(META.signs[sign].sheet)[0]
    return signBoxes(sign, '#000000')[0].w / r.w
  }
  const drawnAt = (name) => {
    if (name.startsWith('hikers/')) return HIKER_DRAWN_W / HIKER_W
    if (name.startsWith('dog/')) return DOG_SCALE
    if (name.startsWith('animals/')) return ANIMAL_SCALE
    if (name === 'ui/heart') return HEART_SCALE
    const sign = Object.keys(META.signs).find((s) => META.signs[s].sheet === name)
    if (sign) return signScale(sign)
    // Buildings and the noticeboard at BUILDING_SCALE; the fire rings, the bulb and the popover's icons (scaled to fit) at 1×
    if (name.startsWith('buildings/') && !name.startsWith('buildings/fire-ring-') && !name.startsWith('buildings/icons/') && name !== META.lights.sheet) return BUILDING_SCALE
    return 1
  }
  for (const [name, entry] of Object.entries(META.sheets)) assert.equal(entry.scale, drawnAt(name), name)
})

test("a building's tiers keep tier 1's size (it is placed by its tier-1 footprint)", () => {
  for (const [id, sheets] of Object.entries(META.buildings)) {
    const { w, h } = META.sheets[sheets[0]]
    for (const s of sheets) assert.deepEqual([META.sheets[s].w, META.sheets[s].h], [w, h], `${id}: ${s}`)
  }
})
