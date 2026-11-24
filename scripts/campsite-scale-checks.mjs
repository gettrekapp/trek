// scripts/campsite-scale-checks.mjs — what must hold on the campsite strip whatever each sheet's
// `scale` in sprites.json: nothing placed over anything it must clear, everything whole on the strip
// (and a swimmer on the lake). Up and down, art taller than the strip (112 px) allows simply runs off
// its top: what stands on the ground keeps its feet where the 1× art's are. campsiteScales.test.mjs runs it in a child process, once with today's
// sprites.json and once per set of bumped scales (its spriteMeta.gen.ts swapped for one made from
// them), since the shared modules read their sizes at load. Throws on the first broken rule.
import assert from 'node:assert/strict'
import { animalDrawn } from '../plugins/campsite/shared/animalPixels.ts'
import { boardSpot } from '../plugins/campsite/shared/board.ts'
import { buildingDrawn, fireRing } from '../plugins/campsite/shared/buildingPixels.ts'
import { placeBuildings } from '../plugins/campsite/shared/campEdges.ts'
import { FIRE_HALF, crossing, crossingAt, occupiedSpans, stillSpot } from '../plugins/campsite/shared/crossing.ts'
import { FIRE_EXTENT, HEARTH_HALF } from '../plugins/campsite/shared/fireSize.ts'
import { HIKER_W, LOG_W, TENT_W, campLayout } from '../plugins/campsite/shared/layout.ts'
import { cairnBox, flagSpots, flagBox, mountain, mountainRoom } from '../plugins/campsite/shared/mountain.ts'
import { backdropPieces, firePieces, logPiece, tentPiece } from '../plugins/campsite/shared/scenery.ts'
import { META } from '../plugins/campsite/shared/spriteMeta.gen.ts'
import { GROUND_Y, STAGE_H, glowBox } from '../plugins/campsite/shared/stage.ts'
import { flowers } from '../plugins/campsite/shared/touches.ts'
import { SPECIES } from '../plugins/campsite/shared/wildlife.ts'
import { PALETTES } from '../plugins/campsite/shared/world.ts'
import { SUMMIT } from '../plugins/campsite/shared/trails.ts'

let n = 0
const s = (worktreeId, over = {}) => ({ terminalId: `t${++n}`, label: 'Claude', provider: 'claude', status: 'working', decision: false, worktreeId, worktreeName: worktreeId, branch: worktreeId && `b/${worktreeId}`, ...over })
const meets = (a, b) => a.from < b.to && b.from < a.to
const built = (o = {}) => ({ lights: 1, fire: 3, garden: 0, lake: 0, cabins: 0, shed: 0, signpost: 0, tower: 0, ...o })
const ALL = built({ garden: 2, lake: 2, cabins: 3, shed: 2, signpost: 1, tower: 2 })
const crowd = [s('w1'), s('w1'), s('w2'), s(null), s('w1', { status: 'attention' }), s('w2', { decision: true }), s('w3', { status: 'attention' }), s('w3')]
const crowds = [[], crowd.slice(0, 3), crowd, [...crowd, ...Array.from({ length: 10 }, (_, i) => s(`x${i % 4}`))]]
const widths = [480, 700, 1000, 1400, 2000, 2400]

// The fire: its pieces within its reach, the rings centred on it; the glow centred too
for (const tier of [2, 3]) {
  const ring = fireRing(500, tier)
  const left = Math.min(...ring.map((b) => b.x))
  const right = Math.max(...ring.map((b) => b.x + b.w))
  assert.ok(500 - left <= FIRE_EXTENT && right - 500 <= FIRE_EXTENT, `ring ${tier} within the fire's reach`)
  assert.ok(Math.max(...ring.map((b) => b.y + b.h)) <= STAGE_H, `ring ${tier} on the strip`)
}
const fire = firePieces(500)
for (const p of [fire.hearth, ...fire.flames, ...fire.embers]) assert.ok(p.y + META.sheets[p.sheet].h * p.scale <= STAGE_H, `${p.sheet} on the strip`)
assert.ok(fire.hearth.x >= 500 - HEARTH_HALF && fire.hearth.x + META.sheets[fire.hearth.sheet].w * fire.hearth.scale <= 500 + HEARTH_HALF)
assert.ok(FIRE_HALF > FIRE_EXTENT)
const glow = glowBox(500)
assert.equal(glow.x + glow.w / 2, 500)
assert.ok(glow.w > 2 * FIRE_EXTENT)

// The tents and the log stand on the ground, whole on the strip
for (const p of [tentPiece(300, 'w'), logPiece(300)]) {
  const w = META.sheets[p.sheet].w * p.scale
  const h = META.sheets[p.sheet].h * p.scale
  assert.equal(p.x + w / 2, 300, `${p.sheet} centred on its spot`)
  const at = p.sheet === META.scenery.tent.sheet ? META.scenery.tent : META.scenery.log
  assert.equal(p.y + h, at.y + META.sheets[p.sheet].h, `${p.sheet} stands where its 1× art does`)
  assert.ok(p.y + h <= STAGE_H, `${p.sheet} on the strip: ${p.y}–${p.y + h}`)
}
assert.equal(TENT_W, META.sheets[META.scenery.tent.sheet].w * tentPiece(0, 'w').scale)
assert.equal(LOG_W, META.sheets[META.scenery.log.sheet].w * logPiece(0).scale)

// The backdrop: the ridge's and the ground's tiles cover the strip, their bottoms where the 1× art's are; the pines on the ground
for (const width of [100, 600, 1400]) {
  const pieces = backdropPieces(width, PALETTES.dusk)
  for (const at of [META.scenery.ridge, META.scenery.ground]) {
    const tiles = pieces.filter((p) => p.sheet === at.sheet)
    assert.ok(tiles.length > 0 && tiles[0].x <= 0, `${at.sheet} from the left edge`)
    const last = tiles[tiles.length - 1]
    assert.ok(last.x + META.sheets[at.sheet].w * last.scale >= width, `${at.sheet} to the right edge at ${width}`)
    for (const t of tiles) assert.equal(t.y + META.sheets[at.sheet].h * t.scale, at.y + META.sheets[at.sheet].h, `${at.sheet}'s bottom`)
  }
  for (const p of pieces.filter((x) => x.sheet.startsWith('scenery/pine-'))) assert.ok(p.y + META.sheets[p.sheet].h * p.scale <= GROUND_Y + 2, `${p.sheet} on the ground`)
}

// The mountain: the widest width that fits the room, its ledges and cairn inside its drawn box, its foot on the ground line
const narrowest = Math.min(...META.scenery.mountains.map(mountainRoom))
for (const room of [100, 200, 300, 360, 440, 600, 900, 1600]) {
  const m = mountain(600, room)
  const v = META.scenery.mountains.find((x) => x.sheet === m.sheet)
  const w = META.sheets[m.sheet].w * m.scale
  const h = META.sheets[m.sheet].h * m.scale
  if (room >= narrowest) assert.ok(mountainRoom(v) <= room, `${room}: ${m.sheet} needs ${mountainRoom(v)}`)
  assert.equal(m.y + h, v.y + META.sheets[m.sheet].h, `${room}: its foot where the 1× art's is`)
  assert.equal(m.x + w / 2, 600 + v.x + META.sheets[m.sheet].w / 2, `${room}: centred where the 1× art is`)
  for (const l of m.ledges) assert.ok(l.x >= m.x && l.x + l.w <= m.x + w + 0.001 && l.y >= m.y && l.y <= m.y + h, `${room}: ledge ${l.stage} inside`)
  const c = cairnBox(m)
  assert.ok(c.x >= m.x && c.x + c.w <= m.x + w && c.y + c.h <= m.y + h, `${room}: the cairn inside`)
  const trails = Array.from({ length: SUMMIT + 1 }, (_, i) => ({ worktreeId: `w${i}`, branch: `b${i}`, stage: i }))
  // A mountain taller than the strip runs off its top, its summit's flags with it
  if (m.y >= 0) for (const f of flagSpots(m, trails).flags) assert.ok(flagBox(f).y >= 0, `${room}: a flag on the strip`)
}

// The camp: buildings at the ends, hikers, tents, the log, the board and the flowers, none over another
for (const sessions of crowds) {
  for (const width of widths) {
    for (const b of [built(), ALL]) {
      const edges = placeBuildings(b, width, sessions)
      const placed = [...edges.left, ...edges.right]
      const at = `${width} px, ${sessions.length} sessions, ${placed.length} buildings`
      for (const p of placed) {
        assert.deepEqual([p.w, p.h], [buildingDrawn(p.id).w, buildingDrawn(p.id).h], `${at}: ${p.key} at its drawn size`)
        assert.ok(p.x >= 0 && p.x + p.w <= width && p.bottom <= STAGE_H, `${at}: ${p.key} on the strip`)
      }
      for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) assert.ok(!meets({ from: placed[i].x, to: placed[i].x + placed[i].w }, { from: placed[j].x, to: placed[j].x + placed[j].w }), `${at}: ${placed[i].key} and ${placed[j].key}`)
      const l = campLayout(sessions, width, edges.reserve)
      const out = l.hikers.filter((h) => h.place !== 'inside').sort((a, b) => a.x - b.x)
      const hikerSpans = out.map((h) => ({ from: h.x - HIKER_W / 2, to: h.x + HIKER_W / 2 }))
      for (const h of hikerSpans) assert.ok(h.from >= edges.reserve.left && h.to <= width - edges.reserve.right, `${at}: a hiker in the middle`)
      for (let i = 1; i < hikerSpans.length; i++) assert.ok(!meets(hikerSpans[i - 1], hikerSpans[i]), `${at}: hikers ${JSON.stringify([out[i - 1], out[i]])} overlap`)
      for (const h of out.filter((x) => x.place === 'fire')) assert.ok(Math.abs(h.x - l.fireX) - HIKER_W / 2 >= HEARTH_HALF, `${at}: a fire hiker over the hearth`)
      const camps = [...l.tents.map((t) => ({ from: t.x - TENT_W / 2, to: t.x + TENT_W / 2 })), ...(l.log ? [{ from: l.log.x - LOG_W / 2, to: l.log.x + LOG_W / 2 }] : [])]
      for (const c of camps) assert.ok(!meets(c, { from: l.fireX - FIRE_EXTENT, to: l.fireX + FIRE_EXTENT }), `${at}: a camp over the fire`)
      for (let i = 0; i < camps.length; i++) for (let j = i + 1; j < camps.length; j++) assert.ok(!meets(camps[i], camps[j]), `${at}: camps overlap`)
      const board = boardSpot(l, placed)
      if (board) {
        const span = { from: board.x, to: board.x + board.w }
        assert.ok(board.x >= 0 && board.x + board.w <= width, `${at}: the board on the strip`)
        for (const o of [...occupiedSpans(l, placed), ...hikerSpans]) assert.ok(!meets(span, o), `${at}: the board over ${JSON.stringify(o)}`)
      }
      const taken = [{ from: l.fireX - FIRE_EXTENT + 4, to: l.fireX + FIRE_EXTENT - 4 }, ...camps, ...hikerSpans]
      for (const f of flowers(l, edges)) {
        const span = { from: f.x, to: f.x + META.sheets[f.sheet].w * f.scale }
        assert.ok(span.from >= edges.reserve.left && span.to <= width - edges.reserve.right, `${at}: a flower in the middle`)
        for (const o of taken) assert.ok(!meets(span, o), `${at}: a flower ${JSON.stringify(span)} over ${JSON.stringify(o)}`)
        assert.ok(f.y + META.sheets[f.sheet].h * f.scale <= STAGE_H, `${at}: a flower on the strip`)
      }
      // A walker on the treeline: standing still (reduced motion) and at its pause, clear of every tent,
      // the log, the fire, a building and every hiker's drawn box, wherever a gap fits it (its button takes a click there)
      const occupied = occupiedSpans(l, placed)
      const blockers = [...occupied, ...hikerSpans, ...camps, ...placed.map((p) => ({ from: p.x, to: p.x + p.w }))]
      for (const sp of SPECIES.filter((x) => x.move === 'walker'))
        for (const dir of ['left', 'right'])
          for (const r of [0, 0.02, 0.5, 1]) {
            const w = animalDrawn(sp.id).w
            const spot = stillSpot(width, w, occupied, 0)
            const fits = spot !== null && blockers.every((o) => !meets({ from: spot - w / 2 + 0.5, to: spot + w / 2 - 0.5 }, o))
            if (!fits) continue
            const still = crossing(sp.id, dir, width, null, r, true, occupied)
            const walk = crossing(sp.id, dir, width, null, r, false, occupied)
            for (const [what, x] of [['still', still.fromX], ['pausing', crossingAt(walk, walk.pauseAt + 1).x]]) {
              const box = { from: x - w / 2 + 1, to: x + w / 2 - 1 }
              for (const o of blockers) assert.ok(!meets(box, o), `${at}: a ${what} ${sp.id} (${dir}, r ${r}) at ${x} over ${JSON.stringify(o)}`)
            }
          }
      // A swimmer whole on the lake
      const lake = placed.find((p) => p.id === 'lake')
      if (lake)
        for (const sp of SPECIES.filter((x) => x.move === 'swimmer'))
          for (const r of [0, 0.5, 1]) {
            const c = crossing(sp.id, 'left', width, { x: lake.x, w: lake.w }, r, false)
            const w = animalDrawn(sp.id).w
            if (w <= lake.w) assert.ok(c.fromX - w / 2 >= lake.x && c.fromX + w / 2 <= lake.x + lake.w, `${at}: ${sp.id} at ${r} off the lake`)
            else assert.equal(c.fromX, Math.round(lake.x + lake.w / 2))
          }
    }
  }
}

console.log('campsite scale checks: ok')
