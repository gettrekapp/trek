// The trails' mountain on the Pixi strip (campsite part 3c): the peak and its zigzag path behind the
// fire, a sprite of the width that fits the middle (redrawn when the fire, the width or the palette changes), and a sprite per trail of the window's project,
// a flag in its worktree's tent colours on its stage's ledge (shared/mountain.ts), and the cairn of
// summits on the trailhead's shelf. A summit climbs: once the summited flag is planted, it goes from
// where it last stood below the summit up to the peak over CLIMB_MS (reduced motion: it is simply
// there). Under the ridge and the pines. Its colours follow the world's palette, with snow on its top
// in winter (part 3d-1; shared/scenery.ts's paletteMap).
import 'pixi.js/unsafe-eval'
import { Container, Sprite } from 'pixi.js'
import { CAIRN_GRID, CAIRN_SCALE, CLIMB_MS, FLAG_GRID, FLAG_SCALE, PLANTED, PLANTED_GRID, PLANTED_SCALE, PLANT_WAIT_MS, cairnBox, cairnRects, climbAt, flagBox, flagRects, flagSpots, mountain, type FlagSpot, type Mountain } from '../../../shared/mountain.ts'
import { paletteMap } from '../../../shared/scenery.ts'
import { SUMMIT, cairnSize } from '../../../shared/trails.ts'
import { SheetSet } from '../spriteTextures.ts'
import type { TextureCache } from '../textures.ts'
import type { Actor, StageSnapshot } from './types.ts'

export class MountainActor implements Actor {
  readonly root = new Container()
  private readonly peak = new Sprite()
  private readonly flags = new Container()
  private readonly cairn = new Sprite()
  private readonly textures: TextureCache
  /** The peak's texture, in the palette of the moment (freed as it changes) */
  private readonly sheets: SheetSet
  private key = ''
  private m: Mountain | null = null
  private spots: FlagSpot[] = []
  /** `${worktreeId}:${planted}` → its sprite */
  private readonly sprites = new Map<string, Sprite>()
  /** Where each flag last stood below the summit (its foot) */
  private readonly below = new Map<string, { x: number; y: number }>()
  private seq: number | null = null
  /** The summit being celebrated: since when it waits for its flag, and when the flag started up (null: not planted yet) */
  private climb: { worktreeId: string; asked: number; start: number | null } | null = null

  constructor(textures: TextureCache) {
    this.textures = textures
    this.sheets = new SheetSet(textures)
    this.root.addChild(this.peak, this.cairn, this.flags)
  }

  sync(s: StageSnapshot, t: number): void {
    const room = s.layout.width - s.edges.reserve.left - s.edges.reserve.right
    const map = paletteMap(s.palette)
    const m = s.layout.width > 0 ? mountain(s.layout.fireX, room) : null
    // Every scenery key's colour, so any key painted into a mountain sheet follows the palette
    const key = m ? `${m.sheet}:${m.x}:${Object.entries(map).join(',')}` : ''
    if (key !== this.key) {
      this.key = key
      this.m = m
      this.peak.visible = m !== null
      if (m) {
        this.peak.texture = this.sheets.get(m.sheet, 0, map)
        this.peak.position.set(m.x, m.y)
        this.peak.scale.set(m.scale)
      }
      this.sheets.swap()
    }
    const size = this.m ? cairnSize(s.summits) : 0
    this.cairn.visible = size > 0
    if (this.m && size > 0) {
      this.cairn.texture = this.textures.get(`cairn:${size}`, CAIRN_GRID.w, CAIRN_GRID.h, () => cairnRects(size))
      const box = cairnBox(this.m)
      this.cairn.position.set(box.x, box.y)
      this.cairn.scale.set(CAIRN_SCALE)
    }
    this.spots = this.m ? flagSpots(this.m, s.trails).flags : []
    const want = new Set(this.spots.map((f) => `${f.worktreeId}:${f.planted}`))
    for (const [k, sprite] of this.sprites) {
      if (want.has(k)) continue
      sprite.destroy()
      this.sprites.delete(k)
      // Its texture too (a planted flag never goes back; a gone worktree's colours aren't drawn again)
      this.textures.evict(`flag:${k}|`)
    }
    // Where a gone trail's flag last stood below the summit
    const present = new Set(s.trails.map((f) => f.worktreeId))
    for (const id of this.below.keys()) if (!present.has(id)) this.below.delete(id)
    for (const f of this.spots) {
      const k = `${f.worktreeId}:${f.planted}`
      if (!this.sprites.has(k)) {
        const { w, h } = f.planted ? PLANTED_GRID : FLAG_GRID
        const sprite = new Sprite(this.textures.get(`flag:${k}`, w, h, () => flagRects(f.worktreeId, f.planted)))
        sprite.scale.set(f.planted ? PLANTED_SCALE : FLAG_SCALE)
        this.sprites.set(k, sprite)
        this.flags.addChild(sprite)
      }
      if (f.stage < SUMMIT) this.below.set(f.worktreeId, { x: f.x, y: f.y })
    }
    // A new summit to celebrate (not under reduced motion: the flag is simply planted)
    if (s.summit && s.summit.seq !== this.seq) {
      this.seq = s.summit.seq
      this.climb = s.reduced ? null : { worktreeId: s.summit.worktreeId, asked: t, start: null }
    }
    if (this.climb) {
      const planted = this.spots.some((f) => f.planted && f.worktreeId === this.climb!.worktreeId)
      if (this.climb.start === null) {
        if (planted) this.climb.start = t
        else if (t - this.climb.asked > PLANT_WAIT_MS) this.climb = null
      } else if (!planted) this.climb = null // Its flag isn't drawn any more (its trail ended, or another project's window)
    }
  }

  frame(t: number, still: boolean): void {
    const climb = this.climb
    for (const f of this.spots) {
      const sprite = this.sprites.get(`${f.worktreeId}:${f.planted}`)
      if (!sprite) continue
      const box = flagBox(f)
      let x = box.x
      let y = box.y
      if (climb && climb.start !== null && f.planted && f.worktreeId === climb.worktreeId) {
        const ledge3 = this.m?.ledges[SUMMIT - 1]
        const from = this.below.get(f.worktreeId) ?? (ledge3 ? { x: ledge3.x, y: ledge3.y } : { x: f.x, y: f.y })
        const at = still ? null : climbAt(from, { x: f.x, y: f.y }, t - climb.start)
        if (at) {
          x = at.x
          y = at.y - PLANTED.h
        } else if (t - climb.start >= CLIMB_MS || still) this.climb = null
      }
      sprite.position.set(x, y)
    }
  }

  destroy(): void {
    this.sprites.clear()
    this.below.clear()
    this.m = null
  }
}
