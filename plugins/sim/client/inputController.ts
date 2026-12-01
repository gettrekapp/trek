// The Simulator column's event → input message logic (iOS Simulator S2), pure so it runs under node --test: one finger
// from the pointer (moves coalesced to one per animation frame, the latest wins), the wheel as a synthetic swipe, keys
// as HID usages while the canvas has focus, and paste as text. SimColumn.tsx maps DOM events to frame fractions and
// calls in; `send` goes to the controller, which drops anything while the stream isn't live.
//
// Keys, while the canvas has focus and the stream is live: every mapped key goes to the simulator — Tab and the arrows
// too (focus stays on the canvas) — except Escape, which leaves (the column blurs the canvas). Modifiers are not sent
// on their own: Shift, Alt (and Control on macOS) go down on the device right before the next key that needs them, and
// up when released. The platform's shortcut modifier (Cmd on macOS, Control elsewhere) is never held on the device:
// with it, only A, C, X and Z go to the simulator, each as one Cmd combo (Cmd down, key down, key up, Cmd up); every
// other combo is left to Trek (Cmd+W, Cmd+T, …) and Cmd+V to the paste event.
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
  /** macOS: Cmd is the shortcut modifier (Control otherwise) */
  mac: boolean
}

/** The KeyboardEvent fields read here */
export interface KeyLike {
  code: string
  repeat?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
  keyCode?: number
  /** AltGr on Windows arrives as Control+Alt: it types characters, it is not a shortcut */
  getModifierState?(key: string): boolean
}

/**
 * 'handled': sent (or swallowed) — preventDefault. 'escape': not sent — the column blurs the canvas.
 * 'ignored': not for the simulator (not live, an IME, a Trek shortcut, Cmd+V) — leave the event alone.
 */
export type KeyResult = 'handled' | 'escape' | 'ignored'

export interface InputHandlers {
  /** Live (streaming with a frame) or not; going not-live releases everything */
  setEnabled(enabled: boolean): void
  /** A primary-button down at a frame fraction (null: outside the picture, ignored). True when a touch began. */
  pointerDown(p: Point | null): boolean
  /**
   * While a touch is down: the clamped fraction; sent on the next animation frame. `buttons` (PointerEvent.buttons):
   * without the primary button the touch ends here (an up the canvas never saw).
   */
  pointerMove(p: Point, buttons?: number): void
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
  /** The canvas lost focus: key-ups for everything down on the device */
  blur(): void
  /** True when something was sent */
  paste(text: string): boolean
  /** Unmount: lifts the finger, the swipe and the keys */
  dispose(): void
}

const CMD = 0xe3
const COMBO_KEYS = new Set(['KeyA', 'KeyC', 'KeyX', 'KeyZ'])
const isModifier = (usage: number): boolean => usage >= 0xe0 && usage <= 0xe7
type ModFlag = 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'
/** Each modifier's flag and its usages, left first */
const MODIFIERS: Array<{ flag: ModFlag; usages: [number, number] }> = [
  { flag: 'ctrlKey', usages: [0xe0, 0xe4] },
  { flag: 'shiftKey', usages: [0xe1, 0xe5] },
  { flag: 'altKey', usages: [0xe2, 0xe6] },
  { flag: 'metaKey', usages: [0xe3, 0xe7] }
]

export function createInputHandlers(deps: InputHandlerDeps): InputHandlers {
  const swipe = createWheelSwipe({ send: deps.send, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout })
  const shortcutFlag: ModFlag = deps.mac ? 'metaKey' : 'ctrlKey'
  /** Modifiers that go to the device with the next key: Shift, Alt, and Control on macOS */
  const shortcutUsages: number[] = MODIFIERS.find((m) => m.flag === shortcutFlag)!.usages
  const sentModifiers = MODIFIERS.filter((m) => m.flag === 'shiftKey' || m.flag === 'altKey' || (deps.mac && m.flag === 'ctrlKey'))
  let enabled = false
  let finger: Point | null = null
  let pendingMove: Point | null = null
  let frame: unknown = null
  /** Usages down on the device; insertion order is the release order */
  const deviceDown = new Set<number>()
  /** Modifier usages held here (not necessarily sent) */
  const held = new Set<number>()
  /** Non-modifier keys whose down was taken (sent, or sent as a combo): their repeats and ups are ours */
  const taken = new Set<number>()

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
  const keyDownOnDevice = (usage: number): void => {
    deviceDown.add(usage)
    deps.send({ t: 'key', dir: 'down', usage })
  }
  const keyUpOnDevice = (usage: number): void => {
    if (!deviceDown.delete(usage)) return
    deps.send({ t: 'key', dir: 'up', usage })
  }
  const releaseKeys = (): void => {
    const keys = [...deviceDown]
    deviceDown.clear()
    held.clear()
    taken.clear()
    for (const usage of keys) deps.send({ t: 'key', dir: 'up', usage })
  }
  /** Before a key goes down: the device's Shift/Alt(/Control) match the event's flags */
  const syncModifiers = (e: KeyLike): void => {
    for (const { flag, usages } of sentModifiers) {
      if (e[flag]) {
        const mine = usages.filter((u) => held.has(u))
        // Held before the canvas had focus (its keydown unseen): the left usage stands in, not marked held here
        if (mine.length === 0) mine.push(usages[0])
        for (const u of mine) if (!deviceDown.has(u)) keyDownOnDevice(u)
      } else {
        // Released where we didn't see it (outside the window)
        for (const u of usages) { held.delete(u); keyUpOnDevice(u) }
      }
    }
  }
  const releaseModifiersOnDevice = (): void => {
    for (const u of [...deviceDown]) if (isModifier(u)) keyUpOnDevice(u)
  }

  const handlers: InputHandlers = {
    setEnabled(next) {
      if (enabled === next) return
      enabled = next
      if (!next) handlers.dispose()
    },
    pointerDown(p) {
      if (!enabled || !p || finger) return false
      swipe.end()
      finger = p
      deps.send({ t: 'touch', phase: 'down', x: p.x, y: p.y })
      return true
    },
    pointerMove(p, buttons) {
      if (!finger) return
      if (buttons !== undefined && (buttons & 1) === 0) { lift(p); return }
      pendingMove = p
      if (frame === null) frame = deps.raf(flushMove)
    },
    pointerUp: lift,
    pointerActive: () => finger !== null,
    wheel(p, deltaX, deltaY, frameCss) {
      if (!enabled || finger || (!p && !swipe.active())) return
      swipe.wheel(p ?? { x: 0, y: 0 }, deltaX, deltaY, frameCss)
    },
    keyDown(e) {
      // An IME is composing: the keys are its own
      if (e.isComposing || e.keyCode === 229) return 'ignored'
      if (e.code === 'Escape') return 'escape'
      if (!enabled) return 'ignored'
      const usage = usageFor(e.code)
      if (usage === null) return 'ignored'
      if (isModifier(usage)) {
        // Held here; sent with the next key that needs it. The shortcut modifier's own down is left alone (Trek's menus).
        held.add(usage)
        if (!shortcutUsages.includes(usage)) return 'handled'
        // Keys held from before: their ups are lost under the shortcut modifier on macOS, so they go up now
        for (const u of [...deviceDown]) if (!isModifier(u)) keyUpOnDevice(u)
        taken.clear()
        return 'ignored'
      }
      const shortcut = e[shortcutFlag] === true && e.getModifierState?.('AltGraph') !== true
      // A combo key is never `taken`: macOS sends no keyup for a letter released while Cmd is down
      if (shortcut && COMBO_KEYS.has(e.code)) {
        if (e.repeat) return 'handled'
        syncModifiers(e)
        deps.send({ t: 'key', dir: 'down', usage: CMD })
        deps.send({ t: 'key', dir: 'down', usage })
        deps.send({ t: 'key', dir: 'up', usage })
        deps.send({ t: 'key', dir: 'up', usage: CMD })
        return 'handled'
      }
      if (e.repeat || taken.has(usage)) {
        if (!taken.has(usage)) return 'ignored'
        // The simulator doesn't repeat a held HID key: each OS repeat is an up and a down (the key stays down)
        if (e.repeat) {
          keyUpOnDevice(usage)
          syncModifiers(e)
          keyDownOnDevice(usage)
        }
        return 'handled'
      }
      if (shortcut) return 'ignored'
      taken.add(usage)
      syncModifiers(e)
      keyDownOnDevice(usage)
      return 'handled'
    },
    keyUp(e) {
      const usage = usageFor(e.code)
      if (usage === null) return 'ignored'
      if (isModifier(usage)) {
        const was = held.delete(usage) || deviceDown.has(usage)
        // Once neither side is held here, neither stays down on the device (one may have been sent for the other)
        const pair = MODIFIERS.find((m) => m.usages.includes(usage))!.usages
        if (!pair.some((u) => held.has(u))) for (const u of pair) keyUpOnDevice(u)
        else keyUpOnDevice(usage)
        return was ? 'handled' : 'ignored'
      }
      if (!taken.delete(usage)) return 'ignored'
      keyUpOnDevice(usage)
      return 'handled'
    },
    blur: releaseKeys,
    paste(text) {
      if (!enabled) return false
      const t = truncateText(text)
      if (!t) return false
      // Typed text must not arrive with Shift or Alt held on the device
      releaseModifiersOnDevice()
      deps.send({ t: 'text', text: t })
      return true
    },
    dispose() {
      lift()
      swipe.end()
      releaseKeys()
    }
  }
  return handlers
}

/** The Rotate button: portrait ↔ landscapeLeft; with Shift, to landscapeRight (and from there back to portrait) */
export function rotateNext(current: SimOrientation, shift: boolean): SimOrientation {
  if (shift) return current === 'landscapeRight' ? 'portrait' : 'landscapeRight'
  return current === 'portrait' || current === 'portraitUpsideDown' ? 'landscapeLeft' : 'portrait'
}

export type PictureShape = 'portrait' | 'landscape'
export const shapeOf = (format: { width: number; height: number } | null): PictureShape | null =>
  !format || format.width === format.height ? null : format.width > format.height ? 'landscape' : 'portrait'

/** The last Rotate asked for, and the picture's shape when it was asked (null: none asked yet) */
export interface RotateRequest { to: SimOrientation; shapeAtRequest: PictureShape | null }
export const INITIAL_ROTATE: RotateRequest = { to: 'portrait', shapeAtRequest: null }

/**
 * The orientation the device is in: the one last asked for, unless a picture of another shape arrived since (a
 * rotation made elsewhere, or one that failed) — then portrait or landscapeLeft by the shape. A picture that kept its
 * shape says nothing: a portrait-only screen (the home screen, a portrait-locked app) doesn't turn, but the device did.
 */
export function currentOrientation(last: RotateRequest, format: { width: number; height: number } | null): SimOrientation {
  const shape = shapeOf(format)
  if (!shape || shape === last.shapeAtRequest) return last.to
  const storedLandscape = last.to === 'landscapeLeft' || last.to === 'landscapeRight'
  if ((shape === 'landscape') === storedLandscape) return last.to
  return shape === 'landscape' ? 'landscapeLeft' : 'portrait'
}

/**
 * The canvas shows the current stream's picture: after a rotation the canvas keeps the old picture (and size) until
 * the first frame at the new size draws, and a touch on it would land in the wrong place. A few pixels of slack for
 * a decoder that crops differently from the format.
 */
export function pictureMatches(canvas: { width: number; height: number }, format: { width: number; height: number }): boolean {
  const SLACK = 16
  if ((canvas.width > canvas.height) !== (format.width > format.height) && canvas.width !== canvas.height && format.width !== format.height) return false
  return Math.abs(canvas.width - format.width) <= SLACK && Math.abs(canvas.height - format.height) <= SLACK
}
