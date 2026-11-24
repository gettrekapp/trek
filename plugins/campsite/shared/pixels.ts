// A hiker as pixels, composed from its sprites (sprites/hikers/…, see sprites/README.md): rectangles
// on a 12×16 grid for a look, a pose and a frame. The client draws them as SVG; two-frame poses
// alternate by CSS. A crew member's gear (the look's `kit`, campsite part 3b) shows on it: a bigger
// pack by tier, boots by tier, a tier hat in place of the look's, and a tool strapped to the pack. Pure.
import type { Rect } from './cells.ts'
import { kitKey, type Gear, type Look } from './hiker.ts'
import { hikerRects } from './spriteData.ts'

export type { Rect } from './cells.ts'
export { shade } from './cells.ts'

export const POSES = ['stand', 'walk', 'wave', 'cheer', 'sit', 'sleep', 'map', 'chop', 'tent', 'fire', 'binoculars', 'radio', 'think'] as const
export type Pose = (typeof POSES)[number]
export const FRAMES: Readonly<Record<Pose, 1 | 2>> = { stand: 1, walk: 2, wave: 2, cheer: 1, sit: 1, sleep: 2, map: 1, chop: 2, tent: 2, fire: 2, binoculars: 1, radio: 2, think: 1 }

/** Composed hikers by look, pose, frame and gear (a session's hiker is drawn many times); cleared when it grows past MEMO_MAX */
const memo = new Map<string, readonly Rect[]>()
const MEMO_MAX = 2000

/** `gear`: what the hands hold instead of the look's own ('none': empty-handed). The same (read-only) array for the same hiker, whatever order its kit's tiers are in */
export function pixels(look: Look, pose: Pose, frame = 0, gear?: Gear | 'none'): readonly Rect[] {
  const key = `${JSON.stringify({ ...look, kit: undefined })}|${kitKey(look.kit)}|${pose}|${frame}|${gear ?? ''}`
  const hit = memo.get(key)
  if (hit) return hit
  if (memo.size >= MEMO_MAX) memo.clear()
  const rects = hikerRects(look, pose, frame, gear)
  memo.set(key, rects)
  return rects
}
