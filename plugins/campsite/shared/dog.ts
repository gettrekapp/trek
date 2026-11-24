// The camp dog: its pixels (sprites dog/<pose>) (facing right; the client flips it), and where it runs
// next. It belongs to no session and does nothing but run about and get petted. Pure.
import type { Rect } from './pixels.ts'
import { sheetRects, sheetSize } from './spriteData.ts'
import { FIRE_EXTENT } from './fireSize.ts'
import { sheetScale } from './spriteScale.ts'

export const DOG_POSES = ['run', 'sit', 'happy'] as const
export type DogPose = (typeof DOG_POSES)[number]
export const DOG_FRAMES: Readonly<Record<DogPose, 2>> = { run: 2, sit: 2, happy: 2 }
export const DOG_GRID = { w: sheetSize('dog/run').w, h: sheetSize('dog/run').h } as const
/** At camp, its sheets' scale (sprites.json; every dog/* sheet shares it) */
export const DOG_SCALE = sheetScale('dog/run')
/** Its size on the strip (px) */
export const DOG_W = DOG_GRID.w * DOG_SCALE
export const DOG_H = DOG_GRID.h * DOG_SCALE

export const dogPixels = (pose: DogPose, frame = 0): Rect[] => sheetRects(`dog/${pose}`, frame)

/** How close to the strip's edges the dog runs */
export const DOG_EDGE = 24
/** The shortest run: anything less is a shuffle */
export const DOG_MIN_TRIP = 80
/** px per second */
export const DOG_SPEED = 130
/** The shortest and the longest sit between runs */
export const DOG_REST_MS: readonly [number, number] = [1500, 6000]
/** How often a trip goes to the fire, when it is lit */
const FIRE_ODDS = 0.25
/** Beside the fire, clear of its stones: its widest reach and 6 px (44 today) */
const FIRE_SIDE = FIRE_EXTENT + 6

export interface DogTrip {
  /** Where it runs to: its middle, in px from the strip's left edge */
  x: number
  /** How long the run takes; 0: it stays where it is */
  runMs: number
  /** How long it sits once there */
  restMs: number
}

/** Where it first sits: a quarter of the way into its range [left, right] (the middle, between the camp's buildings) */
export const dogStart = (right: number, left = 0): number => Math.max(left + DOG_EDGE, Math.round(left + (right - left) / 4))

/**
 * The dog's next run from `from` within its range [left, right] (the strip, or the middle between
 * the camp's buildings): now and then to the fire (`fireX`, when it is lit), otherwise anywhere.
 * `rand` gives numbers in [0, 1) (three are taken).
 */
export function dogTrip(rand: () => number, from: number, right: number, fireX?: number, left = 0): DogTrip {
  const toFire = rand() < FIRE_ODDS
  const anywhere = rand()
  const restMs = Math.round(DOG_REST_MS[0] + rand() * (DOG_REST_MS[1] - DOG_REST_MS[0]))
  const lo = left + DOG_EDGE
  const hi = right - DOG_EDGE
  // No room for a run either way from the middle: it stays, inside its range
  if (hi - lo < 2 * DOG_MIN_TRIP) return { x: Math.round(Math.min(Math.max(from, left), Math.max(left, right))), runMs: 0, restMs }
  const at = Math.min(Math.max(from, lo), hi)
  let x = lo + anywhere * (hi - lo)
  if (toFire && fireX !== undefined) {
    const beside = fireX + (at < fireX ? -FIRE_SIDE : FIRE_SIDE)
    if (Math.abs(beside - at) >= DOG_MIN_TRIP) x = beside
  }
  // Too near: a full run toward the side with more room
  if (Math.abs(x - at) < DOG_MIN_TRIP) x = at < (lo + hi) / 2 ? at + DOG_MIN_TRIP : at - DOG_MIN_TRIP
  x = Math.round(Math.min(Math.max(x, lo), hi))
  return { x, runMs: Math.round((Math.abs(x - from) / DOG_SPEED) * 1000), restMs }
}
