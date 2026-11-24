// The campfire on the Pixi strip, from its sprites (shared/scenery.ts's firePieces): its hearth and
// embers (moved when the fire moves), three flames that flicker (each scaled up from its bottom),
// and the glow under the camp. Lit (embers and glow) while anyone is at camp. The fire ring's tiers (part 3a) add stones around the hearth. Sparks rise from it for a few seconds after a
// summit (part 3c; not under reduced motion). The glow's size follows the time of day (part 3d-1).
import 'pixi.js/unsafe-eval'
import { Container, Graphics, Sprite } from 'pixi.js'
import { fireRing } from '../../../shared/buildingPixels.ts'
import { SPARK_MS, sparksAt } from '../../../shared/mountain.ts'
import { firePieces } from '../../../shared/scenery.ts'
import { sheetSize } from '../../../shared/spriteData.ts'
import { flameScale, glowBox } from '../../../shared/stage.ts'
import { drawBoxes } from '../draw.ts'
import { sheetTexture } from '../spriteTextures.ts'
import type { TextureCache } from '../textures.ts'
import type { Actor, StageSnapshot } from './types.ts'

export class FireActor implements Actor {
  /** The glow, a layer of its own under the tents */
  readonly glow: Sprite
  /** The hearth (and the ring's stones over it), flames and embers */
  readonly root = new Container()
  private readonly hearth: Sprite
  private readonly ring = new Graphics()
  private readonly flames: Sprite[]
  /** Each flame's sheet's scale (its flicker scales its height on top) */
  private readonly flameScales: number[]
  private readonly embers = new Container()
  private readonly sparks = new Graphics()
  private hearthKey = ''
  /** The fire's pieces have been placed */
  private placed = false
  private snapshot: StageSnapshot | null = null
  private seq: number | null = null
  /** When the last summit's sparks started (null: none rising) */
  private sparkStart: number | null = null
  /** Sparks are drawn (cleared once, when they stop) */
  private sparked = false

  constructor(textures: TextureCache) {
    this.glow = new Sprite(textures.glow())
    const pieces = firePieces(0)
    this.hearth = new Sprite(sheetTexture(textures, pieces.hearth.sheet))
    this.hearth.scale.set(pieces.hearth.scale)
    // Anchored at their bottoms: a flame grows upward from where it stands
    this.flames = pieces.flames.map((f) => {
      const sprite = new Sprite(sheetTexture(textures, f.sheet))
      sprite.anchor.set(0, 1)
      sprite.scale.set(f.scale)
      sprite.visible = false
      return sprite
    })
    this.flameScales = pieces.flames.map((f) => f.scale)
    for (const e of pieces.embers) {
      const ember = new Sprite(sheetTexture(textures, e.sheet))
      ember.scale.set(e.scale)
      this.embers.addChild(ember)
    }
    this.root.addChild(this.hearth, this.ring, ...this.flames, this.embers, this.sparks)
  }

  sync(s: StageSnapshot, t: number): void {
    this.snapshot = s
    if (s.summit && s.summit.seq !== this.seq) {
      this.seq = s.summit.seq
      this.sparkStart = s.reduced ? null : t
    }
    const tier = s.built.fire
    const hearthKey = `${s.layout.fireX}:${tier}`
    if (hearthKey !== this.hearthKey) {
      this.hearthKey = hearthKey
      const pieces = firePieces(s.layout.fireX)
      this.hearth.position.set(pieces.hearth.x, pieces.hearth.y)
      this.ring.clear()
      drawBoxes(this.ring, fireRing(s.layout.fireX, tier))
      pieces.embers.forEach((e, i) => this.embers.children[i].position.set(e.x, e.y))
      pieces.flames.forEach((f, i) => this.flames[i].position.set(f.x, f.y + sheetSize(f.sheet).h * f.scale))
      this.placed = true
    }
    // The glow reaches further at night, less by day (part 3d-1): scaled about its middle (×1 at dusk, where it always was)
    if (this.placed) {
      const g = s.palette.glow
      const box = glowBox(s.layout.fireX)
      this.glow.setSize(box.w * g, box.h * g)
      this.glow.position.set(box.x + (box.w * (1 - g)) / 2, box.y + (box.h * (1 - g)) / 2)
    }
    const lit = s.sessions.length > 0
    this.glow.visible = lit
    this.embers.visible = lit
  }

  frame(t: number, still: boolean): void {
    if (this.sparked) {
      this.sparks.clear()
      this.sparked = false
    }
    if (this.sparkStart !== null && this.snapshot) {
      const age = t - this.sparkStart
      if (still || age >= SPARK_MS) this.sparkStart = null
      else
        for (const p of sparksAt(this.snapshot.layout.fireX, age)) {
          this.sparks.rect(p.x, p.y, p.w, p.h).fill({ color: p.fill, alpha: p.alpha })
          this.sparked = true
        }
    }
    const s = this.snapshot
    const lit = !!s && s.sessions.length > 0 && this.placed
    this.flames.forEach((sprite, i) => {
      sprite.visible = lit
      if (lit) sprite.scale.y = this.flameScales[i] * (still ? 1 : flameScale(i, t))
    })
  }

  destroy(): void {
    this.placed = false
    this.snapshot = null
  }
}
