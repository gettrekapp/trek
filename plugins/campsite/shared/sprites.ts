// The campsite's sprites as data (pixel sprites, part 1): the types the generated sprites.gen.ts
// holds (scripts/campsite-sprites.mjs decodes plugins/campsite/sprites/ into it), a sheet's frames as
// cells, and cells as rects. Pure.
import type { Rect } from './pixels.ts'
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
  /** Its scale against the widest */
  scale: number
  ledges: { stage: number; x: number; y: number; w: number; holds: number }[]
  cairn: { x: number; y: number }
}

export interface SceneryMeta {
  /** Above the snow line: the ridge's and the peak's own colour, snow in winter */
  keys: { ridgeTop: string; peakTop: string }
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
  particles: Record<'rain' | 'snow' | 'leaf' | 'firefly', string>
}

/** sprites.json */
export interface SpriteMeta {
  version: number
  sheets: Record<string, { frames?: number; scale?: number }>
  hiker: HikerMeta
  /** Tents and flags: their two key colours, and the colours a worktree picks from */
  tent: { keys: [string, string]; colors: [string, string][] }
  /** A building's sheet for each tier (index tier − 1) */
  buildings: Record<string, string[]>
  icons: Record<string, string[]>
  lights: { sheet: string; key: string; colors: string[] }
  signs: Record<'attention' | 'decision', { sheet: string; key: string }>
  scenery: SceneryMeta
  palettes: Record<Phase, Palette>
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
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
