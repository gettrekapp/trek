// The Simulator column's event → input message logic (iOS Simulator S2), pure so it runs under node --test: one finger
// from the pointer (moves coalesced to one per animation frame, the latest wins), the wheel as a synthetic swipe, keys
// as HID usages while the canvas has focus, and paste as text. SimColumn.tsx maps DOM events to frame fractions and
// calls in; `send` goes to the controller, which drops anything while the stream isn't live.
import { truncateText, type SimInput, type SimOrientation } from '../shared/input.ts'
import { usageFor } from './keymap.ts'
import { createWheelSwipe } from './pointer.ts'

type Point = { x: number; y: number }

export interface InputHandlerDeps {
  send(msg: SimInput): void
  raf(fn: () => void): unknown
  cancelRaf(id: unknown): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

/** The KeyboardEvent fields read here */
export interface KeyLike { code: string; repeat?: boolean; metaKey?: boolean; ctrlKey?: boolean }

/**
 * 'handled': sent (or a swallowed auto-repeat) — preventDefault. 'escape': not sent — the column blurs the canvas.
 * 'ignored': not a key the simulator gets (or the paste shortcut) — leave the event alone.
 */
export type KeyResult = 'handled' | 'escape' | 'ignored'

export interface InputHandlers {
  /** A primary-button down at a frame fraction (null: outside the picture, ignored). True when a touch began. */
  pointerDown(p: Point | null): boolean
  /** While a touch is down: the clamped fraction; sent on the next animation frame */
  pointerMove(p: Point): void
  /** Up, cancel or lost capture: at `p`, or the last point without one. No-op without a touch. */
  pointerUp(p?: Point): void
  pointerActive(): boolean
  /**
   * Pixel deltas (wheelPixels); `frameCss` the picture's on-screen size. `p`: where the pointer is (null outside the
   * picture: no swipe starts there, one under way goes on). Ignored while a real touch is down.
   */
  wheel(p: Point | null, deltaX: number, deltaY: number, frameCss: { width: number; height: number }): void
  keyDown(e: KeyLike): KeyResult
  keyUp(e: KeyLike): KeyResult
  /** The canvas lost focus: key-ups for the keys still down */
  blur(): void
  /** True when something was sent */
  paste(text: string): boolean
  /** Unmount: lifts the finger, the swipe and the keys */
  dispose(): void
}

export function createInputHandlers(deps: InputHandlerDeps): InputHandlers {
  const swipe = createWheelSwipe({ send: deps.send, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout })
  let finger: Point | null = null
  let pendingMove: Point | null = null
  let frame: unknown = null
  /** usage → down; insertion order is the release order */
  const keysDown = new Set<number>()

  const cancelFrame = (): void => {
    if (frame !== null) deps.cancelRaf(frame)
    frame = null
    pendingMove = null
  }
  const flushMove = (): void => {
    frame = null
    const p = pendingMove
    pendingMove = null
    if (!finger || !p) return
    finger = p
    deps.send({ t: 'touch', phase: 'move', x: p.x, y: p.y })
  }
  const lift = (p?: Point): void => {
    if (!finger) return
    const at = p ?? pendingMove ?? finger
    cancelFrame()
    finger = null
    deps.send({ t: 'touch', phase: 'up', x: at.x, y: at.y })
  }
  const releaseKeys = (): void => {
    const keys = [...keysDown]
    keysDown.clear()
    for (const usage of keys) deps.send({ t: 'key', dir: 'up', usage })
  }

  return {
    pointerDown(p) {
      if (!p || finger) return false
      swipe.end()
      finger = p
      deps.send({ t: 'touch', phase: 'down', x: p.x, y: p.y })
      return true
    },
    pointerMove(p) {
      if (!finger) return
      pendingMove = p
      if (frame === null) frame = deps.raf(flushMove)
    },
    pointerUp: lift,
    pointerActive: () => finger !== null,
    wheel(p, deltaX, deltaY, frameCss) {
      if (finger || (!p && !swipe.active())) return
      swipe.wheel(p ?? { x: 0, y: 0 }, deltaX, deltaY, frameCss)
    },
    keyDown(e) {
      if (e.code === 'Escape') return 'escape'
      // Cmd/Ctrl+V stays a paste (the paste event sends the text)
      if (e.code === 'KeyV' && (e.metaKey || e.ctrlKey)) return 'ignored'
      const usage = usageFor(e.code)
      if (usage === null) return 'ignored'
      // iOS repeats a held key itself
      if (e.repeat || keysDown.has(usage)) return 'handled'
      keysDown.add(usage)
      deps.send({ t: 'key', dir: 'down', usage })
      return 'handled'
    },
    keyUp(e) {
      const usage = usageFor(e.code)
      if (usage === null || !keysDown.has(usage)) return 'ignored'
      keysDown.delete(usage)
      deps.send({ t: 'key', dir: 'up', usage })
      return 'handled'
    },
    blur: releaseKeys,
    paste(text) {
      const t = truncateText(text)
      if (!t) return false
      deps.send({ t: 'text', text: t })
      return true
    },
    dispose() {
      lift()
      swipe.end()
      releaseKeys()
    }
  }
}

/** The Rotate button: portrait ↔ landscapeLeft; with Shift, to landscapeRight (and from there back to portrait) */
export function rotateNext(current: SimOrientation, shift: boolean): SimOrientation {
  if (shift) return current === 'landscapeRight' ? 'portrait' : 'landscapeRight'
  return current === 'portrait' || current === 'portraitUpsideDown' ? 'landscapeLeft' : 'portrait'
}
