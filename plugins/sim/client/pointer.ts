// Pointer mapping for the simulator picture, and a wheel-to-swipe synthesizer.

// Local structural type; switch to `SimInput` from ../shared/input.ts once it lands.
type TouchMessage = { t: 'touch'; phase: 'down' | 'move' | 'up'; x: number; y: number }

// Where a pointer lands on the simulator picture: the canvas shows the frame scaled to fit (object-fit: contain), so
// map through the letterboxed image rect. Returns fractions of the frame, or null outside it.
export interface Rect { left: number; top: number; width: number; height: number }
export function frameFraction(clientX: number, clientY: number, canvas: Rect, frame: { width: number; height: number }): { x: number; y: number } | null {
  if (!frame.width || !frame.height || !canvas.width || !canvas.height) return null
  const scale = Math.min(canvas.width / frame.width, canvas.height / frame.height)
  const w = frame.width * scale, h = frame.height * scale
  const left = canvas.left + (canvas.width - w) / 2, top = canvas.top + (canvas.height - h) / 2
  const x = (clientX - left) / w, y = (clientY - top) / h
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y }
}
export const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

export interface WheelSwipeOptions {
  send: (msg: TouchMessage) => void
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: any) => void
  idleMs?: number
}
export interface WheelSwipe {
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
      pos = {
        x: clamp01(pos.x - (frameCss.width ? deltaX / frameCss.width : 0)),
        y: clamp01(pos.y - (frameCss.height ? deltaY / frameCss.height : 0)),
      }
      opts.send({ t: 'touch', phase: 'move', x: pos.x, y: pos.y })
      if (timer !== null) opts.clearTimeout(timer)
      timer = opts.setTimeout(lift, idleMs)
    },
    end: lift,
    active: () => pos !== null,
  }
}
