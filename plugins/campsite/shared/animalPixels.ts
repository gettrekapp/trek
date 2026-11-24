// The wildlife as pixels (campsite part 3d-2): each species on its own grid (sprites
// animals/<id>), facing right (the client flips it), in two frames: a walker's stride, a flier's
// wingbeat, a swimmer's bob. Each species drawn at its own sheet's scale (sprites.json). Pure.
import type { Rect } from './pixels.ts'
import { META, hasSheet, sheetRects, sheetSize } from './spriteData.ts'
import { sheetScale } from './spriteScale.ts'

/** The species this file draws (one entry per species in wildlife.ts's SPECIES) */
export const ANIMAL_IDS: readonly string[] = Object.keys(META.sheets)
  .filter((n) => n.startsWith('animals/'))
  .map((n) => n.slice('animals/'.length))

/** Whether this file draws a species */
export const hasArt = (id: string): boolean => hasSheet(`animals/${id}`)

/** A species' grid (both frames are the same size) */
export function animalSize(id: string): { w: number; h: number } {
  const { w, h } = sheetSize(`animals/${id}`)
  return { w, h }
}

/** A species' scale on the strip: its sheet's (sprites.json) */
export const animalScale = (id: string): number => sheetScale(`animals/${id}`)

/** A species' size on the strip (px): its grid at its scale */
export function animalDrawn(id: string): { w: number; h: number } {
  const { w, h } = animalSize(id)
  const s = animalScale(id)
  return { w: w * s, h: h * s }
}

/** A species' pixels in a frame: each row's runs of one colour as a rect */
export const animalPixels = (id: string, frame: 0 | 1 = 0): Rect[] => sheetRects(`animals/${id}`, frame)
