// scripts/campsite-sprites/scenery.mjs — the strip's scenery as sheets (campsite pixel sprites, part 1):
// what code draws as shapes today, rasterized crisp at 1× in the dusk palette (each colour a key the
// world's palette recolours), and where each piece goes (sprites.json's `scenery`). The ridge becomes
// a 600 px tile that repeats (its ends evened to match), the 16 pines use 4 heights, and the mountain
// comes in 4 widths (down to mountain()'s narrowest), each with its ledges and cairn; spring's flowers
// are a short and a tall sheet, the bloom in a key colour.
import { fireRing } from '../../plugins/campsite/shared/buildingPixels.ts'
import { LOG_W, TENT_COLORS, TENT_W, tentColors } from '../../plugins/campsite/shared/layout.ts'
import { PEAK_HALF, PEAK_SNOW_Y, mountain } from '../../plugins/campsite/shared/mountain.ts'
import { GROUND_Y, MORE_STARS, PINE, PINES, RIDGE, RIDGE_H, RIDGE_SNOW_Y, STAGE_H, STARS, fireParts, logBox, tentShapes } from '../../plugins/campsite/shared/stage.ts'
import { BLOOMS, PARTICLE_LOOK, STEM } from '../../plugins/campsite/shared/touches.ts'
import { PALETTES } from '../../plugins/campsite/shared/world.ts'
import { bounds, fillPolygon, grid, paint } from './raster.mjs'

const DUSK = PALETTES.dusk
/** Above the snow line: the ridge's and the peak's colour, except in winter */
export const SCENERY_KEYS = { ridgeTop: '#2b2436', peakTop: '#352c47' }
export const RIDGE_TILE = 600
export const PINE_SIZES = [30, 37, 44, 50]
/** [label, scale]: mountain-l at full size, then narrower windows', down to mountain()'s least scale (0.3) */
export const MOUNTAINS = [
  ['l', 1],
  ['m', 0.7],
  ['s', 0.45],
  ['xs', 0.3]
]
const FIRE = 1000
const TENT_ID = 'tent'

/** Cells of colour `from` whose middles are above `cut` (strip px; the grid's top row at `top`) turn `to` */
function snowLine(g, top, cut, from, to) {
  for (let y = 0; y < g.h && top + y + 0.5 < cut; y++)
    for (let x = 0; x < g.w; x++) if (g.cells[y * g.w + x] === from) g.cells[y * g.w + x] = to
}

/** Boxes on their own grid, and where it goes from the anchor ax */
function placedBoxes(add, name, boxes, ax) {
  const b = bounds(boxes)
  add(name, paint(grid(b.w, b.h), boxes, -b.x, -b.y))
  return { sheet: name, x: b.x - ax, y: b.y }
}

/** { sheets, meta: { tent, palettes, scenery } } */
export function sceneryPart() {
  const sheets = []
  const add = (name, g) => {
    sheets.push({ name, frames: [g], scale: 1 })
    return name
  }
  // The ridge: its right end's height evened to its left's, so the tile repeats
  const ridgeTop = GROUND_Y - RIDGE_H
  const ridgePoints = RIDGE.flatMap(([px, py], i) => [(px * RIDGE_TILE) / 100, ((i === RIDGE.length - 2 ? RIDGE[1][1] : py) * RIDGE_H) / 100])
  const ridge = fillPolygon(grid(RIDGE_TILE, RIDGE_H), ridgePoints, DUSK.ridge)
  snowLine(ridge, ridgeTop, RIDGE_SNOW_Y, DUSK.ridge, SCENERY_KEYS.ridgeTop)
  add('scenery/ridge', ridge)
  // The ground: 16 columns, repeated
  const gh = STAGE_H - GROUND_Y
  add('scenery/ground', paint(grid(16, gh), [{ x: 0, y: 0, w: 16, h: gh, fill: DUSK.ground }, { x: 0, y: 0, w: 16, h: 2, fill: DUSK.groundEdge }, { x: 0, y: STAGE_H - 6 - GROUND_Y, w: 16, h: 3, fill: DUSK.trail }]))
  // Pines in four heights, in the light pine's colour (a dark one is recoloured)
  for (const h of PINE_SIZES) {
    const w = Math.round(h * 0.62)
    add(`scenery/pine-${h}`, fillPolygon(grid(w, h), PINE.flatMap(([px, py]) => [(px * w) / 100, (py * h) / 100]), DUSK.pineLight))
  }
  const nearest = (h) => PINE_SIZES.reduce((a, b) => (Math.abs(b - h) < Math.abs(a - h) ? b : a))
  const pines = PINES.map((p, i) => {
    const h = nearest(p.height)
    return { left: p.left, sheet: `scenery/pine-${h}`, x: 0, y: GROUND_Y - h, tone: p.light ? 'light' : 'dark', rust: i % 3 === 0 }
  })
  // A star; the moon's disc (r 6) and its bite (r 5, up and right, only over the disc) on a 12×12 grid
  add('scenery/star', paint(grid(2, 2), [{ x: 0, y: 0, w: 2, h: 2, fill: DUSK.stars }]))
  const disc = grid(12, 12)
  const bite = grid(12, 12)
  for (let y = 0; y < 12; y++)
    for (let x = 0; x < 12; x++) {
      const inDisc = (x + 0.5 - 6) ** 2 + (y + 0.5 - 6) ** 2 <= 36
      if (!inDisc) continue
      disc.cells[y * 12 + x] = DUSK.moon
      if ((x + 0.5 - 10) ** 2 + (y + 0.5 - 3) ** 2 <= 25) bite.cells[y * 12 + x] = DUSK.sky
    }
  add('scenery/moon', disc)
  add('scenery/moon-bite', bite)
  // A tent, its faces in TENT_COLORS[0] (keys), its door
  const shapes = tentShapes(TENT_W / 2, TENT_ID)
  const ys = shapes.flatMap((s) => s.points.filter((_, i) => i % 2 === 1))
  const tentTop = Math.min(...ys)
  const tent = grid(TENT_W, Math.max(...ys) - tentTop)
  const [left, right] = tentColors(TENT_ID)
  const toKey = { [left]: TENT_COLORS[0][0], [right]: TENT_COLORS[0][1] }
  for (const s of shapes) fillPolygon(tent, s.points, toKey[s.fill] ?? s.fill, 0, tentTop)
  add('scenery/tent', tent)
  // Global's log, its four corners rounded off
  const lb = logBox(LOG_W / 2)
  const log = paint(grid(lb.w, lb.h), [{ ...lb, x: 0, y: 0 }])
  for (const i of [0, lb.w - 1, (lb.h - 1) * lb.w, lb.h * lb.w - 1]) log.cells[i] = null
  add('scenery/log', log)
  // The fire: hearth, flames, embers, the ring's tiers
  const fp = fireParts(FIRE)
  const fire = {
    hearth: placedBoxes(add, 'scenery/hearth', fp.hearth, FIRE),
    flames: fp.flames.map((b, i) => placedBoxes(add, `scenery/flame-${i + 1}`, [b], FIRE)),
    embers: fp.embers.map((b, i) => placedBoxes(add, `scenery/ember-${i + 1}`, [b], FIRE)),
    rings: Object.fromEntries([2, 3].map((tier) => [tier, placedBoxes(add, `buildings/fire-ring-${tier}`, fireRing(FIRE, tier), FIRE)]))
  }
  // The mountain in three widths, with its path, lips and the snow line
  const mountains = MOUNTAINS.map(([label, scale]) => {
    const room = Math.round(scale * (2 * PEAK_HALF + 40))
    const m = mountain(FIRE, room)
    const b = bounds(m.path, m.peak.points)
    const g = fillPolygon(grid(b.w, b.h), m.peak.points, DUSK.peak, b.x, b.y)
    snowLine(g, b.y, PEAK_SNOW_Y, DUSK.peak, SCENERY_KEYS.peakTop)
    paint(g, m.path, -b.x, -b.y)
    const sheet = add(`trails/mountain-${label}`, g)
    return { sheet, x: b.x - FIRE, y: b.y, room, scale, ledges: m.ledges.map((l) => ({ stage: l.stage, x: l.x - FIRE, y: l.y, w: l.w, holds: l.holds })), cairn: { x: m.cairn.x - FIRE, y: m.cairn.y } }
  })
  // Spring's flowers (touches.ts's flowers()): a 2×2 bloom over a stem in its left column, the stem 3 px
  // or (tall) 4; the bloom in BLOOMS[0], a key for each flower's own bloom colour
  const flower = (tall) => paint(grid(2, 5 + tall), [{ x: 0, y: 2, w: 1, h: 3 + tall, fill: STEM }, { x: 0, y: 0, w: 2, h: 2, fill: BLOOMS[0] }])
  const flowers = {
    short: add('scenery/flower', flower(0)),
    tall: add('scenery/flower-tall', flower(1)),
    bloomKey: BLOOMS[0],
    blooms: [...BLOOMS],
    tallEvery: 3,
    y: { short: GROUND_Y - 3, tall: GROUND_Y - 4 }
  }
  // What falls or drifts: each its cells (rotation and alpha stay in code)
  const particles = {}
  for (const [kind, look] of Object.entries(PARTICLE_LOOK)) particles[kind] = add(`scenery/${kind}`, paint(grid(look.w, look.h), [{ x: 0, y: 0, w: look.w, h: look.h, fill: look.fill }]))
  return {
    sheets,
    meta: {
      tent: { keys: [...TENT_COLORS[0]], colors: TENT_COLORS.map((c) => [...c]) },
      palettes: PALETTES,
      scenery: {
        keys: SCENERY_KEYS,
        star: 'scenery/star',
        stars: STARS.map((s) => [...s]),
        moreStars: MORE_STARS.map((s) => [...s]),
        moon: { sheet: 'scenery/moon', bite: 'scenery/moon-bite', x: 0, y: 12 },
        ridge: { sheet: 'scenery/ridge', x: 0, y: ridgeTop },
        ground: { sheet: 'scenery/ground', x: 0, y: GROUND_Y },
        pines,
        tent: { sheet: 'scenery/tent', x: -TENT_W / 2, y: tentTop },
        log: { sheet: 'scenery/log', x: -LOG_W / 2, y: lb.y },
        fire,
        mountains,
        flowers,
        particles
      }
    }
  }
}
