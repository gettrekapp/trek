// Drawing the stage's boxes (shared/stage.ts) into Pixi Graphics.
import 'pixi.js/unsafe-eval'
import type { Graphics } from 'pixi.js'
import type { Box } from '../../shared/stage.ts'

export function drawBoxes(g: Graphics, boxes: readonly Box[]): Graphics {
  for (const b of boxes) g.rect(b.x, b.y, b.w, b.h).fill(b.fill)
  return g
}
