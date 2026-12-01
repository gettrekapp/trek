// Pointer mapping for the simulator picture, and a wheel-to-swipe synthesizer.

import type { SimInput } from '../shared/input.ts'

type TouchMessage = Extract<SimInput, { t: 'touch' }>

// Where a pointer lands on the simulator picture: the canvas shows the frame scaled to fit (object-fit: contain), so
// map through the letterboxed image rect. Returns fractions of the frame, or null outside it.
export interface Rect { left: number; top: number; width: number; height: number }
// `canvas` must be the element's content box (keep the canvas free of border and padding). With `clamp`, a point
// outside the picture returns the clamped fraction instead of null (for drags that leave the picture).
export function frameFraction(clientX: number, clientY: number, canvas: Rect, frame: { width: number; height: number }, opts: { clamp?: boolean } = {}): { x: number; y: number } | null {
  if (!frame.width || !frame.height || !canvas.width || !canvas.height) return null
  const scale = Math.min(canvas.width / frame.width, canvas.height / frame.height)
  const w = frame.width * scale, h = frame.height * scale
  const left = canvas.left + (canvas.width - w) / 2, top = canvas.top + (canvas.height - h) / 2
  const x = (clientX - left) / w, y = (clientY - top) / h
  const EPS = 1e-9
  if (!opts.clamp && (x < -EPS || x > 1 + EPS || y < -EPS || y > 1 + EPS)) return null
  return { x: clamp01(x), y: clamp01(y) }
}
// Wheel deltas arrive in pixels (mode 0), lines (1) or pages (2); convert to CSS pixels. pageCss: the page size on the axis.
export const wheelPixels = (d: number, mode: number, pageCss: number): number => mode === 1 ? d * 16 : mode === 2 ? d * pageCss : d
export const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

export interface WheelSwipeOptions {
  send: (msg: TouchMessage) => void
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: any) => void
  idleMs?: number
}
export interface WheelSwipe {
  // Callers pass pixel deltas (convert with wheelPixels). Non-finite deltas count as 0.
  // p: the pointer's frame fraction on the first event of a swipe; later events move the virtual finger by the deltas.
  wheel(p: { x: number; y: number }, deltaX: number, deltaY: number, frameCss: { width: number; height: number }): void
  // Lift an active swipe now (a real pointer down, blur, unmount). No-op when idle.
  end(): void
  active(): boolean
}

export function createWheelSwipe(opts: WheelSwipeOptions): WheelSwipe {
  const idleMs = opts.idleMs ?? 120
  let pos: { x: number; y: number } | null = null
  let timer: unknown = null
  const lift = () => {
    if (timer !== null) { opts.clearTimeout(timer); timer = null }
    if (!pos) return
    const last = pos
    pos = null
    opts.send({ t: 'touch', phase: 'up', x: last.x, y: last.y })
  }
  return {
    wheel(p, deltaX, deltaY, frameCss) {
      if (!pos) {
        pos = { x: clamp01(p.x), y: clamp01(p.y) }
        opts.send({ t: 'touch', phase: 'down', x: pos.x, y: pos.y })
      }
      const dx = Number.isFinite(deltaX) ? deltaX : 0, dy = Number.isFinite(deltaY) ? deltaY : 0
      pos = {
        x: clamp01(pos.x - (frameCss.width ? dx / frameCss.width : 0)),
        y: clamp01(pos.y - (frameCss.height ? dy / frameCss.height : 0)),
      }
      opts.send({ t: 'touch', phase: 'move', x: pos.x, y: pos.y })
      if (timer !== null) opts.clearTimeout(timer)
      timer = opts.setTimeout(lift, idleMs)
    },
    end: lift,
    active: () => pos !== null,
  }
}
