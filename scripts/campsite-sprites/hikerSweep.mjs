// scripts/campsite-sprites/hikerSweep.mjs — every hiker the code draws, for the sprite parity tests:
// compose(look, pose, frame, gear) → Rect[] must draw as pixels() does. Deleted in part 2.
import assert from 'node:assert/strict'
import { FRAMES, POSES, pixels } from '../../plugins/campsite/shared/pixels.ts'
import { HATS, JACKETS, kitOf } from '../../plugins/campsite/shared/hiker.ts'
import { rasterize } from '../../plugins/campsite/shared/stage.ts'
import { KEYS } from './hikerLayers.mjs'

/** Every kit: none, then all 256 tier mixes (0000 is a kit with nothing in it) */
export const KITS = [null, ...Array.from({ length: 256 }, (_, n) => kitOf(n.toString(4).padStart(4, '0')))]
export const GEARS = ['pole', 'map', 'mug', 'compass']
const LOOKS = [
  { jacket: JACKETS.codex, hat: 'none', hatColor: '#d4a017', hair: '#8a3b1c', skin: '#6e4527', beard: false, pack: '#c08a2e', gear: 'pole', pants: '#77634f' },
  { jacket: KEYS.jacket, hat: 'none', hatColor: KEYS.hatColor, hair: KEYS.hair, skin: KEYS.skin, beard: false, pack: KEYS.pack, gear: 'pole', pants: KEYS.pants }
]

/** Every hat × beard × kit × pose × frame (held: the look's mug), and every held gear × pose for a few kits; returns how many were checked */
export function sweepHikers(compose) {
  let n = 0
  const check = (look, pose, f, gear) => {
    const want = Buffer.from(rasterize(pixels(look, pose, f, gear), 12, 16))
    const got = Buffer.from(rasterize(compose(look, pose, f, gear), 12, 16))
    if (!want.equals(got)) assert.fail(`differs: ${JSON.stringify({ look, pose, f, gear })}`)
    n++
  }
  for (const base of LOOKS)
    for (const hat of HATS)
      for (const beard of [false, true])
        for (const kit of KITS) {
          const look = kit ? { ...base, hat, beard, gear: 'mug', kit } : { ...base, hat, beard, gear: 'mug' }
          for (const pose of POSES) for (let f = 0; f < FRAMES[pose]; f++) check(look, pose, f, undefined)
        }
  for (const kit of [null, kitOf('3333'), kitOf('1212')])
    for (const gear of GEARS)
      for (const held of [undefined, 'none', ...GEARS]) {
        const look = kit ? { ...LOOKS[0], gear, kit } : { ...LOOKS[0], gear }
        for (const pose of POSES) for (let f = 0; f < FRAMES[pose]; f++) check(look, pose, f, held)
      }
  return n
}
