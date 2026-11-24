// The campsite's sprites as data (pixel sprites, part 1): the types the generated sprites.gen.ts
// holds (scripts/campsite-sprites.mjs decodes plugins/campsite/sprites/ into it), a sheet's frames as
// cells, and cells as rects. Pure.
import type { Gear, Look } from './hiker.ts'
import { shade, type Rect } from './cells.ts'
import type { Pose } from './pixels.ts'
import type { Palette, Phase } from './world.ts'

/** One sheet: frames of w×h side by side; `cells` row by row across the whole strip, one character a cell ('.' empty, else an index into `palette`) */
export interface SheetData {
  w: number
  h: number
  frames: number
  palette: readonly string[]
  cells: string
}

/** A frame's cells, row by row: '#rrggbb' or null */
export type Cells = readonly (string | null)[]

/** Where a piece goes: its sheet, x from its anchor, y in strip px */
export interface Placed {
  sheet: string
  x: number
  y: number
}

export type HikerKey = 'jacket' | 'sleeve' | 'skin' | 'hair' | 'hatColor' | 'pack' | 'packShade' | 'pants' | 'boot' | 'lace' | 'cap'

export interface HikerMeta {
  /** A slot's key colour in the hiker sheets */
  keys: Readonly<Record<HikerKey, string>>
  /** Rows a pose's upper body drops: the head's overlays move down by it */
  drop: Readonly<Partial<Record<string, number>>>
  colors: {
    hatColors: readonly string[]
    hairs: readonly string[]
    skins: readonly string[]
    packs: readonly string[]
    pants: readonly string[]
    jackets: Readonly<Record<string, string>>
    neutralJacket: string
    kitPacks: readonly string[]
    kitBoots: readonly string[]
    kitHats: readonly string[]
  }
}

export interface MountainVariant extends Placed {
  /** The middle's room (px) this width is made for */
  room: number
  /** Its size against the widest: a note, never read (its sheet's `scale` in `sheets` is what it draws at) */
  scale: number
  ledges: { stage: number; x: number; y: number; w: number; holds: number }[]
  cairn: { x: number; y: number }
}

export type SceneryKey = 'sky' | 'stars' | 'moon' | 'ridge' | 'ridgeTop' | 'peak' | 'peakTop' | 'ledge' | 'path' | 'pine' | 'ground' | 'groundEdge' | 'trail'

export interface SceneryMeta {
  /**
   * The scenery's key colours (the dusk palette's), each recoloured to the world's palette (shared/scenery.ts);
   * ridgeTop and peakTop: above the snow line, the ridge's and the peak's own colour, snow in winter
   */
  keys: Readonly<Record<SceneryKey, string>>
  star: string
  /** [left %, top px] */
  stars: [number, number][]
  moreStars: [number, number][]
  /** x from the moon's left; `bite` is drawn over it in the sky's colour */
  moon: Placed & { bite: string }
  ridge: Placed
  ground: Placed
  pines: { left: number; sheet: string; x: number; y: number; tone: 'light' | 'dark'; rust: boolean }[]
  tent: Placed
  log: Placed
  fire: { hearth: Placed; flames: Placed[]; embers: Placed[]; rings: Record<string, Placed> }
  mountains: MountainVariant[]
  /**
   * Spring's flowers. Flower i along the ground (flowers()'s count, from the left) with its stem at x:
   * the tall sheet when i % tallEvery is 0, else the short one, at y[tall or short]; its bloom (the
   * bloomKey cells) in blooms[i % blooms.length]; an even i drawn at x, an odd one mirrored at x − 1
   * (its bloom leans left of the stem)
   */
  flowers: { short: string; tall: string; bloomKey: string; blooms: string[]; tallEvery: number; y: { short: number; tall: number } }
  particles: Record<'rain' | 'snow' | 'leaf' | 'firefly', string>
}

/** A sheet's entry in sprites.json */
export interface SheetMeta {
  w: number
  h: number
  frames?: number
  scale?: number
}

/** The scale a sheet draws at on the strip: its `scale`, 1 when left out */
export const scaleOf = (entry: Pick<SheetMeta, 'scale'>): number => entry.scale ?? 1

/**
 * The sheets that must share one scale, each group with its name: the dog's poses (one sprite, its
 * size fixed), the hiker's layers (composed into one sprite), the cairn's sizes (one box on the
 * shelf), each building's tiers (placed by tier 1's footprint) and the noticeboard's two looks. Only
 * the groups with two or more sheets listed.
 */
export function scaleGroups(meta: { sheets: Readonly<Record<string, SheetMeta>>; buildings?: Readonly<Record<string, readonly string[]>> }): [string, string[]][] {
  const names = Object.keys(meta.sheets)
  const under = (prefix: string): string[] => names.filter((n) => n.startsWith(prefix))
  const listed = (sheets: readonly string[]): string[] => [...new Set(sheets)].filter((n) => Object.hasOwn(meta.sheets, n))
  const groups: [string, string[]][] = [
    ['the dog (dog/*)', under('dog/')],
    ['the hiker (hikers/*)', under('hikers/')],
    ['the cairn (trails/cairn-*)', under('trails/cairn-')],
    ['the noticeboard (buildings/board, buildings/board-unread)', listed(['buildings/board', 'buildings/board-unread'])]
  ]
  for (const [id, tiers] of Object.entries(meta.buildings ?? {})) groups.push([`buildings.${id}'s tiers`, listed(tiers)])
  return groups.filter(([, sheets]) => sheets.length > 1)
}

/** sprites.json */
export interface SpriteMeta {
  version: number
  /** Each sheet: one frame's size, its frames (1 when left out), the scale it draws at on the strip (1 when left out; sheetScale) */
  sheets: Record<string, SheetMeta>
  hiker: HikerMeta
  /** Tents and flags: their two key colours, and the colours a worktree picks from */
  tent: { keys: [string, string]; colors: [string, string][] }
  /** A building's sheet for each tier (index tier − 1) */
  buildings: Record<string, string[]>
  icons: Record<string, string[]>
  /** The string lights' bulb, lit in `colors` (its `key` cells recoloured), by day in `unlit` */
  lights: { sheet: string; key: string; colors: string[]; unlit: string }
  signs: Record<'attention' | 'decision', { sheet: string; key: string }>
  scenery: SceneryMeta
  palettes: Record<Phase, Palette>
}

/** A cell's character in SheetData.cells: its colour's index in the palette ('.' is empty) */
export const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const INDEX: Readonly<Record<string, number>> = Object.fromEntries([...ALPHABET].map((c, i) => [c, i]))

/** A sheet's frames, each its cells */
export function decodeSheet(s: SheetData): Cells[] {
  const stride = s.w * s.frames
  const out: Cells[] = []
  for (let f = 0; f < s.frames; f++) {
    const cells: (string | null)[] = []
    for (let y = 0; y < s.h; y++)
      for (let x = 0; x < s.w; x++) {
        const ch = s.cells[y * stride + f * s.w + x]
        cells.push(ch === '.' ? null : s.palette[INDEX[ch]])
      }
    out.push(cells)
  }
  return out
}

/** Cells as rects: each row's runs of one colour, colours mapped */
export function gridRects(cells: Cells, w: number, h: number, map?: Readonly<Record<string, string>>): Rect[] {
  const out: Rect[] = []
  for (let y = 0; y < h; y++) {
    let x = 0
    while (x < w) {
      const c = cells[y * w + x]
      let end = x + 1
      while (end < w && cells[y * w + end] === c) end++
      if (c !== null) out.push({ x, y, w: end - x, h: 1, fill: map && Object.hasOwn(map, c) ? map[c] : c })
      x = end
    }
  }
  return out
}

/** A sheet's frame by name (frame wraps around its frames); null when there is no such sheet */
export type SheetSource = (name: string, frame: number) => Cells | null

export const HIKER_W = 12
export const HIKER_H = 16

/** What a look turns each hiker key colour into: its own colours, its kit's pack and boots, a tier-3 boot's red lace, a sleeper's cap */
export function hikerMap(meta: Pick<HikerMeta, 'keys' | 'colors'>, look: Look): Record<string, string> {
  const { keys, colors } = meta
  const kit = look.kit
  const pack = kit && kit.pack > 0 ? colors.kitPacks[kit.pack - 1] : look.pack
  const boot = kit && kit.boots > 0 ? colors.kitBoots[kit.boots - 1] : keys.boot
  const cap = kit && kit.hat > 0 ? colors.kitHats[kit.hat - 1] : look.hat === 'none' || look.hat === 'headlamp' ? look.hair : look.hatColor
  return {
    [keys.jacket]: look.jacket,
    [keys.sleeve]: shade(look.jacket),
    [keys.skin]: look.skin,
    [keys.hair]: look.hair,
    [keys.hatColor]: look.hatColor,
    [keys.pack]: pack,
    [keys.packShade]: shade(pack),
    [keys.pants]: look.pants,
    [keys.boot]: boot,
    [keys.lace]: kit?.boots === 3 ? keys.lace : boot,
    [keys.cap]: cap
  }
}

/** Paints a layer's cells over `out`, mapped, moved down `dy` rows (clipped) */
function over(out: (string | null)[], cells: Cells, map: Readonly<Record<string, string>>, dy = 0): void {
  for (let y = 0; y < HIKER_H; y++) {
    const ty = y + dy
    if (ty < 0 || ty >= HIKER_H) continue
    for (let x = 0; x < HIKER_W; x++) {
      const c = cells[y * HIKER_W + x]
      if (c !== null) out[ty * HIKER_W + x] = Object.hasOwn(map, c) ? map[c] : c
    }
  }
}

/** Paints the body's cells (mapped) where a front mask has a cell: what the body draws over an overlay */
function mask(out: (string | null)[], front: Cells, body: Cells, map: Readonly<Record<string, string>>): void {
  for (let i = 0; i < HIKER_W * HIKER_H; i++) {
    const c = body[i]
    if (front[i] !== null && c !== null) out[i] = Object.hasOwn(map, c) ? map[c] : c
  }
}

/**
 * A hiker's 12×16 cells, composed from its sheets: pack, body, beard, hat, tool, front, held (sleep:
 * its own sheet). The front sheet is a mask: where it has a cell, the body's cell goes back over the
 * overlays. `gear`: what the hands hold instead of the look's own ('none': empty-handed; by default
 * the look's gear standing or walking, else nothing)
 */
export function composeHiker(get: SheetSource, meta: Pick<HikerMeta, 'keys' | 'colors' | 'drop'>, look: Look, pose: Pose, frame = 0, gear?: Gear | 'none'): (string | null)[] {
  const sized = (name: string, cells: Cells): Cells => {
    if (cells.length !== HIKER_W * HIKER_H) throw new Error(`campsite: sprite ${name} has ${cells.length} cells, not ${HIKER_W}×${HIKER_H}`)
    return cells
  }
  const need = (name: string, f = 0): Cells => {
    const cells = get(name, f)
    if (!cells) throw new Error(`campsite: no sprite ${name}`)
    return sized(name, cells)
  }
  const map = hikerMap(meta, look)
  const out: (string | null)[] = new Array(HIKER_W * HIKER_H).fill(null)
  if (pose === 'sleep') {
    over(out, need('hikers/sleep', frame), map)
    return out
  }
  // The cap key is the sleeper's: elsewhere that colour is the sheet's own
  const standing: Record<string, string> = { ...map }
  delete standing[meta.keys.cap]
  const d = meta.drop[pose] ?? 0
  const kit = look.kit
  over(out, need(kit && kit.pack > 0 ? 'hikers/kit/pack' : 'hikers/pack'), standing, d)
  const body = need(`hikers/body/${pose}`, frame)
  over(out, body, standing)
  if (look.beard) over(out, need('hikers/beard'), standing, d)
  over(out, need(kit && kit.hat > 0 ? `hikers/kit/hat-${kit.hat}` : `hikers/hats/${look.hat}`), standing, d)
  if (kit && kit.tool > 0) over(out, need(`hikers/kit/tool-${kit.tool}`), standing, d)
  const front = get(`hikers/front/${pose}`, frame)
  if (front) mask(out, sized(`hikers/front/${pose}`, front), body, standing)
  const held = gear ?? (pose === 'stand' || pose === 'walk' ? look.gear : 'none')
  if (held !== 'none') over(out, need(`hikers/held/${held}`, d), standing)
  return out
}
