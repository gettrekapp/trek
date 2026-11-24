// The campsite's sprites by name (plugins/campsite/sprites/, decoded into sprites.gen.ts by
// `npm run campsite:sprites`): a sheet's size and a frame's cells or rects, and a hiker composed from
// its layers. Frames decode once, on first use. Pure.
import type { Gear, Look } from './hiker.ts'
import type { Pose, Rect } from './pixels.ts'
import { SHEETS } from './sprites.gen.ts'
import { META } from './spriteMeta.gen.ts'
import { HIKER_H, HIKER_W, composeHiker, decodeSheet, gridRects, type Cells } from './sprites.ts'

export { META }

const decoded = new Map<string, Cells[]>()

export const hasSheet = (name: string): boolean => Object.hasOwn(SHEETS, name)

export function sheetSize(name: string): { w: number; h: number; frames: number } {
  if (!hasSheet(name)) throw new Error(`campsite: no sprite ${name}`)
  const s = SHEETS[name]
  return { w: s.w, h: s.h, frames: s.frames }
}

/** A frame's cells (frames wrap around, negative ones too; a fraction is truncated) */
export function cellsOf(name: string, frame = 0): Cells {
  let frames = decoded.get(name)
  if (!frames) {
    if (!hasSheet(name)) throw new Error(`campsite: no sprite ${name}`)
    frames = decodeSheet(SHEETS[name])
    decoded.set(name, frames)
  }
  const n = frames.length
  return frames[((Math.trunc(frame) % n) + n) % n]
}

/** A frame as rects, colours mapped (a key → its colour) */
export function sheetRects(name: string, frame = 0, map?: Readonly<Record<string, string>>): Rect[] {
  const { w, h } = sheetSize(name)
  return gridRects(cellsOf(name, frame), w, h, map)
}

const source = (name: string, frame: number): Cells | null => (hasSheet(name) ? cellsOf(name, frame) : null)

export const hikerCells = (look: Look, pose: Pose, frame = 0, gear?: Gear | 'none'): (string | null)[] => composeHiker(source, META.hiker, look, pose, frame, gear)

export const hikerRects = (look: Look, pose: Pose, frame = 0, gear?: Gear | 'none'): Rect[] => gridRects(hikerCells(look, pose, frame, gear), HIKER_W, HIKER_H)
