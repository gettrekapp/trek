// scripts/campsiteScenery.test.mjs — the strip's scenery from its sprites (campsite pixel sprites,
// part 2; plugins/campsite/shared/scenery.ts): the palette's recolour map over the scenery's key
// colours, where the backdrop's pieces go for a width, and the tents, the log and the fire.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LOG_W, TENT_W } from '../plugins/campsite/shared/layout.ts'
import { backdropPieces, firePieces, inSky, logPiece, paletteMap, pineMap, tentPiece } from '../plugins/campsite/shared/scenery.ts'
import { META, cellsOf, sheetSize } from '../plugins/campsite/shared/spriteData.ts'
import { PALETTES, paletteAt } from '../plugins/campsite/shared/world.ts'

const K = META.scenery.keys
const KEY_FIELDS = { sky: 'sky', stars: 'stars', moon: 'moon', ridge: 'ridge', peak: 'peak', ledge: 'ledge', path: 'path', pine: 'pineLight', ground: 'ground', groundEdge: 'groundEdge', trail: 'trail' }

test("the scenery's keys: thirteen, all distinct (the palettes are free to change; the keys only name what each recolours)", () => {
  assert.equal(Object.keys(K).length, 13)
  assert.equal(new Set(Object.values(K)).size, 13)
})

test("paletteMap: in every palette each key to its palette colour, ridgeTop and peakTop to the ridge and the peak; winter sends them to snow", () => {
  for (const [name, p] of Object.entries(PALETTES)) {
    const map = paletteMap(p)
    for (const [key, field] of Object.entries(KEY_FIELDS)) assert.equal(map[K[key]], p[field], `${name}: ${key}`)
    assert.deepEqual([map[K.ridgeTop], map[K.peakTop]], [p.snow ?? p.ridge, p.snow ?? p.peak], name)
  }
  const winter = paletteAt('dusk', 'night', 0, 'winter')
  assert.ok(winter.snow)
  const w = paletteMap(winter)
  assert.deepEqual([w[K.ridgeTop], w[K.peakTop]], [winter.snow, winter.snow])
  assert.equal(w[K.ridge], winter.ridge)
})

test('the key colours are painted where they are recoloured: the ridge (and its snow line), the peak, the ground, the sky pieces, the pines', () => {
  const has = (sheet, c) => cellsOf(sheet).includes(c)
  assert.ok(has('scenery/ridge', K.ridge) && has('scenery/ridge', K.ridgeTop))
  for (const m of META.scenery.mountains) for (const k of ['peak', 'peakTop', 'ledge', 'path']) assert.ok(has(m.sheet, K[k]), `${m.sheet}: ${k}`)
  for (const k of ['ground', 'groundEdge', 'trail']) assert.ok(has('scenery/ground', K[k]), k)
  assert.ok(has('scenery/star', K.stars) && has('scenery/moon', K.moon) && has('scenery/moon-bite', K.sky))
  for (const p of META.scenery.pines) assert.deepEqual([...new Set(cellsOf(p.sheet).filter((c) => c !== null))], [K.pine], p.sheet)
})

test('pineMap: a light pine in pineLight, a dark one in pineDark, a rust one in autumn in pineRust (else its tone)', () => {
  const p = PALETTES.dusk
  assert.deepEqual(pineMap(p, 'light', false), { [K.pine]: p.pineLight })
  assert.deepEqual(pineMap(p, 'dark', false), { [K.pine]: p.pineDark })
  assert.deepEqual(pineMap(p, 'dark', true), { [K.pine]: p.pineDark }, 'no rust out of autumn')
  const autumn = paletteAt('dusk', 'night', 0, 'autumn')
  assert.ok(autumn.pineRust)
  assert.deepEqual(pineMap(autumn, 'light', true), { [K.pine]: autumn.pineRust })
  assert.deepEqual(pineMap(autumn, 'light', false), { [K.pine]: autumn.pineLight })
})

test('backdropPieces: the ridge and the ground tile [0, width) edge to edge; 16 pines; back to front; the stars, the moon and its bite in the sky', () => {
  // Around a tile's drawn width (its sheet's at its scale; the ground's 16 px and the ridge's 600 at 1×) and past it
  const tileW = (sheet) => sheetSize(sheet).w * (META.sheets[sheet].scale ?? 1)
  const ground = tileW('scenery/ground')
  const ridge = tileW('scenery/ridge')
  for (const width of [1, ground - 1, ground, ridge - 1, ridge, ridge + 1, 1000, 2400]) {
    const b = backdropPieces(width, PALETTES.dusk)
    for (const sheet of ['scenery/ridge', 'scenery/ground']) {
      const tiles = b.filter((p) => p.sheet === sheet)
      const w = tileW(sheet)
      assert.equal(tiles[0].x, 0, `${width}: ${sheet} from 0`)
      tiles.forEach((t, i) => i > 0 && assert.equal(t.x, tiles[i - 1].x + w, `${width}: ${sheet} without gaps`))
      assert.ok(tiles.at(-1).x < width && tiles.at(-1).x + w >= width, `${width}: ${sheet} to the end, no tile past it`)
    }
    assert.equal(b.filter((p) => p.sheet.startsWith('scenery/pine-')).length, 16)
  }
  const b = backdropPieces(1000, PALETTES.dusk)
  const order = ['scenery/star', 'scenery/moon', 'scenery/moon-bite', 'scenery/ridge', 'scenery/pine-', 'scenery/ground']
  const rank = (p) => order.findIndex((o) => p.sheet.startsWith(o))
  assert.deepEqual(b.map(rank), [...b.map(rank)].sort((x, y) => x - y), 'stars, moon, bite, ridge, pines, ground')
  assert.deepEqual(b.filter(inSky).map((p) => p.sheet), b.slice(0, 12).map((p) => p.sheet))
  assert.ok(b.slice(12).every((p) => !inSky(p)))
})

test('backdropPieces: no bite by day (a full disc), no stars where starAlpha is 0, the extra stars only at night, faded at dawn', () => {
  const day = backdropPieces(1000, PALETTES.day)
  assert.equal(PALETTES.day.bite, 0)
  assert.ok(!day.some((p) => p.sheet === META.scenery.moon.bite))
  assert.ok(!day.some((p) => p.sheet === META.scenery.star))
  assert.ok(day.some((p) => p.sheet === META.scenery.moon.sheet))
  assert.equal(backdropPieces(1000, PALETTES.dusk).filter((p) => p.sheet === META.scenery.star).length, 10)
  assert.equal(backdropPieces(1000, PALETTES.night).filter((p) => p.sheet === META.scenery.star).length, 22)
  const dawn = backdropPieces(1000, PALETTES.dawn).filter((p) => p.sheet === META.scenery.star)
  assert.ok(dawn.length === 10 && dawn.every((p) => p.alpha === PALETTES.dawn.starAlpha))
  // Halfway into the day: the bite faded, the stars too
  const half = backdropPieces(1000, paletteAt('dawn', 'day', 0.5, null))
  const bite = half.find((p) => p.sheet === META.scenery.moon.bite)
  assert.ok(bite && bite.alpha > 0 && bite.alpha < 1)
})

test("the tents, the log and the fire: TENT_W and LOG_W are their sheets' widths at their scales; each placed from its middle", () => {
  assert.equal(sheetSize(META.scenery.tent.sheet).w * (META.sheets[META.scenery.tent.sheet].scale ?? 1), TENT_W)
  assert.equal(sheetSize(META.scenery.log.sheet).w * (META.sheets[META.scenery.log.sheet].scale ?? 1), LOG_W)
  const t = tentPiece(300, 'wt-1')
  assert.equal(t.x + TENT_W / 2, 300)
  assert.deepEqual(Object.keys(t.map), [...META.tent.keys])
  assert.equal(logPiece(200).x + LOG_W / 2, 200)
  const f = firePieces(500)
  assert.equal(f.hearth.x + (sheetSize(f.hearth.sheet).w * f.hearth.scale) / 2, 500, 'the hearth centred on the fire')
  assert.deepEqual(firePieces(600).flames.map((p) => p.x - 100), f.flames.map((p) => p.x), 'it moves with the fire')
})
