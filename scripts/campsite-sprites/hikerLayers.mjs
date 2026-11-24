// scripts/campsite-sprites/hikerLayers.mjs — the hiker as sprite layers (campsite pixel sprites, part
// 1): key colours for what varies by look, the head's overlays (pack, beard, hats, kit hats and tools)
// drawn at the standing head, held gear by drop, and per pose the body and its "front" (body cells
// drawn over an overlay today), derived from pixels() so that composeHiker() redraws it exactly.
import { FRAMES, KIT_BOOTS, KIT_HATS, KIT_PACKS, POSES, pixels, shade } from '../../plugins/campsite/shared/pixels.ts'
import { HAIRS, HAT_COLORS, HATS, JACKETS, NEUTRAL_JACKET, PACKS, PANTS, SKINS } from '../../plugins/campsite/shared/hiker.ts'
import { grid, rectsGrid } from './raster.mjs'

const W = 12
const H = 16

/** The default look's colours, so the sheets look right while editing; boot and lace are the code's own */
export const KEYS = {
  jacket: '#d97757',
  sleeve: shade('#d97757'),
  skin: '#f2c9a0',
  hair: '#3b2a1a',
  hatColor: '#3a6ea5',
  pack: '#6b7a3a',
  packShade: shade('#6b7a3a'),
  pants: '#566178',
  boot: '#6b4528',
  lace: '#d8423a',
  cap: '#7a4a6b'
}
/** Unlike any key: a cell that changes between a KEYS look and an ALT look is a key cell */
const ALT = { jacket: '#010203', skin: '#040506', hair: '#070809', hatColor: '#0a0b0c', pack: '#0d0e0f', pants: '#101112' }

/** pixels.ts's DROP: rows the upper body drops */
export const DROP = { sit: 2, tent: 1, fire: 1, think: 2 }

// pixels.ts's fixed colours that the overlays use
const SNOW = '#eeeeee'
const BAND = '#333333'
const LAMP = '#ffe680'
const POLE = '#9aa0a8'
const ROLL = '#d9c9a0'
const WOOD = '#7a5230'
const STEEL = '#c9ccd1'
const GOLD = '#e0b84a'
const MUG = '#e6e1d3'
const MAP = '#e8dcb0'
const BRASS = '#c8a24a'
const RED = '#c94f3d'
const ZED = '#b9b4c6'
const BUCKET_BAND = '#8a7a52'
const RANGER_CREASE = '#6e5230'
const LEATHER = '#5a3a1e'
const ALPINE_BRIM = '#2e4430'
const FEATHER = '#e6e1d3'
const FIXED = [SNOW, BAND, LAMP, POLE, ROLL, WOOD, STEEL, GOLD, MUG, MAP, BRASS, RED, ZED, BUCKET_BAND, RANGER_CREASE, LEATHER, ALPINE_BRIM, FEATHER, ...KIT_HATS]

const r = (x, y, w, h, fill) => ({ x, y, w, h, fill })
const K = KEYS

/** The head's overlays at the standing head (pixels.ts at drop 0) */
const OVERLAYS = {
  'hikers/pack': [r(1, 6, 2, 6, K.pack), r(1, 5, 2, 1, ROLL)],
  'hikers/kit/pack': [r(0, 6, 3, 6, K.pack), r(0, 5, 3, 1, ROLL), r(0, 8, 1, 1, K.packShade)],
  'hikers/beard': [r(3, 6, 6, 1, K.hair), r(4, 7, 4, 1, K.hair)],
  'hikers/hats/beanie': [r(3, 1, 6, 2, K.hatColor), r(5, 0, 2, 1, SNOW)],
  'hikers/hats/bucket': [r(4, 1, 4, 2, K.hatColor), r(2, 3, 8, 1, K.hatColor)],
  'hikers/hats/cap': [r(3, 1, 6, 2, K.hatColor), r(8, 3, 3, 1, K.hatColor)],
  'hikers/hats/headlamp': [r(3, 2, 6, 1, K.hair), r(3, 3, 6, 1, BAND), r(5, 3, 2, 1, LAMP)],
  'hikers/hats/none': [r(3, 2, 6, 1, K.hair), r(3, 3, 1, 2, K.hair), r(8, 3, 1, 2, K.hair)],
  'hikers/kit/hat-1': [r(4, 1, 4, 2, KIT_HATS[0]), r(4, 2, 4, 1, BUCKET_BAND), r(2, 3, 8, 1, KIT_HATS[0])],
  'hikers/kit/hat-2': [r(4, 0, 4, 3, KIT_HATS[1]), r(5, 0, 2, 1, RANGER_CREASE), r(4, 2, 4, 1, LEATHER), r(1, 3, 10, 1, KIT_HATS[1])],
  'hikers/kit/hat-3': [r(5, 0, 2, 1, KIT_HATS[2]), r(4, 1, 4, 2, KIT_HATS[2]), r(4, 2, 4, 1, RED), r(3, 3, 6, 1, ALPINE_BRIM), r(8, 0, 1, 2, FEATHER), r(9, 0, 1, 1, FEATHER)],
  'hikers/kit/tool-1': [r(0, 2, 1, 10, POLE), r(0, 4, 1, 1, BAND)],
  'hikers/kit/tool-2': [r(0, 3, 1, 9, WOOD), r(0, 2, 3, 1, STEEL), r(2, 3, 1, 1, STEEL)],
  'hikers/kit/tool-3': [r(0, 3, 1, 9, WOOD), r(0, 2, 3, 1, GOLD), r(2, 3, 1, 1, GOLD)]
}

/** Held gear by drop (absolute cells): the pole only standing; the mug steams when sitting */
const HELD = {
  pole: (d) => (d === 0 ? [r(10, 9, 1, 7, POLE), r(10, 11, 1, 1, BAND)] : []),
  mug: (d) => [r(10, 10 + d, 2, 2, MUG), ...(d === 2 ? [r(10, 10, 1, 1, ZED)] : [])],
  map: (d) => [r(9, 10 + d, 3, 2, MAP)],
  compass: (d) => [r(10, 10 + d, 2, 2, BRASS), r(10, 10 + d, 1, 1, RED)]
}

const kit = (pack, boots, hat, tool) => ({ pack, boots, hat, tool })
/** A look in key colours (bare-headed, no beard, no kit) with changes */
const keyLook = (over = {}) => ({ jacket: K.jacket, hat: 'none', hatColor: K.hatColor, hair: K.hair, skin: K.skin, beard: false, pack: K.pack, gear: 'pole', pants: K.pants, ...over })
const altLook = (over = {}) => keyLook({ ...ALT, ...over })

/** Which look makes pixels() draw each overlay that a later body cell can cover */
const PROBES = [
  ...HATS.map((hat) => [`hikers/hats/${hat}`, { hat }]),
  ...[1, 2, 3].map((n) => [`hikers/kit/hat-${n}`, { kit: kit(0, 0, n, 0) }]),
  ...[1, 2, 3].map((n) => [`hikers/kit/tool-${n}`, { kit: kit(0, 0, 0, n) }]),
  ['hikers/beard', { beard: true }]
]

const draw = (look, pose, f) => rectsGrid(pixels(look, pose, f, 'none'), W, H)
const shifted = (rects, d) => rectsGrid(rects.map((q) => ({ ...q, y: q.y + d })), W, H)

/** A pose's body: the bare-headed key look without its pack, its hair back to skin, the tier-3 lace cells as the lace key */
function body(pose, f) {
  const d = DROP[pose] ?? 0
  const g = draw(keyLook(), pose, f)
  const hairCells = new Set(shifted(OVERLAYS['hikers/hats/none'], d).cells.flatMap((c, i) => (c ? [i] : [])))
  g.cells.forEach((c, i) => {
    const x = i % W
    const y = Math.floor(i / W)
    if (x <= 2 && y >= 5 + d && y <= 11 + d && (c === K.pack || c === ROLL)) g.cells[i] = null
    else if (hairCells.has(i) && c === K.hair) g.cells[i] = y >= 3 + d ? K.skin : null
  })
  draw(keyLook({ kit: kit(0, 3, 0, 0) }), pose, f).cells.forEach((c, i) => {
    if (c === K.lace) g.cells[i] = K.lace
  })
  return g
}

/** The body cells today's drawing puts over an overlay (where composing would let the overlay win) */
function front(pose, f) {
  const d = DROP[pose] ?? 0
  const g = grid(W, H)
  for (const [name, over] of PROBES) {
    const truth = draw(keyLook(over), pose, f)
    shifted(OVERLAYS[name], d).cells.forEach((c, i) => {
      if (c === null || truth.cells[i] === c) return
      if (g.cells[i] !== null && g.cells[i] !== truth.cells[i]) throw new Error(`${pose} ${f}: front cell ${i} is ${g.cells[i]} and ${truth.cells[i]}`)
      g.cells[i] = truth.cells[i]
    })
  }
  return g
}

/**
 * No fixed colour may equal a key (composeHiker would recolour it): cells that stay put between a key
 * look and an alt look are fixed. The alt look keeps the code's boots, so boot and lace cells are
 * checked against a look with kit boots instead: a boot-coloured cell they don't change is fixed, and
 * without tier-3 boots there is no lace at all.
 */
function checkKeys() {
  const keyset = new Set(Object.values(KEYS))
  for (const c of FIXED) if (keyset.has(c.toLowerCase())) throw new Error(`fixed colour ${c} is a hiker key`)
  for (const hat of HATS)
    for (const pose of POSES)
      for (let f = 0; f < FRAMES[pose]; f++) {
        const look = { hat, beard: true, hatColor: pose === 'sleep' ? K.cap : K.hatColor }
        const a = draw(keyLook(look), pose, f)
        const b = draw(altLook({ hat, beard: true }), pose, f)
        const booted = draw(keyLook({ ...look, kit: kit(0, 1, 0, 0) }), pose, f)
        a.cells.forEach((c, i) => {
          if (c === null || !keyset.has(c)) return
          const fixed = c === K.boot ? booted.cells[i] === c : c === K.lace ? true : c === b.cells[i]
          if (fixed) throw new Error(`${pose} ${f}: fixed cell ${i} is the key colour ${c}`)
        })
      }
}

/** { sheets: [{ name, frames: grids, scale }], meta: { hiker } } */
export function hikerPart() {
  checkKeys()
  const sheets = []
  const add = (name, frames) => sheets.push({ name, frames, scale: 3 })
  for (const [name, rects] of Object.entries(OVERLAYS)) add(name, [rectsGrid(rects, W, H)])
  for (const [gear, byDrop] of Object.entries(HELD)) add(`hikers/held/${gear}`, [0, 1, 2].map((d) => rectsGrid(byDrop(d), W, H)))
  add('hikers/sleep', [0, 1].map((f) => draw(keyLook({ hat: 'beanie', hatColor: K.cap }), 'sleep', f)))
  for (const pose of POSES) {
    if (pose === 'sleep') continue
    const frames = Array.from({ length: FRAMES[pose] }, (_, f) => f)
    add(`hikers/body/${pose}`, frames.map((f) => body(pose, f)))
    const fronts = frames.map((f) => front(pose, f))
    if (fronts.some((g) => g.cells.some((c) => c !== null))) add(`hikers/front/${pose}`, fronts)
  }
  return {
    sheets,
    meta: {
      hiker: {
        keys: KEYS,
        drop: DROP,
        colors: { hatColors: [...HAT_COLORS], hairs: [...HAIRS], skins: [...SKINS], packs: [...PACKS], pants: [...PANTS], jackets: { ...JACKETS }, neutralJacket: NEUTRAL_JACKET, kitPacks: [...KIT_PACKS], kitBoots: [...KIT_BOOTS], kitHats: [...KIT_HATS] }
      }
    }
  }
}
