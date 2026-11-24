// Pixi textures from the sprites (sprites.gen.ts by name), recoloured by a key map, cached in the stage's TextureCache.
import type { Texture } from 'pixi.js'
import { sheetRects, sheetSize } from '../../shared/spriteData.ts'
import type { TextureCache } from './textures.ts'

const mapKey = (map?: Readonly<Record<string, string>>): string => (map ? Object.entries(map).map(([k, v]) => `${k}>${v}`).join(',') : '')

export function sheetTexture(textures: TextureCache, name: string, frame = 0, map?: Readonly<Record<string, string>>, grey = false): Texture {
  const { w, h } = sheetSize(name)
  return textures.get(`sprite:${name}:${frame}:${mapKey(map)}`, w, h, () => sheetRects(name, frame, map), grey)
}
