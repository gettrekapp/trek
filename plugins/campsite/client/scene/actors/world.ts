// The world on the Pixi strip (campsite part 3d-1): the backdrop's sprites in the world's palette
// (shared/scenery.ts: the sky's colour, its stars and the moon behind the mountain; the ridge's tiles
// with winter's snow, the pines and the ground's tiles in front of it), redrawn only when the strip's
// width or the world's key changes (never per frame); spring's flowers on the ground, redrawn with
// the layout; and fog's bands low over the camp, drifting (still under reduced motion).
import 'pixi.js/unsafe-eval'
import { Container, Graphics, Sprite } from 'pixi.js'
import type { CampLayout } from '../../../shared/layout.ts'
import { backdropPieces, inSky, type Piece } from '../../../shared/scenery.ts'
import { sheetSize } from '../../../shared/spriteData.ts'
import { STAGE_H } from '../../../shared/stage.ts'
import { FOG_BANDS, flowers, fogWidth, fogX } from '../../../shared/touches.ts'
import { worldKey } from '../../../shared/world.ts'
import { SheetSet, sheetTexture } from '../spriteTextures.ts'
import type { TextureCache } from '../textures.ts'
import type { Actor, StageSnapshot } from './types.ts'

/** Fog's colour, and how much of each band's alpha shows at night (darker air) */
const FOG = '#b4b8c4'
const FOG_NIGHT = 0.7

/** Empties a layer of sprites */
const clearSprites = (c: Container): void => {
  for (const child of c.removeChildren()) child.destroy()
}

export class WorldActor implements Actor {
  /** The sky, behind the mountain: its colour, then the stars, the moon and its bite */
  readonly sky = new Container()
  private readonly skyFill = new Graphics()
  private readonly skyPieces = new Container()
  /** The ridge, the pines and the ground, in front of the mountain */
  readonly land = new Container()
  /** Spring's flowers, on the ground (under the buildings and the camps) */
  readonly ground = new Container()
  /** Fog's bands, over the camp */
  readonly fog = new Container()
  /** Two sprites a band */
  private readonly bands: Sprite[] = []
  private key = ''
  private width = 0
  /** The layout and season the flowers were drawn for */
  private flowersFor: CampLayout | null = null
  private spring = false
  private readonly textures: TextureCache
  /** The backdrop's textures, in the palette of the moment (freed as it changes) */
  private readonly sheets: SheetSet

  constructor(textures: TextureCache) {
    this.textures = textures
    this.sheets = new SheetSet(textures)
    this.sky.addChild(this.skyFill, this.skyPieces)
    for (const band of FOG_BANDS) {
      for (let copy = 0; copy < 2; copy++) {
        const sprite = new Sprite(textures.fog())
        sprite.tint = FOG
        sprite.alpha = band.alpha
        this.bands.push(sprite)
        this.fog.addChild(sprite)
      }
    }
    this.fog.visible = false
  }

  sync(s: StageSnapshot): void {
    const width = s.layout.width
    const key = `${width}:${worldKey(s.world)}`
    if (key !== this.key) {
      this.key = key
      this.width = width
      this.drawBackdrop(width, s)
      const night = s.world.phase === 'night' ? FOG_NIGHT : 1
      this.bands.forEach((sprite, i) => {
        const band = FOG_BANDS[i >> 1]
        sprite.alpha = band.alpha * night
        sprite.setSize(fogWidth(width), band.h)
        sprite.y = band.y
      })
    }
    this.fog.visible = s.world.weather === 'fog' && width > 0
    const spring = s.world.season === 'spring'
    if (s.layout !== this.flowersFor || spring !== this.spring) {
      this.flowersFor = s.layout
      this.spring = spring
      clearSprites(this.ground)
      if (spring)
        for (const f of flowers(s.layout, s.edges)) {
          const sprite = new Sprite(sheetTexture(this.textures, f.sheet, 0, f.map))
          // Mirrored about its box: scaled −1 from its right edge
          sprite.scale.set(f.mirrored ? -f.scale : f.scale, f.scale)
          sprite.position.set(f.mirrored ? f.x + sheetSize(f.sheet).w * f.scale : f.x, f.y)
          this.ground.addChild(sprite)
        }
    }
  }

  /** The sky's colour over the strip, and a sprite per backdrop piece: the sky's behind the mountain, the rest in front, each in drawing order */
  private drawBackdrop(width: number, s: StageSnapshot): void {
    this.skyFill.clear()
    this.skyFill.rect(0, 0, width, STAGE_H).fill(s.palette.sky)
    clearSprites(this.skyPieces)
    clearSprites(this.land)
    const place = (piece: Piece): Sprite => {
      const sprite = new Sprite(this.sheets.get(piece.sheet, 0, piece.map))
      sprite.position.set(piece.x, piece.y)
      sprite.scale.set(piece.scale)
      sprite.alpha = piece.alpha
      return sprite
    }
    for (const piece of backdropPieces(width, s.palette)) (inSky(piece) ? this.skyPieces : this.land).addChild(place(piece))
    this.sheets.swap()
  }

  frame(t: number, still: boolean): void {
    if (!this.fog.visible) return
    for (let i = 0; i < this.bands.length; i++) {
      this.bands[i].x = fogX(FOG_BANDS[i >> 1], (i & 1) as 0 | 1, this.width, t, still)
    }
  }

  destroy(): void {
    this.bands.length = 0
    this.flowersFor = null
  }
}
