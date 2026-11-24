// The campfire's size on the strip, from its sheets at their scales (sprites.json's scenery.fire: the
// hearth and the fire ring's tiers, each placed from the fire's middle and grown from its bottom
// middle): what the camp keeps clear around it. Reads spriteMeta.gen.ts only. Pure.
import { META } from './spriteMeta.gen.ts'
import { placedBox } from './spriteScale.ts'

/** How far a piece reaches from the fire's middle, either side (px) */
const reach = (piece: { sheet: string; x: number; y: number }): number => {
  const b = placedBox(piece)
  return Math.max(-b.x, b.x + b.w)
}

/** The hearth's reach either side of the fire's middle (23 px at 1×) */
export const HEARTH_HALF = reach(META.scenery.fire.hearth)
/** The fire's widest reach: the hearth or its widest ring (38 px today, fire-ring-3 at 1×) */
export const FIRE_EXTENT = Math.max(HEARTH_HALF, ...Object.values(META.scenery.fire.rings).map(reach))
