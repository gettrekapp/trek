// The scale each sheet draws at on the strip: sprites.json's `scale` (1 when left out). Reads
// spriteMeta.gen.ts only, never the sheets, so the server's modules can use it. Pure.
import { scaleOf } from './sprites.ts'
import { META } from './spriteMeta.gen.ts'

/** Strip px per art cell for a sheet */
export function sheetScale(name: string): number {
  if (!Object.hasOwn(META.sheets, name)) throw new Error(`campsite: no sprite ${name}`)
  return scaleOf(META.sheets[name])
}
