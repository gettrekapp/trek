// The camp's buildings as pixels (campsite parts 3a, 3b, 3c and 3d-2), from the sprites
// (buildings/*, sprites.json's `buildings` and `icons` name each tier's sheet), drawn at
// BUILDING_SCALE on the strip. Cabins (46×34), the gear shed (30×26: a plank shed, then
// with a sign, a lantern, skis and an axe at tier 2), the lake (90×10, with a 24×6 dock at tier 2),
// the garden (26×14: a plot, then beds), the trail signpost (30×28: a post with two arrow planks,
// the top one blank for the DOM's "n trails") and the ranger tower (16×34: a lookout cab on braced
// legs, with a telescope and a flag at tier 2) stand at the strip's ends; the fire ring's tiers are stones
// around today's hearth (strip px); the string lights sag across the middle (strip px). Small icons
// of each for the popover. The noticeboard (part 5, 14×16: a roofed cork board on a post, two old
// notes, and a fresh one with a red pin while something is unread) stands in the middle. Pure.
import type { BuildingId } from './catalog.ts'
import type { Rect } from './pixels.ts'
import { META, sheetRects, sheetSize } from './spriteData.ts'
import { STAGE_H, type Box } from './stage.ts'

/** The buildings placed at the strip's ends */
export type PlacedId = 'cabins' | 'lake' | 'garden' | 'shed' | 'signpost' | 'tower'
export interface Art {
  w: number
  h: number
  rects: Rect[]
}

/** Grid px → strip px */
export const BUILDING_SCALE = 2
const tierSheet = (table: Readonly<Record<string, readonly string[]>>, id: string, tier: number): string => {
  const tiers = table[id]
  return tiers[Math.min(tiers.length, Math.max(1, tier)) - 1]
}
const sizeOf = (sheet: string): { w: number; h: number } => {
  const { w, h } = sheetSize(sheet)
  return { w, h }
}
const art = (sheet: string): Art => ({ ...sizeOf(sheet), rects: sheetRects(sheet) })

export const BUILDING_SIZE: Readonly<Record<PlacedId, { w: number; h: number }>> = Object.fromEntries(
  (['cabins', 'lake', 'garden', 'shed', 'signpost', 'tower'] as const).map((id) => [id, sizeOf(META.buildings[id][0])])
) as Record<PlacedId, { w: number; h: number }>
/** Where a building's bottom edge stands (strip px): cabins, the shed, the garden, the signpost and the tower on the tents' line; the lake on the strip's bottom */
export const artBottom = (id: PlacedId): number => (id === 'lake' ? STAGE_H : STAGE_H - 12)

const WIRE = '#3a3540'
/** A bulb by day, unlit */
export const UNLIT = META.lights.unlit
export const BULB_COLORS: readonly string[] = META.lights.colors

/** The plank the strip writes "n trails" on (grid cells of the signpost's art): left, top, width, height */
export const SIGNPOST_PLANK = { x: 1, y: 3, w: 26, h: 10 } as const

/** A placed building's art for a tier (past its last tier, its last; below 1, its first) */
export const buildingArt = (id: PlacedId, tier: number): Art => art(tierSheet(META.buildings, id, tier))

/** The fire ring's extra stones (strip px) around the hearth at fireX: none at tier 1, a ring at 2, a wider one at 3 */
export function fireRing(fireX: number, tier: number): Box[] {
  const ring = META.scenery.fire.rings[String(Math.min(3, tier))]
  if (!ring || tier < 2) return []
  return sheetRects(ring.sheet).map((r) => ({ ...r, x: fireX + ring.x + r.x, y: ring.y + r.y }))
}

/** Where the lights hang (strip px): anchors on LIGHTS_Y, sagging LIGHTS_SAG between them, every ~LIGHTS_SWAG px */
export const LIGHTS_Y = 36
export const LIGHTS_SAG = 6
const LIGHTS_SWAG = 120
const BULB_EVERY = 12

export interface LightString {
  /** 2×1 px pieces of the wire (the last one narrower when it would pass `right`) */
  wire: Box[]
  /** 2×2 px bulbs, colors in turn */
  bulbs: Box[]
}

/** The string lights between `left` and `right` (the middle region): equal swags, a bulb every 12 px */
export function lightString(left: number, right: number): LightString {
  const wire: Box[] = []
  const bulbs: Box[] = []
  const span = right - left
  if (span <= 0) return { wire, bulbs }
  const swagW = span / Math.max(1, Math.round(span / LIGHTS_SWAG))
  const yAt = (x: number): number => {
    const u = ((x - left) % swagW) / swagW
    return Math.round(LIGHTS_Y + LIGHTS_SAG * 4 * u * (1 - u))
  }
  for (let x = Math.ceil(left); x < right; x += 2) wire.push({ x, y: yAt(x), w: Math.min(2, right - x), h: 1, fill: WIRE })
  let i = 0
  for (let x = Math.ceil(left) + BULB_EVERY / 2; x < right - 1; x += BULB_EVERY) bulbs.push({ x, y: yAt(x) + 1, w: 2, h: 2, fill: BULB_COLORS[i++ % BULB_COLORS.length] })
  return { wire, bulbs }
}

/** Bulb i's brightness at t (ms): full, dimmer, dim, dimmer, each 400 ms; neighbours out of step */
export function bulbAlpha(i: number, t: number): number {
  const p = ((((t + i * 530) % 1600) + 1600) % 1600) / 1600
  return [1, 0.75, 0.45, 0.75][Math.floor(p * 4)]
}

/** A building's icon in the popover, for a tier (≥ 1) */
export const iconArt = (id: BuildingId, tier: number): Art => art(tierSheet(META.icons, id, tier))

/** The noticeboard's grid (part 5): on the strip at BUILDING_SCALE, its bottom on the tents' line */
export const BOARD_SIZE = sizeOf('buildings/board')

/** The noticeboard: a roofed cork board on a post; `unread`: a fresh note with a red pin */
export const boardArt = (unread: boolean): Art => art(unread ? 'buildings/board-unread' : 'buildings/board')
