// scripts/campsiteWorldScene.test.mjs — the world on the strip (campsite part 3d-1), its pure half:
// the backdrop and the mountain recoloured by a palette (shared/scenery.ts), winter's snow caps,
// autumn's rusted pines, spring's flowers clear of everything that takes a click, the particle pool (its cap,
// its motion in place, its reduced-motion layout) and fog's bands.
import test from 'node:test'
import assert from 'node:assert/strict'
import { HIKER_W, LOG_W, TENT_W, campLayout } from '../plugins/campsite/shared/layout.ts'
import { mountain } from '../plugins/campsite/shared/mountain.ts'
import { backdropPieces, paletteMap } from '../plugins/campsite/shared/scenery.ts'
import { META, cellsOf, sheetSize } from '../plugins/campsite/shared/spriteData.ts'
import { GROUND_Y } from '../plugins/campsite/shared/stage.ts'
import { FOG_BANDS, PARTICLE_MAX, STILL_COUNT, flowers, fogWidth, fogX, newPool, particlesFor, seedPool, stepPool } from '../plugins/campsite/shared/touches.ts'
import { DUSK_WORLD, PALETTES, paletteAt } from '../plugins/campsite/shared/world.ts'

/** A piece's cells as drawn: its sheet's colours through its map */
const drawn = (piece) => cellsOf(piece.sheet).map((c) => (c === null ? null : Object.hasOwn(piece.map, c) ? piece.map[c] : c))
const colours = (piece) => new Set(drawn(piece).filter((c) => c !== null))
const of = (pieces, sheet) => pieces.filter((p) => p.sheet === sheet)

test("backdrop: at dusk the scenery's own colours; ten stars, a crescent (the bite in the sky's colour), no snow; pines light and dark", () => {
  const b = backdropPieces(1000, PALETTES.dusk)
  assert.deepEqual(of(b, 'scenery/star').map((p) => p.alpha), Array(10).fill(1))
  const [moon] = of(b, 'scenery/moon')
  const [bite] = of(b, 'scenery/moon-bite')
  assert.deepEqual([...colours(moon)], [PALETTES.dusk.moon])
  assert.deepEqual([...colours(bite)], [PALETTES.dusk.sky])
  assert.ok(b.indexOf(bite) > b.indexOf(moon), 'the bite over the disc')
  assert.ok(!of(b, 'scenery/ridge').some((p) => colours(p).has('#ffffff')))
  const pines = b.filter((p) => p.sheet.startsWith('scenery/pine-'))
  assert.deepEqual([...new Set(pines.flatMap((p) => [...colours(p)]))].sort(), ['#17141d', '#1e1a27'])
})

test('backdrop: by day no stars and a full disc; at night the extra stars; winter snow on the ridge\'s tops; autumn rusts the rust pines', () => {
  const day = paletteAt('day', 'dusk', 0, null)
  const dayB = backdropPieces(1000, day)
  assert.deepEqual([of(dayB, 'scenery/star').length, of(dayB, 'scenery/moon-bite').length], [0, 0])
  assert.deepEqual([...colours(of(dayB, 'scenery/ridge')[0])].sort(), [day.ridge])
  const night = backdropPieces(1000, paletteAt('night', 'dawn', 0, null))
  assert.equal(of(night, 'scenery/star').length, 22)
  const wp = paletteAt('dusk', 'night', 0, 'winter')
  const ridge = drawn(of(backdropPieces(1000, wp), 'scenery/ridge')[0])
  const { w } = sheetSize('scenery/ridge')
  const snowRows = new Set(ridge.flatMap((c, i) => (c === wp.snow ? [Math.floor(i / w)] : [])))
  assert.ok(snowRows.size > 0, 'snow on the ridge')
  assert.ok(Math.max(...snowRows) + 52 <= 65, 'only on its highest tops (above y 65)')
  const ap = paletteAt('dusk', 'night', 0, 'autumn')
  const autumn = backdropPieces(1000, ap).filter((p) => p.sheet.startsWith('scenery/pine-'))
  assert.deepEqual(autumn.map((p) => colours(p).has(ap.pineRust)), META.scenery.pines.map((p) => p.rust))
  assert.deepEqual(META.scenery.pines.map((p) => p.rust), META.scenery.pines.map((_, i) => i % 3 === 0), 'every third pine')
})

test('the mountain in a palette: dusk its own colours; winter snow on its top; by day the day\'s peak, ledges and path', () => {
  const m = mountain(600, 900)
  const look = (p) => ({ sheet: m.sheet, map: paletteMap(p) })
  const keys = META.scenery.keys
  const dusk = colours(look(PALETTES.dusk))
  assert.ok([PALETTES.dusk.peak, PALETTES.dusk.ledge, PALETTES.dusk.path].every((c) => dusk.has(c)))
  assert.ok(!dusk.has(keys.peakTop), 'its top in the peak colour')
  const wp = paletteAt('dusk', 'night', 0, 'winter')
  const winter = drawn(look(wp))
  const { w } = sheetSize(m.sheet)
  const snowRows = new Set(winter.flatMap((c, i) => (c === wp.snow ? [Math.floor(i / w)] : [])))
  assert.ok(snowRows.size > 0 && Math.max(...snowRows) + m.y <= 12, 'snow on its top only (down to y 12)')
  const day = colours(look(PALETTES.day))
  assert.deepEqual([...day].sort(), [PALETTES.day.peak, PALETTES.day.ledge, PALETTES.day.path].sort())
})

let n = 0
const s = (worktreeId, over = {}) => ({ terminalId: `t${++n}`, label: 'Claude', provider: 'claude', status: 'working', decision: false, worktreeId, worktreeName: worktreeId, branch: worktreeId && `b/${worktreeId}`, ...over })

test("flowers: on the ground line between the buildings, never over a tent, the log, a hiker or the fire; at most 40", () => {
  const layout = campLayout([s('w1'), s('w2'), s(null), s('w1', { status: 'attention' })], 1400, { left: 200, right: 150 })
  const edges = { reserve: { left: 200, right: 150 } }
  const fl = flowers(layout, edges)
  assert.ok(fl.length > 0)
  assert.ok(fl.length <= 40)
  const boxes = fl.map((f) => ({ x: f.x, y: f.y, ...sheetSize(f.sheet) }))
  const spans = [[layout.fireX - 34, layout.fireX + 34], ...layout.tents.map((t) => [t.x - TENT_W / 2, t.x + TENT_W / 2]), [layout.log.x - LOG_W / 2, layout.log.x + LOG_W / 2], ...layout.hikers.map((h) => [h.x - HIKER_W / 2, h.x + HIKER_W / 2])]
  for (const b of boxes) {
    assert.ok(b.x >= 200 && b.x + b.w <= 1400 - 150, `inside the middle: ${b.x}`)
    assert.ok(b.y + b.h <= GROUND_Y + 2 && b.y >= GROUND_Y - 5)
    for (const [a, z] of spans) assert.ok(b.x + b.w <= a || b.x >= z, `${b.x} clear of ${a}–${z}`)
  }
  assert.deepEqual(flowers(campLayout([], 0), { reserve: { left: 0, right: 0 } }), [])
})

test('flowers: every third tall, the blooms in turn, the odd ones mirrored a pixel left; stems on the ground line', () => {
  const f = META.scenery.flowers
  const fl = flowers(campLayout([], 2000), { reserve: { left: 0, right: 0 } })
  assert.ok(fl.length > 10)
  for (const x of fl) {
    const { h } = sheetSize(x.sheet)
    assert.equal(x.y + h, GROUND_Y + 2, 'its stem down to the ground')
    assert.deepEqual(Object.keys(x.map), [f.bloomKey])
    assert.ok(f.blooms.includes(x.map[f.bloomKey]))
  }
  // The stem in column 0, so a mirrored flower's stem is its right column: a pixel right of its box's left
  const stems = fl.map((x) => (x.mirrored ? x.x + 1 : x.x))
  assert.ok(stems.every((x, i) => i === 0 || x > stems[i - 1]))
  assert.ok(fl.some((x) => x.mirrored) && fl.some((x) => !x.mirrored))
  assert.ok(fl.some((x) => x.sheet === f.tall) && fl.some((x) => x.sheet === f.short))
})

test('particlesFor: the weather first (rain, heavy snow), then the season (light snow, leaves, fireflies at dusk and night); fog and a plain day none', () => {
  assert.deepEqual(particlesFor({ ...DUSK_WORLD, weather: 'rain', season: 'autumn' }), { kind: 'rain', count: 60 })
  assert.deepEqual(particlesFor({ ...DUSK_WORLD, weather: 'snow', season: 'winter' }), { kind: 'snow', count: 48 })
  assert.deepEqual(particlesFor({ ...DUSK_WORLD, season: 'winter' }), { kind: 'snow', count: 18 })
  assert.deepEqual(particlesFor({ ...DUSK_WORLD, season: 'autumn' }), { kind: 'leaf', count: 10 })
  assert.deepEqual(particlesFor({ ...DUSK_WORLD, season: 'summer' }), { kind: 'firefly', count: 14 })
  assert.deepEqual(particlesFor({ ...DUSK_WORLD, phase: 'night', season: 'summer' }), { kind: 'firefly', count: 14 })
  assert.equal(particlesFor({ ...DUSK_WORLD, phase: 'day', season: 'summer' }), null)
  assert.equal(particlesFor({ ...DUSK_WORLD, weather: 'fog' }), null)
  assert.equal(particlesFor({ ...DUSK_WORLD, season: 'spring' }), null)
  assert.equal(particlesFor(DUSK_WORLD), null)
})

/** A seeded random: the same numbers every run */
const seeded = (seed = 1) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646

test('the pool: PARTICLE_MAX particles made once; never more on than that; moved in place, and wrapped back above the strip past the ground', () => {
  assert.equal(PARTICLE_MAX, 60)
  const pool = newPool()
  assert.equal(pool.length, 60)
  seedPool(pool, 'rain', 500, 1000, seeded(), false)
  assert.equal(pool.filter((p) => p.on).length, 60)
  seedPool(pool, 'snow', 18, 1000, seeded(), false)
  assert.equal(pool.filter((p) => p.on).length, 18)
  const objects = [...pool]
  const before = pool.map((p) => p.y)
  stepPool(pool, 'snow', 50, 1000, 1000, seeded(2))
  assert.ok(pool.every((p, i) => p === objects[i]), 'the same objects')
  assert.ok(pool.every((p, i) => !p.on || p.y > before[i] || p.y < 0), 'snow falls (or starts again above the strip)')
  assert.ok(pool.every((p, i) => p.on || p.y === before[i]), 'the off ones are left alone')
  seedPool(pool, 'rain', 60, 1000, seeded(), false)
  for (let i = 0; i < 100; i++) stepPool(pool, 'rain', 1000, i * 1000, 1000, seeded(i + 3))
  for (const p of pool) assert.ok(p.y <= GROUND_Y + 2 && p.x >= -8 && p.x <= 1008, `${p.x}, ${p.y}`)
})

test('the pool under reduced motion: a few of each kind, at fixed places (whatever the random numbers); fireflies stay low', () => {
  for (const kind of ['rain', 'snow', 'leaf', 'firefly']) {
    const a = newPool()
    const b = newPool()
    seedPool(a, kind, 60, 1000, seeded(1), true)
    seedPool(b, kind, 60, 1000, seeded(99), true)
    assert.equal(a.filter((p) => p.on).length, STILL_COUNT[kind])
    assert.deepEqual(a, b)
  }
  const flies = newPool()
  seedPool(flies, 'firefly', 14, 1000, seeded(), true)
  assert.ok(flies.filter((p) => p.on).every((p) => p.y >= 56 && p.y <= GROUND_Y - 4))
})

test("fog: three bands low over the camp, two copies each half a run apart, drifting within [-width, strip); still under reduced motion", () => {
  assert.equal(FOG_BANDS.length, 3)
  for (const band of FOG_BANDS) assert.ok(band.y >= 50 && band.y + band.h <= GROUND_Y + 6 && band.alpha <= 0.25)
  const w = fogWidth(1000)
  assert.equal(w, 800)
  for (const band of FOG_BANDS) {
    for (const t of [0, 5000, 123_456, 9e6]) {
      for (const copy of [0, 1]) {
        const x = fogX(band, copy, 1000, t, false)
        assert.ok(x >= -w && x < 1000, `${x}`)
      }
    }
    assert.equal(fogX(band, 0, 1000, 0, true), fogX(band, 0, 1000, 9e6, true))
    assert.notEqual(fogX(band, 0, 1000, 0, false), fogX(band, 0, 1000, 60_000, false))
  }
})
