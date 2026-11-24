// The scale each sheet draws at on the strip: sprites.json's `scale` (1 when left out). Reads
// spriteMeta.gen.ts only, never the sheets, so the server's modules can use it. Pure.
import { scaleOf } from './sprites.ts'
import { META } from './spriteMeta.gen.ts'

/** Strip px per art cell for a sheet */
export function sheetScale(name: string): number {
  if (!Object.hasOwn(META.sheets, name)) throw new Error(`campsite: no sprite ${name}`)
  return scaleOf(META.sheets[name])
}

/**
 * Where a placed piece's art sits: what grows from where as its sheet's scale changes. sprites.json
 * gives each placed piece's top-left (strip px, from its anchor: the fire's middle, a tent's…) as the
 * art sits at 1×; the piece keeps this point of that 1× box fixed and grows from it.
 */
export type Anchor = 'bottom-centre' | 'centre' | 'bottom-left'

/** A placed piece's box (strip px, from the same origin as its x and y) at its sheet's scale, and that scale */
export function placedBox(piece: { sheet: string; x: number; y: number }, anchor: Anchor = 'bottom-centre'): { x: number; y: number; w: number; h: number; scale: number } {
  const s = sheetScale(piece.sheet)
  const { w: w1, h: h1 } = META.sheets[piece.sheet]
  const w = w1 * s
  const h = h1 * s
  const x = anchor === 'bottom-left' ? piece.x : piece.x + w1 / 2 - w / 2
  const y = anchor === 'centre' ? piece.y + h1 / 2 - h / 2 : piece.y + h1 - h
  return { x, y, w, h, scale: s }
}
