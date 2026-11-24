// The strip's scenery from its sprites (campsite pixel sprites, part 2): the recolour map a world's
// palette makes of the scenery's key colours (sprites.json's `scenery.keys`), and where every piece of
// the backdrop goes for a strip `width`, and the tents, the log and the fire. The client draws each as a
// sprite at its sheet's scale. sprites.json places each piece's art as it sits at 1× (its top-left);
// at another scale it grows from a fixed point of that box (spriteScale.ts's placedBox): its bottom
// middle for what stands on the ground or round the fire (pines, tents, the log, the hearth, flames,
// embers), its middle for the stars and the moon, its bottom left for the ridge's and the ground's
// tiles. Pure.
import { tentColors } from './layout.ts'
import { META } from './spriteMeta.gen.ts'
import { placedBox, type Anchor } from './spriteScale.ts'
import type { Palette } from './world.ts'

export interface Piece {
  sheet: string
  x: number
  y: number
  /** Recolour (key → colour) */
  map: Readonly<Record<string, string>>
  /** 1 unless faded (the stars by day, the moon's bite) */
  alpha: number
  /** Strip px per cell: its sheet's scale */
  scale: number
}

type SceneryKeys = typeof META.scenery.keys
const K = (): SceneryKeys => META.scenery.keys

/** The palette's colours for the scenery's keys; snow above the snow line in winter */
export function paletteMap(p: Readonly<Palette>): Record<string, string> {
  const k = K()
  return {
    [k.sky]: p.sky,
    [k.stars]: p.stars,
    [k.moon]: p.moon,
    [k.ridge]: p.ridge,
    [k.ridgeTop]: p.snow ?? p.ridge,
    [k.peak]: p.peak,
    [k.peakTop]: p.snow ?? p.peak,
    [k.ledge]: p.ledge,
    [k.path]: p.path,
    [k.pine]: p.pineLight,
    [k.ground]: p.ground,
    [k.groundEdge]: p.groundEdge,
    [k.trail]: p.trail
  }
}

/** A pine's map: light, dark, or autumn's rust */
export function pineMap(p: Readonly<Palette>, tone: 'light' | 'dark', rust: boolean): Record<string, string> {
  return { [K().pine]: rust && p.pineRust !== null ? p.pineRust : tone === 'light' ? p.pineLight : p.pineDark }
}

/** The header's counts (and their margin) at the strip's right end: the moon stays left of them */
const MOON_CLEAR = 180

/** The backdrop for a strip `width` in a palette, back to front: stars, more stars, the moon and its bite, the ridge's tiles, the pines, the ground's tiles (the sky's fill is the caller's) */
export function backdropPieces(width: number, p: Readonly<Palette>): Piece[] {
  const s = META.scenery
  const map = paletteMap(p)
  const out: Piece[] = []
  const star =
    (alpha: number) =>
    ([left, top]: readonly [number, number]): void => {
      if (alpha > 0) out.push(piece({ sheet: s.star, x: Math.round((left * width) / 100), y: top }, 0, map, 'centre', alpha))
    }
  s.stars.forEach(star(p.starAlpha))
  s.moreStars.forEach(star(p.moreStars))
  const moonLeft = Math.min(Math.round(width - 0.09 * width) - 12, width - MOON_CLEAR)
  out.push(piece(s.moon, moonLeft, map, 'centre'))
  if (p.bite > 0) out.push(piece({ ...s.moon, sheet: s.moon.bite }, moonLeft, map, 'centre', Math.min(1, p.bite)))
  /** A sheet repeated across the strip from its bottom left, a tile its drawn width apart */
  const tiles = (at: { sheet: string; x: number; y: number }): void => {
    const first = piece(at, 0, map, 'bottom-left')
    const tileW = META.sheets[at.sheet].w * first.scale
    for (let x = first.x; x < width; x += tileW) out.push({ ...first, x })
  }
  tiles(s.ridge)
  for (const pine of s.pines) out.push(piece(pine, Math.round((pine.left * width) / 100), pineMap(p, pine.tone, pine.rust)))
  tiles(s.ground)
  return out
}

/** The pieces that hang in the sky (behind the mountain): the stars, the moon and its bite */
export const inSky = (piece: Pick<Piece, 'sheet'>): boolean => piece.sheet === META.scenery.star || piece.sheet === META.scenery.moon.sheet || piece.sheet === META.scenery.moon.bite

const NO_MAP: Readonly<Record<string, string>> = Object.freeze({})
/** A placed piece `dx` px along (from its anchor: the fire's middle, a tent's), at its scale, grown from `anchor` */
function piece(placed: { sheet: string; x: number; y: number }, dx: number, map: Readonly<Record<string, string>> = NO_MAP, anchor: Anchor = 'bottom-centre', alpha = 1): Piece {
  const b = placedBox(placed, anchor)
  return { sheet: placed.sheet, x: dx + b.x, y: b.y, map, alpha, scale: b.scale }
}
const at = (placed: { sheet: string; x: number; y: number }, x: number, map = NO_MAP): Piece => piece(placed, x, map)

/** A worktree's tent at x (its middle), its two faces in the worktree's colours */
export function tentPiece(x: number, worktreeId: string): Piece {
  const [left, right] = tentColors(worktreeId)
  const [k0, k1] = META.tent.keys
  return at(META.scenery.tent, x, { [k0]: left, [k1]: right })
}

/** Global's log at x (its middle) */
export const logPiece = (x: number): Piece => at(META.scenery.log, x)

/** The fire at `fireX`: its hearth, its flames (each grows up from its bottom, flameScale) and its embers */
export function firePieces(fireX: number): { hearth: Piece; flames: Piece[]; embers: Piece[] } {
  const f = META.scenery.fire
  return { hearth: at(f.hearth, fireX), flames: f.flames.map((p) => at(p, fireX)), embers: f.embers.map((p) => at(p, fireX)) }
}
