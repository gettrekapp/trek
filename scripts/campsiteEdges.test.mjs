// scripts/campsiteEdges.test.mjs — the camp's buildings on the strip (campsite part 3a): their pixel
// art, the fire ring's tiers, the string lights, where buildings stand at the two ends, and the
// middle that campLayout gets.
import test from 'node:test'
import assert from 'node:assert/strict'
import { BUILDING_SIZE, BULB, buildingDrawn, buildingScale, LIGHTS_SAG, LIGHTS_Y, SIGNPOST_PLANK, artBottom, buildingArt, bulbAlpha, fireRing, iconArt, lightString } from '../plugins/campsite/shared/buildingPixels.ts'
import { CATALOG } from '../plugins/campsite/shared/catalog.ts'
import { MIDDLE_MIN, placeBuildings } from '../plugins/campsite/shared/campEdges.ts'
import { HIKER_W, LOG_W, TENT_W, campLayout } from '../plugins/campsite/shared/layout.ts'
import { firePieces } from '../plugins/campsite/shared/scenery.ts'
import { META, sheetSize } from '../plugins/campsite/shared/spriteData.ts'

/** Rects on a w×h grid → each cell's colour (null: clear), later rects over earlier */
const gridOf = (rects, w, h) => {
  const cells = Array.from({ length: h }, () => Array(w).fill(null))
  for (const r of rects) for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) cells[y][x] = r.fill
  return cells
}

const onGrid = (art) => art.rects.every((r) => r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= art.w && r.y + r.h <= art.h && /^#[0-9a-f]{6}$/.test(r.fill))

test('building art: cabins 46×34, the lake 90×10 (its dock at tier 2), the garden 26×14 (plot, then beds); every rect on its grid', () => {
  assert.deepEqual(BUILDING_SIZE, { cabins: { w: 46, h: 34 }, lake: { w: 90, h: 10 }, garden: { w: 26, h: 14 }, shed: { w: 30, h: 26 }, signpost: { w: 30, h: 28 }, tower: { w: 16, h: 34 } })
  for (const [id, tier] of [['cabins', 1], ['cabins', 3], ['lake', 1], ['lake', 2], ['garden', 1], ['garden', 2]]) {
    const art = buildingArt(id, tier)
    assert.deepEqual([art.w, art.h], [BUILDING_SIZE[id].w, BUILDING_SIZE[id].h], `${id} ${tier}`)
    assert.ok(onGrid(art), `${id} ${tier} stays on its grid`)
  }
  assert.ok(buildingArt('lake', 2).rects.length > buildingArt('lake', 1).rects.length, 'the dock adds planks')
  assert.notDeepEqual(buildingArt('garden', 2).rects, buildingArt('garden', 1).rects)
  // Each building at its sheets' scale (sprites.json); its footprint is tier 1's grid at that scale
  for (const id of Object.keys(BUILDING_SIZE)) {
    const scale = META.sheets[META.buildings[id][0]].scale ?? 1
    assert.equal(buildingScale(id), scale, id)
    assert.deepEqual(buildingDrawn(id), { w: BUILDING_SIZE[id].w * scale, h: BUILDING_SIZE[id].h * scale }, id)
    for (const tier of [1, 2, 3]) assert.equal(buildingArt(id, tier).scale, scale, `${id} ${tier}`)
  }
  assert.equal(artBottom('cabins'), 100)
  assert.equal(artBottom('garden'), 100)
  assert.equal(artBottom('lake'), 112)
})

test('icons: one for every building and tier, on their grids', () => {
  for (const b of CATALOG) {
    for (let tier = 1; tier <= b.tiers.length; tier++) {
      const art = iconArt(b.id, tier)
      assert.ok(onGrid(art), `${b.id} ${tier}`)
      assert.ok(art.w <= 46 && art.h <= 34)
    }
  }
  assert.notDeepEqual(iconArt('fire', 3).rects, iconArt('fire', 1).rects)
})

test("fire ring: nothing extra at tier 1, a ring around today's hearth at 2, a wider one at 3", () => {
  assert.deepEqual(fireRing(500, 1), [])
  const two = fireRing(500, 2)
  const three = fireRing(500, 3)
  assert.ok(two.length > 0 && three.length > two.length)
  const span = (bs) => [Math.min(...bs.map((b) => b.x)), Math.max(...bs.map((b) => b.x + b.w))]
  assert.ok(span(three)[0] < span(two)[0] && span(three)[1] > span(two)[1])
  const hearth = firePieces(500).hearth
  assert.ok(span(two)[0] < hearth.x && span(two)[1] > hearth.x + sheetSize(hearth.sheet).w, 'outside the hearth')
  assert.deepEqual(fireRing(600, 2).map((b) => b.x - 100), two.map((b) => b.x), 'it moves with the fire')
  // Its sheet at its scale (sprites.json) from the ring's spot
  const ring = META.scenery.fire.rings['2']
  const s = META.sheets[ring.sheet].scale ?? 1
  assert.deepEqual([Math.min(...two.map((b) => b.x)) >= 500 + ring.x, Math.max(...two.map((b) => b.x + b.w)) <= 500 + ring.x + META.sheets[ring.sheet].w * s], [true, true])
  assert.ok(two.every((b) => b.h === s), 'each row a cell tall at its scale')
})

test('string lights: a sagging wire between the ends, bulbs on it, twinkling in steps', () => {
  const s = lightString(100, 700)
  assert.ok(s.wire.length > 0 && s.bulbs.length > 0)
  for (const b of [...s.wire, ...s.bulbs]) {
    assert.ok(b.x >= 100 && b.x + b.w <= 702, `x ${b.x}`)
    assert.ok(b.y >= LIGHTS_Y && b.y + b.h <= LIGHTS_Y + LIGHTS_SAG + 3, `y ${b.y}`)
  }
  // A bulb is its sheet at its scale
  const bulb = META.sheets[META.lights.sheet]
  assert.deepEqual(BULB, { w: bulb.w * (bulb.scale ?? 1), h: bulb.h * (bulb.scale ?? 1) })
  assert.ok(s.bulbs.every((b) => b.w === BULB.w && b.h === BULB.h))
  assert.ok(s.wire.some((b) => b.y > LIGHTS_Y), 'it sags')
  assert.ok(s.wire.some((b) => b.y === LIGHTS_Y), 'between anchors')
  assert.deepEqual(lightString(100, 700), s)
  assert.deepEqual(lightString(300, 300), { wire: [], bulbs: [] })
  for (const t of [0, 400, 800, 1200, 1600]) assert.ok([1, 0.75, 0.45].includes(bulbAlpha(0, t)))
  assert.notEqual(bulbAlpha(0, 0), bulbAlpha(1, 0), 'neighbours out of step')
})

const built = (o = {}) => ({ lights: 0, fire: 1, garden: 0, lake: 0, cabins: 0, ...o })
const ALL = built({ lights: 1, fire: 3, garden: 2, lake: 2, cabins: 3 })
const NONE = { left: [], right: [], reserve: { left: 0, right: 0 } }
/** Each placed building's drawn size (a cabin 92×68 at 2×, the lake 180, the garden 52) */
const CABIN = buildingDrawn('cabins')
const LAKE_W = buildingDrawn('lake').w
const GARDEN_W = buildingDrawn('garden').w
/** The px an end keeps for buildings of these widths: an 8 px pad, 8 px gaps, 16 px clear before the middle */
const keeps = (...ws) => 8 + ws.reduce((a, b) => a + b, 0) + 8 * (ws.length - 1) + 16
const CABINS = (n) => keeps(...Array(n).fill(CABIN.w))
const SHED_SIZE = buildingDrawn('shed')
const POST = buildingDrawn('signpost')
const TOWER = buildingDrawn('tower')
/** The cabins kept at the left end, innermost last: only ever the outermost dropped first */
const innermostCabins = (keys) => {
  const cabins = keys.filter((k) => k.startsWith('cabin'))
  assert.deepEqual(cabins, ['cabin1', 'cabin2', 'cabin3'].slice(3 - cabins.length), `outermost first: ${keys}`)
  return cabins.length
}
/** The narrowest strip that holds ends keeping `left` and `right` px: each within a quarter, MIDDLE_MIN between */
const holds = (left, right) => Math.max(4 * left, 4 * right, left + right + MIDDLE_MIN)

test('placeBuildings: nothing at the ends, nothing placed, no reserve (the lights and the fire ring are not placed)', () => {
  assert.deepEqual(placeBuildings(built({ lights: 1, fire: 3 }), 1200), NONE)
  assert.deepEqual(placeBuildings(ALL, 0), NONE)
})

test('placeBuildings: cabins side by side from the left edge; the lake against the right edge, the garden inside it', () => {
  // Wide enough for all (1600 px at today's scales)
  const W = Math.max(1600, holds(CABINS(3), keeps(LAKE_W, GARDEN_W)))
  const e = placeBuildings(ALL, W)
  assert.deepEqual(e.left.map((p) => p.key), ['cabin1', 'cabin2', 'cabin3'])
  assert.deepEqual(e.left.map((p) => p.x), [8, 8 + CABIN.w + 8, 8 + 2 * (CABIN.w + 8)])
  assert.deepEqual(e.left.map((p) => [p.w, p.h, p.bottom]), Array(3).fill([CABIN.w, CABIN.h, 100]))
  assert.deepEqual(e.right.map((p) => p.id), ['lake', 'garden'])
  assert.equal(e.right[0].x + e.right[0].w, W - 8, 'the lake against the right edge')
  assert.equal(e.right[1].x + e.right[1].w, e.right[0].x - 8)
  assert.deepEqual(e.reserve, { left: CABINS(3), right: keeps(LAKE_W, GARDEN_W) })
  for (const p of [...e.left, ...e.right]) assert.equal(p.tier, ALL[p.id])
})

test('placeBuildings: each end within a quarter of the width, the outermost dropped first; the middle keeps its minimum', () => {
  // Just too narrow for three cabins in a quarter (1263 px today, where they need 316 of 315)
  const w3 = 4 * CABINS(3) - 1
  assert.ok(w3 >= holds(CABINS(2), keeps(LAKE_W, GARDEN_W)), 'two cabins, the lake and the garden fit')
  const e = placeBuildings(ALL, w3)
  assert.deepEqual(e.left.map((p) => p.key), ['cabin2', 'cabin3'], 'the outermost cabin goes')
  assert.deepEqual(e.left.map((p) => p.x), [8, 8 + CABIN.w + 8])
  assert.deepEqual(e.right.map((p) => p.id), ['lake', 'garden'])
  // Room for one cabin and the garden alone (672 px today): two cabins and the lake each need more than a quarter
  const w1 = holds(CABINS(1), keeps(GARDEN_W))
  assert.ok(4 * CABINS(2) > w1 && 4 * keeps(LAKE_W) > w1)
  const narrow = placeBuildings(ALL, w1)
  assert.deepEqual(narrow.left.map((p) => p.x), [8])
  assert.deepEqual(narrow.right.map((p) => p.id), ['garden'], 'the lake is outermost: dropped first')
  assert.equal(narrow.right[0].x + narrow.right[0].w, w1 - 8)
  // A px short of MIDDLE_MIN between a cabin and the garden (both within a quarter): the wider end gives way
  const tight = CABINS(1) + keeps(GARDEN_W) + MIDDLE_MIN - 1
  assert.ok(tight >= 4 * CABINS(1) && CABINS(1) > keeps(GARDEN_W))
  assert.deepEqual(placeBuildings(ALL, tight).left, [], 'the middle needs its 480 px: the wider end gives way')
  assert.deepEqual(placeBuildings(ALL, tight).right.map((p) => p.id), ['garden'])
  for (const w of [300, 500, 600, 700, 900, 1200, 1600, 2400]) {
    const x = placeBuildings(ALL, w)
    assert.ok(x.reserve.left <= w / 4 && x.reserve.right <= w / 4, `${w}: each end within a quarter`)
    assert.ok(w - x.reserve.left - x.reserve.right >= Math.min(w, MIDDLE_MIN), `${w}: the middle keeps ${MIDDLE_MIN}`)
  }
})

let n = 0
const s = (worktreeId, over = {}) => ({ terminalId: `e${++n}`, label: 'Claude', provider: 'claude', status: 'working', decision: false, worktreeId, worktreeName: worktreeId, branch: worktreeId && `b/${worktreeId}`, ...over })

test('campLayout with a reserve: the fire in the middle region, every tent, the log and every hiker inside it', () => {
  const sessions = [s('w1'), s('w1'), s('w2'), s('w3'), s(null), s('w4', { status: 'attention' })]
  const l = campLayout(sessions, 1200, { left: 300, right: 100 })
  assert.equal(l.fireX, 700)
  assert.equal(l.width, 1200)
  assert.equal(l.grouped, false)
  for (const t of l.tents) assert.ok(t.x - TENT_W / 2 >= 300 + 24 && t.x + TENT_W / 2 <= 1100 - 24, `tent at ${t.x}`)
  assert.ok(l.log && l.log.x - LOG_W / 2 >= 300 + 24, 'the log')
  for (const h of l.hikers) assert.ok(h.x - HIKER_W / 2 >= 300 && h.x + HIKER_W / 2 <= 1100, `hiker at ${h.x}`)
  assert.deepEqual(campLayout(sessions, 1200, { left: 0, right: 0 }), campLayout(sessions, 1200), 'no reserve: as before')
})

test("string lights: the wire's last piece stops at the right end", () => {
  for (const [l, r] of [[100, 700], [100, 701], [101, 700], [37.5, 812.25]]) {
    const { wire } = lightString(l, r)
    const last = wire[wire.length - 1]
    assert.ok(last.x + last.w <= r, `${l}–${r}: ends at ${last.x + last.w}`)
    assert.ok(last.w > 0)
    for (const b of wire) assert.ok(b.x >= l && b.x + b.w <= r)
  }
})

test('placeBuildings at the thresholds: the middle keeps MIDDLE_MIN; each end keeps to a quarter', () => {
  const one = built({ cabins: 1 })
  // One cabin keeps 8 + 92 + 16 = 116 px today: placed while 480 px are left between and it keeps to a quarter
  assert.equal(placeBuildings(one, holds(CABINS(1), 0)).left.length, 1)
  assert.equal(placeBuildings(one, holds(CABINS(1), 0) - 1).left.length, 0)
  // Three cabins keep 16 + 300 = 316 px today: all three from 4 × 316 wide, two below it
  const three = built({ cabins: 3 })
  assert.equal(placeBuildings(three, holds(CABINS(3), 0)).left.length, 3)
  assert.deepEqual(placeBuildings(three, holds(CABINS(3), 0) - 1).left.map((p) => p.key), ['cabin2', 'cabin3'])
  // The lake and the garden keep 8 + 180 + 8 + 52 + 16 = 264 px today
  const water = built({ lake: 2, garden: 2 })
  assert.equal(placeBuildings(water, holds(0, keeps(LAKE_W, GARDEN_W))).right.length, 2)
  assert.deepEqual(placeBuildings(water, holds(0, keeps(LAKE_W, GARDEN_W)) - 1).right.map((p) => p.id), ['garden'])
  // Too narrow a middle for both ends: the end keeping more gives way, outermost first. Two cabins
  // keep 216 px today, the lake 204: both while 480 px are left between (900 wide), a cabin fewer below
  // (where the quarters don't bind first)
  const pair = built({ cabins: 2, lake: 1 })
  const at = (w) => placeBuildings(pair, w)
  const both = CABINS(2) + keeps(LAKE_W) + MIDDLE_MIN
  if (both >= 4 * Math.max(CABINS(2), keeps(LAKE_W)) + 4) {
    assert.ok(CABINS(2) > keeps(LAKE_W))
    assert.deepEqual([at(both).left.length, at(both).right.length], [2, 1])
    assert.deepEqual(at(both - 1).left.map((p) => p.key), ['cabin2'], 'the left (216 > 204) drops its outermost cabin')
    assert.equal(at(both - 1).right.length, 1)
  }
  // (A tie, both ends keeping the same px, drops from the left; no two ends' sizes tie today)
})

test('placeBuildings: a sweep of widths keeps every building inside the strip, none overlapping', () => {
  for (const b of [ALL, built({ cabins: 2, garden: 1 }), built({ lake: 1 }), built({ cabins: 1, lake: 2 })]) {
    for (let w = 0; w <= 2600; w += 7) {
      const e = placeBuildings(b, w)
      const all = [...e.left, ...e.right].sort((x, y) => x.x - y.x)
      for (const p of all) assert.ok(p.x >= 0 && p.x + p.w <= w, `${w}: ${p.key} at ${p.x}`)
      for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].x + all[i - 1].w <= all[i].x, `${w}: ${all[i - 1].key} overlaps ${all[i].key}`)
      assert.ok(e.reserve.left + e.reserve.right <= w)
    }
  }
})

// The harness's "few" camp: two worktrees (api, web), two Global sessions on the log
const FEW = [
  s('api', { status: 'working' }),
  s('api', { status: 'attention' }),
  s('web', { status: 'done' }),
  s(null, { status: 'idle' }),
  s('web', { status: 'complete' }),
  s(null, { status: 'working', decision: true })
]

test('camps beat buildings: a building that would hide a camp (or group them) is dropped instead', () => {
  const bare = campLayout(FEW, 700)
  assert.equal(bare.moreTents, 0)
  assert.equal(bare.grouped, false)
  const e = placeBuildings(ALL, 700, FEW)
  const l = campLayout(FEW, 700, e.reserve)
  assert.equal(l.moreTents, 0, 'no camp hidden')
  assert.equal(l.grouped, false)
  assert.equal(l.moreWaiting, 0)
  assert.ok(e.left.length + e.right.length < placeBuildings(ALL, 700).left.length + placeBuildings(ALL, 700).right.length, 'buildings were dropped')
  // Wide enough for both: as many as with nobody at camp
  assert.deepEqual(placeBuildings(ALL, 1600, FEW), placeBuildings(ALL, 1600))
  // Crowded already: buildings never hide more than the bare strip does
  const crowd = Array.from({ length: 20 }, (_, i) => s(`wt${i % 6}`, { status: i % 5 === 0 ? 'attention' : 'working' }))
  for (const w of [700, 1000, 1200, 1600, 2400]) {
    const before = campLayout(crowd, w)
    const after = campLayout(crowd, w, placeBuildings(ALL, w, crowd).reserve)
    assert.ok(after.moreTents <= before.moreTents && after.moreWaiting <= before.moreWaiting && (!after.grouped || before.grouped), `${w}`)
  }
})

test('the gear shed (campsite part 3b): 30×26 on its grid, more at tier 2, standing on the tents\' line', () => {
  for (const tier of [1, 2]) {
    const art = buildingArt('shed', tier)
    assert.deepEqual([art.w, art.h], [30, 26])
    assert.ok(onGrid(art), `shed ${tier} stays on its grid`)
    assert.ok(onGrid(iconArt('shed', tier)))
  }
  assert.ok(buildingArt('shed', 2).rects.length > buildingArt('shed', 1).rects.length, 'tier 2 adds the sign, lantern, axe and skis')
  assert.equal(artBottom('shed'), 100)
})

const SHED = built({ lights: 1, fire: 3, garden: 2, lake: 2, cabins: 3, shed: 2 })

test('placeBuildings: the shed stands inside the cabins at the left end, and is the first building dropped there', () => {
  const W = Math.max(1600, holds(keeps(CABIN.w, CABIN.w, CABIN.w, SHED_SIZE.w), keeps(LAKE_W, GARDEN_W)))
  const wide = placeBuildings(SHED, W)
  assert.deepEqual(wide.left.map((p) => p.key), ['cabin1', 'cabin2', 'cabin3', 'shed'])
  assert.deepEqual(wide.left.map((p) => p.x), [0, 1, 2, 3].map((i) => 8 + i * (CABIN.w + 8)))
  assert.deepEqual([wide.left[3].w, wide.left[3].h, wide.left[3].bottom, wide.left[3].tier], [SHED_SIZE.w, SHED_SIZE.h, 100, 2])
  assert.equal(wide.reserve.left, keeps(CABIN.w, CABIN.w, CABIN.w, SHED_SIZE.w))
  // Just too narrow a quarter for the shed too: it goes, all three cabins stay; then the outermost cabin
  const noShed = built({ cabins: 3, shed: 2 })
  const w4 = 4 * keeps(CABIN.w, CABIN.w, CABIN.w, SHED_SIZE.w) - 1
  assert.ok(w4 >= holds(CABINS(3), 0))
  assert.deepEqual(placeBuildings(noShed, w4).left.map((p) => p.key), ['cabin1', 'cabin2', 'cabin3'], 'the shed goes, all three cabins stay')
  const w3 = 4 * CABINS(3) - 1
  assert.ok(w3 >= holds(CABINS(2), 0))
  assert.deepEqual(placeBuildings(noShed, w3).left.map((p) => p.key), ['cabin2', 'cabin3'], 'then the outermost cabin')
  assert.deepEqual(placeBuildings(built({ shed: 1 }), 1200).left.map((p) => [p.key, p.x]), [['shed', 8]], 'with no cabins the shed is at the edge')
  // Camps beat buildings: a crowded middle drops the shed before any cabin
  const sessions = Array.from({ length: 9 }, (_, i) => s(`c${i}`))
  const crowded = placeBuildings(SHED, 1600, sessions)
  const bare = campLayout(sessions, 1600)
  const now = campLayout(sessions, 1600, crowded.reserve)
  assert.ok(now.moreTents <= bare.moreTents && now.grouped === bare.grouped, 'every camp the bare strip shows')
  const keys = crowded.left.map((p) => p.key)
  if (innermostCabins(keys) < 3) assert.ok(!keys.includes('shed'), 'the shed went first, then the outermost cabin')
  assert.ok(keys.length < 4, 'something went')
})

test('the trail signpost: 30×28 on the tents\' line, its plank inside its grid; its icon is its art', () => {
  const art = buildingArt('signpost', 1)
  assert.deepEqual([art.w, art.h], [30, 28])
  assert.ok(onGrid(art))
  assert.ok(SIGNPOST_PLANK.x + SIGNPOST_PLANK.w <= art.w && SIGNPOST_PLANK.y + SIGNPOST_PLANK.h <= art.h)
  // The plank is one blank board: one colour over its whole box but its darker underside row
  const cells = gridOf(art.rects, art.w, art.h)
  const { x, y, w, h } = SIGNPOST_PLANK
  const board = new Set()
  for (let py = y; py < y + h - 1; py++) for (let px = x; px < x + w; px++) board.add(cells[py][px])
  assert.equal(board.size, 1, 'the plank is one blank board')
  const underside = new Set(cells[y + h - 1].slice(x, x + w))
  assert.equal(underside.size, 1, 'its underside one colour')
  assert.notEqual([...underside][0], [...board][0], 'its underside darker')
  assert.equal(artBottom('signpost'), 100)
  assert.deepEqual(iconArt('signpost', 1), art)
})

const POSTED = built({ lights: 1, fire: 3, garden: 2, lake: 2, cabins: 3, shed: 2, signpost: 1 })

test('placeBuildings: the signpost stands inside the garden at the right end, and is the first building dropped there', () => {
  const W = Math.max(1600, holds(keeps(CABIN.w, CABIN.w, CABIN.w, SHED_SIZE.w), keeps(LAKE_W, GARDEN_W, POST.w)))
  const wide = placeBuildings(POSTED, W)
  assert.deepEqual(wide.right.map((p) => p.key), ['lake', 'garden', 'signpost'])
  const [lake, garden, post] = wide.right
  assert.equal(post.x + post.w, garden.x - 8, 'inside the garden')
  assert.deepEqual([post.w, post.h, post.bottom, post.tier], [POST.w, POST.h, 100, 1])
  assert.equal(lake.x + lake.w, W - 8)
  assert.equal(wide.reserve.right, keeps(LAKE_W, GARDEN_W, POST.w))
  // Just too narrow a quarter for the signpost too: it goes, the lake and the garden stay
  const right = built({ garden: 2, lake: 2, signpost: 1 })
  const w3 = 4 * keeps(LAKE_W, GARDEN_W, POST.w) - 1
  assert.ok(w3 >= holds(0, keeps(LAKE_W, GARDEN_W)))
  assert.deepEqual(placeBuildings(right, w3).right.map((p) => p.key), ['lake', 'garden'], 'the signpost goes, the lake and garden stay')
  assert.deepEqual(placeBuildings(built({ signpost: 1 }), 1200).right.map((p) => [p.key, p.x]), [['signpost', 1200 - 8 - POST.w]], 'alone it stands against the edge')
  // Camps beat buildings: a crowded middle drops the signpost before the garden or the lake
  const sessions = Array.from({ length: 9 }, (_, i) => s(`p${i}`))
  const crowded = placeBuildings(POSTED, 1600, sessions)
  const bare = campLayout(sessions, 1600)
  const now = campLayout(sessions, 1600, crowded.reserve)
  assert.ok(now.moreTents <= bare.moreTents && now.grouped === bare.grouped, 'every camp the bare strip shows')
  const keys = crowded.right.map((p) => p.key)
  assert.ok([['lake', 'garden'], ['garden'], []].some((k) => JSON.stringify(k) === JSON.stringify(keys)), `the signpost went first, then the lake: ${keys}`)
})

test('the ranger tower: 16×34 on the tents\' line, on its grid; tier 2 adds the flag and the telescope; its icon is its art', () => {
  const one = buildingArt('tower', 1)
  const two = buildingArt('tower', 2)
  assert.deepEqual([one.w, one.h, two.w, two.h], [16, 34, 16, 34])
  assert.ok(onGrid(one) && onGrid(two))
  assert.ok(one.rects.every((r) => r.y >= 5), 'tier 1 leaves the flag\'s rows empty')
  assert.ok(two.rects.some((r) => r.y === 0), 'tier 2 flies a flag')
  assert.ok(two.rects.length > one.rects.length)
  assert.equal(artBottom('tower'), 100)
  assert.deepEqual(iconArt('tower', 2), two)
})

test('placeBuildings: the ranger tower stands at the left edge outside the cabins, and is the last building dropped on the left', () => {
  const all = built({ cabins: 3, shed: 2, tower: 1 })
  const C = CABIN.w
  const wide = placeBuildings(all, Math.max(1600, holds(keeps(TOWER.w, C, C, C, SHED_SIZE.w), 0)))
  assert.deepEqual(wide.left.slice(0, 4).map((p) => [p.key, p.x]), [['tower', 8], ['cabin1', 8 + TOWER.w + 8], ['cabin2', 8 + TOWER.w + 8 + C + 8], ['cabin3', 8 + TOWER.w + 8 + 2 * (C + 8)]])
  assert.deepEqual([wide.left[0].w, wide.left[0].h, wide.left[0].bottom, wide.left[0].tier], [TOWER.w, TOWER.h, 100, 1])
  // Each a px short of a quarter for one more: the shed, then cabins from the outermost go; the tower stays
  const short = (...ws) => 4 * keeps(TOWER.w, ...ws) - 1
  assert.deepEqual(placeBuildings(all, short(C, C, C)).left.map((p) => p.key), ['tower', 'cabin2', 'cabin3'], 'the shed, then the outermost cabin go, the tower stays')
  assert.deepEqual(placeBuildings(all, short(C, C)).left.map((p) => p.key), ['tower', 'cabin3'])
  assert.deepEqual(placeBuildings(all, short(C)).left.map((p) => p.key), ['tower'], 'every cabin goes before it')
  assert.deepEqual(placeBuildings(all, keeps(TOWER.w) + MIDDLE_MIN - 1).left.map((p) => p.key), [], 'the middle keeps MIDDLE_MIN: at last the tower goes too')
  assert.deepEqual(placeBuildings(built({ tower: 2 }), 1200).left.map((p) => [p.key, p.x, p.tier]), [['tower', 8, 2]], 'alone it stands against the edge')
})
