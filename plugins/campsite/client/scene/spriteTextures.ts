// Pixi textures from the sprites (sprites.gen.ts by name), recoloured by a key map, cached in the stage's TextureCache.
import type { Texture } from 'pixi.js'
import { sheetRects, sheetSize } from '../../shared/spriteData.ts'
import type { TextureCache } from './textures.ts'

const mapKey = (map?: Readonly<Record<string, string>>): string => (map ? Object.entries(map).map(([k, v]) => `${k}>${v}`).join(',') : '')
const keyOf = (name: string, frame: number, map?: Readonly<Record<string, string>>): string => `sprite:${name}:${frame}:${mapKey(map)}`

export function sheetTexture(textures: TextureCache, name: string, frame = 0, map?: Readonly<Record<string, string>>, grey = false): Texture {
  const { w, h } = sheetSize(name)
  return textures.get(keyOf(name, frame, map), w, h, () => sheetRects(name, frame, map), grey)
}

/**
 * The sheet textures one actor's pieces hold where the colours keep changing (the world's palette
 * blends through the day): `get` as sheetTexture, then `swap` once the pieces hold their new
 * textures, which frees every texture taken before but not since. Use it only for sheets and maps no
 * other actor draws.
 */
export class SheetSet {
  private readonly textures: TextureCache
  private held = new Set<string>()
  private next = new Set<string>()

  constructor(textures: TextureCache) {
    this.textures = textures
  }

  get(name: string, frame = 0, map?: Readonly<Record<string, string>>): Texture {
    this.next.add(keyOf(name, frame, map))
    return sheetTexture(this.textures, name, frame, map)
  }

  swap(): void {
    for (const k of this.held) if (!this.next.has(k)) this.textures.evict(`${k}|`)
    this.held = this.next
    this.next = new Set()
  }
}
