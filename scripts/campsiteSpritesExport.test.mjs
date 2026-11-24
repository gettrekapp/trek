// scripts/campsiteSpritesExport.test.mjs — the campsite sprite exporter's modules (pixel sprites part 1):
// grids and PNGs, and that the exported layers recompose into today's art. Deleted with the exporter
// in part 2.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPng, writePng } from './campsite-sprites/png.mjs'
import { fillPolygon, grid, paint, recolor, rectsGrid, sameGrid, strip, toRgba } from './campsite-sprites/raster.mjs'

test('paint clips to the grid, lowercases, and later rects win', () => {
  const g = paint(grid(3, 2), [{ x: -1, y: 0, w: 3, h: 1, fill: '#AABBCC' }, { x: 1, y: 0, w: 5, h: 2, fill: '#000001' }])
  assert.deepEqual(g.cells, ['#aabbcc', '#000001', '#000001', null, '#000001', '#000001'])
})

test('fillPolygon fills the cells whose middles are inside', () => {
  const g = grid(4, 4)
  fillPolygon(g, [0, 0, 4, 0, 0, 4], '#ff0000')
  const row = (y) => g.cells.slice(y * 4, y * 4 + 4).map((c) => (c ? 1 : 0)).join('')
  assert.deepEqual([0, 1, 2, 3].map(row), ['1110', '1100', '1000', '0000'])
})

test('fillPolygon offsets: the grid\'s cell (0,0) is world (ox, oy)', () => {
  const g = grid(2, 1)
  fillPolygon(g, [10, 0, 11, 0, 11, 1, 10, 1], '#00ff00', 10, 0)
  assert.deepEqual(g.cells, ['#00ff00', null])
})

test('strip lays frames side by side; recolor maps; sameGrid compares', () => {
  const a = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 2, 1)
  const b = rectsGrid([{ x: 1, y: 0, w: 1, h: 1, fill: '#222222' }], 2, 1)
  const s = strip([a, b])
  assert.equal(s.w, 4)
  assert.deepEqual(s.cells, ['#111111', null, null, '#222222'])
  assert.ok(sameGrid(recolor(a, { '#111111': '#222222' }), rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#222222' }], 2, 1)))
  assert.ok(!sameGrid(a, b))
})

test('a PNG round-trips its cells, empty cells fully clear', () => {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-png-'))
  try {
    const g = rectsGrid([{ x: 1, y: 0, w: 1, h: 2, fill: '#c94f3d' }], 3, 2)
    writePng(join(dir, 'a', 'b.png'), g.w, g.h, toRgba(g))
    const back = readPng(join(dir, 'a', 'b.png'))
    assert.equal(back.width, 3)
    assert.equal(back.height, 2)
    assert.deepEqual([...back.data.subarray(4, 8)], [0xc9, 0x4f, 0x3d, 255])
    assert.deepEqual([...back.data.subarray(0, 4)], [0, 0, 0, 0])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import { DROP, KEYS, hikerPart } from './campsite-sprites/hikerLayers.mjs'
import { GEARS, sweepHikers } from './campsite-sprites/hikerSweep.mjs'
import { composeHiker, gridRects } from '../plugins/campsite/shared/sprites.ts'
import { FRAMES, POSES } from '../plugins/campsite/shared/pixels.ts'
import { HATS } from '../plugins/campsite/shared/hiker.ts'

test('hiker layers: the key colours are distinct, and the drop table is the code\'s', () => {
  assert.equal(new Set(Object.values(KEYS)).size, Object.keys(KEYS).length)
  assert.deepEqual(DROP, { sit: 2, tent: 1, fire: 1, think: 2 })
})

test('hiker layers: the sheets there are, their frames', () => {
  const { sheets } = hikerPart()
  const byName = new Map(sheets.map((s) => [s.name, s]))
  for (const pose of POSES) if (pose !== 'sleep') assert.equal(byName.get(`hikers/body/${pose}`).frames.length, FRAMES[pose], pose)
  assert.equal(byName.get('hikers/sleep').frames.length, 2)
  for (const hat of HATS) assert.ok(byName.has(`hikers/hats/${hat}`), hat)
  for (const n of [1, 2, 3]) for (const k of ['hat', 'tool']) assert.ok(byName.has(`hikers/kit/${k}-${n}`))
  for (const g of GEARS) assert.equal(byName.get(`hikers/held/${g}`).frames.length, 3)
  for (const name of ['hikers/pack', 'hikers/kit/pack', 'hikers/beard']) assert.ok(byName.has(name), name)
  // Props drawn over a hat today: chop's axe and the radio's antenna; cheer's smile over a beard
  for (const pose of ['chop', 'radio', 'cheer']) assert.ok(byName.has(`hikers/front/${pose}`), pose)
  for (const s of sheets) assert.equal(s.scale, 3, s.name)
})

test('hiker layers recompose into every hiker the code draws', () => {
  const { sheets, meta } = hikerPart()
  const byName = new Map(sheets.map((s) => [s.name, s.frames]))
  const get = (name, frame) => {
    const frames = byName.get(name)
    return frames ? frames[frame % frames.length].cells : null
  }
  const n = sweepHikers((look, pose, f, gear) => gridRects(composeHiker(get, meta.hiker, look, pose, f, gear), 12, 16))
  assert.ok(n > 100_000, `${n} hikers checked`)
})

/** A get() over the real hiker sheets, with some sheets' first frame replaced by cells */
function hikerSource(over = {}) {
  const byName = new Map(hikerPart().sheets.map((s) => [s.name, s.frames]))
  return (name, frame) => {
    if (Object.hasOwn(over, name)) return over[name]
    const frames = byName.get(name)
    return frames ? frames[frame % frames.length].cells : null
  }
}
const plainLook = { jacket: KEYS.jacket, hat: 'cap', hatColor: KEYS.hatColor, hair: KEYS.hair, skin: KEYS.skin, beard: false, pack: KEYS.pack, gear: 'pole', pants: KEYS.pants }

test('composeHiker: the front sheet is a mask, drawing the body\'s cell, never its own colour', () => {
  const { meta } = hikerPart()
  const base = hikerSource()
  // chop's front: a cell where the body draws over the hat; give it a stale colour
  const front = [...base('hikers/front/chop', 0)]
  const i = front.findIndex((c) => c !== null)
  assert.ok(i >= 0)
  const body = base('hikers/body/chop', 0)
  assert.notEqual(body[i], null)
  front[i] = '#123456'
  const look = { ...plainLook, jacket: '#a1b2c3' }
  const want = composeHiker(base, meta.hiker, look, 'chop', 0)
  const got = composeHiker(hikerSource({ 'hikers/front/chop': front }), meta.hiker, look, 'chop', 0)
  assert.deepEqual(got, want)
  assert.ok(!got.includes('#123456'))
  // A mask cell where the body has none draws nothing over the overlay
  const empty = new Array(12 * 16).fill(null)
  const bare = [...empty]
  const hat = base('hikers/hats/cap', 0)
  const j = hat.findIndex((c, k) => c !== null && body[k] === null)
  bare[j] = '#123456'
  const withMask = composeHiker(hikerSource({ 'hikers/front/chop': bare }), meta.hiker, look, 'chop', 0)
  assert.equal(withMask[j], look.hatColor)
})

test('composeHiker: refuses a sheet that is not 12×16; the cap key maps only in the sleeper', () => {
  const { meta } = hikerPart()
  assert.throws(() => composeHiker(hikerSource({ 'hikers/body/stand': new Array(12 * 15).fill(null) }), meta.hiker, plainLook, 'stand', 0), /sprite hikers\/body\/stand has 180 cells, not 12×16/)
  assert.throws(() => composeHiker(hikerSource({ 'hikers/front/chop': [null] }), meta.hiker, plainLook, 'chop', 0), /sprite hikers\/front\/chop/)
  // A plum (cap key) pixel a user paints on a hat stays plum standing; the sleeper's cap is recoloured
  const hat = [...hikerSource()('hikers/hats/cap', 0)]
  const k = hat.findIndex((c) => c !== null)
  hat[k] = KEYS.cap
  const look = { ...plainLook, hatColor: '#0f0f0f' }
  assert.equal(composeHiker(hikerSource({ 'hikers/hats/cap': hat }), meta.hiker, look, 'stand', 0)[k], KEYS.cap)
  const sleep = composeHiker(hikerSource(), meta.hiker, look, 'sleep', 0)
  assert.ok(sleep.includes('#0f0f0f') && !sleep.includes(KEYS.cap))
})

import { artPart } from './campsite-sprites/art.mjs'
import { BUILDING_IDS, building } from '../plugins/campsite/shared/catalog.ts'
import { TENT_COLORS, tentColors } from '../plugins/campsite/shared/layout.ts'
import { ANIMAL_IDS } from '../plugins/campsite/shared/animalPixels.ts'
import { DOG_POSES } from '../plugins/campsite/shared/dog.ts'
import { SIGN_GLYPHS } from '../plugins/campsite/shared/pose.ts'

test('art: every dog pose and species has two frames; buildings and icons map every tier to a sheet', () => {
  const { sheets, meta } = artPart()
  const byName = new Map(sheets.map((s) => [s.name, s]))
  for (const pose of DOG_POSES) assert.equal(byName.get(`dog/${pose}`).frames.length, 2)
  for (const id of ANIMAL_IDS) assert.equal(byName.get(`animals/${id}`).frames.length, 2)
  for (const id of ['cabins', 'lake', 'garden', 'shed', 'signpost', 'tower']) {
    assert.equal(meta.buildings[id].length, building(id).tiers.length, id)
    for (const name of meta.buildings[id]) assert.ok(byName.has(name), name)
  }
  for (const id of BUILDING_IDS) for (const name of meta.icons[id]) assert.ok(byName.has(name), name)
  // All three cabin tiers draw alike: one sheet; the cabins' icon is that sheet too
  assert.deepEqual(meta.buildings.cabins, ['buildings/cabins-1', 'buildings/cabins-1', 'buildings/cabins-1'])
  assert.equal(meta.icons.cabins[0], 'buildings/cabins-1')
  for (const name of ['buildings/board', 'buildings/board-unread', 'buildings/bulb', 'trails/flag', 'trails/flag-planted', 'ui/heart']) assert.ok(byName.has(name), name)
  for (let n = 1; n <= 6; n++) assert.ok(byName.has(`trails/cairn-${n}`))
})

test('art: flags are in the tent key colours; signs are a key board with the glyph inside', () => {
  const { sheets, meta } = artPart()
  const byName = new Map(sheets.map((s) => [s.name, s]))
  const colors = new Set(byName.get('trails/flag').frames[0].cells.filter(Boolean))
  assert.ok(colors.has(TENT_COLORS[0][0]) && colors.has(TENT_COLORS[0][1]))
  assert.ok(!colors.has(tentColors('flag')[0]) || tentColors('flag')[0] === TENT_COLORS[0][0])
  for (const sign of ['attention', 'decision']) {
    const g = byName.get(meta.signs[sign].sheet).frames[0]
    assert.equal(g.w, 5)
    assert.equal(g.h, 7)
    const glyph = g.cells.flatMap((c, i) => (c === '#111113' ? [[(i % 5) - 1, Math.floor(i / 5) - 1]] : []))
    assert.deepEqual(glyph.sort(), SIGN_GLYPHS[sign].map((p) => [...p]).sort())
  }
  assert.deepEqual(meta.lights.colors, ['#ffd27a', '#ff8a5c', '#9fd3ff', '#b8f28a'])
})

import { MOUNTAINS, PINE_SIZES, RIDGE_TILE, SCENERY_KEYS, sceneryPart } from './campsite-sprites/scenery.mjs'
import { PEAK_HALF, mountain } from '../plugins/campsite/shared/mountain.ts'
import { fireRing } from '../plugins/campsite/shared/buildingPixels.ts'
import { FEET_Y, GROUND_Y, PINES, STAGE_H, fireParts } from '../plugins/campsite/shared/stage.ts'
import { PALETTES } from '../plugins/campsite/shared/world.ts'

const FIRE_AT = 500
/** A placed piece's cells drawn onto a strip-sized grid at the anchor ax */
function onStrip(byName, placed, ax, w = 1000) {
  const g = grid(w, STAGE_H)
  const s = byName.get(placed.sheet).frames[0]
  s.cells.forEach((c, i) => {
    if (c !== null) g.cells[(placed.y + Math.floor(i / s.w)) * w + ax + placed.x + (i % s.w)] = c
  })
  return g
}

test('scenery: the hearth, flames, embers and rings sit where fireParts and fireRing put them', () => {
  const { sheets, meta } = sceneryPart()
  const byName = new Map(sheets.map((s) => [s.name, s]))
  const fp = fireParts(FIRE_AT)
  const f = meta.scenery.fire
  assert.ok(sameGrid(onStrip(byName, f.hearth, FIRE_AT), rectsGrid(fp.hearth, 1000, STAGE_H)))
  fp.flames.forEach((b, i) => assert.ok(sameGrid(onStrip(byName, f.flames[i], FIRE_AT), rectsGrid([b], 1000, STAGE_H)), `flame ${i}`))
  fp.embers.forEach((b, i) => assert.ok(sameGrid(onStrip(byName, f.embers[i], FIRE_AT), rectsGrid([b], 1000, STAGE_H)), `ember ${i}`))
  for (const tier of [2, 3]) assert.ok(sameGrid(onStrip(byName, f.rings[tier], FIRE_AT), rectsGrid(fireRing(FIRE_AT, tier), 1000, STAGE_H)), `ring ${tier}`)
})

test('scenery: each mountain width carries mountain()\'s ledges and cairn at its room', () => {
  const { meta } = sceneryPart()
  assert.equal(meta.scenery.mountains.length, MOUNTAINS.length)
  for (const v of meta.scenery.mountains) {
    const m = mountain(FIRE_AT, v.room)
    assert.equal(v.room, Math.round(v.scale * (2 * PEAK_HALF + 40)))
    assert.deepEqual(v.ledges, m.ledges.map((l) => ({ stage: l.stage, x: l.x - FIRE_AT, y: l.y, w: l.w, holds: l.holds })))
    assert.deepEqual(v.cairn, { x: m.cairn.x - FIRE_AT, y: m.cairn.y })
  }
})

test('scenery: the ridge tile repeats seamlessly; pines come in PINE_SIZES; keys and palettes', () => {
  const { sheets, meta } = sceneryPart()
  const byName = new Map(sheets.map((s) => [s.name, s]))
  const ridge = byName.get('scenery/ridge').frames[0]
  assert.equal(ridge.w, RIDGE_TILE)
  for (let y = 0; y < ridge.h; y++) assert.equal(!!ridge.cells[y * ridge.w], !!ridge.cells[y * ridge.w + ridge.w - 1], `row ${y}`)
  assert.ok(ridge.cells.includes(SCENERY_KEYS.ridgeTop) && ridge.cells.includes(PALETTES.dusk.ridge))
  assert.equal(meta.scenery.pines.length, PINES.length)
  for (const p of meta.scenery.pines) {
    assert.ok(PINE_SIZES.some((h) => p.sheet === `scenery/pine-${h}`), p.sheet)
    assert.equal(p.y + byName.get(p.sheet).frames[0].h, GROUND_Y)
  }
  assert.equal(meta.scenery.ground.y, GROUND_Y)
  assert.equal(byName.get(meta.scenery.ground.sheet).frames[0].h, STAGE_H - GROUND_Y)
  assert.deepEqual(meta.palettes, PALETTES)
  const tent = byName.get('scenery/tent').frames[0]
  assert.ok(tent.cells.includes(TENT_COLORS[0][0]) && tent.cells.includes(TENT_COLORS[0][1]) && tent.cells.includes('#1f160b'))
  assert.equal(meta.scenery.tent.y + tent.h, STAGE_H - 12)
  for (const kind of ['rain', 'snow', 'leaf', 'firefly']) assert.ok(byName.has(meta.scenery.particles[kind]), kind)
  assert.ok(byName.has(meta.scenery.moon.sheet) && byName.has(meta.scenery.moon.bite))
  assert.equal(meta.scenery.log.y, FEET_Y - 6)
})
