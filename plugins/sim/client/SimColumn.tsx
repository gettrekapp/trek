// The Simulator column beside a worktree's terminal (iOS Simulator S1b-1): one controller per mounted worktree,
// its state as a header and a body (the live canvas, or a message). The logic is controller.ts's and view.ts's.
// S2: the canvas drives the simulator (pointer = one finger, wheel = swipe, keys and paste while it has focus — Tab
// included; Esc leaves and gives the keyboard back to Trek), and the header has Home, Rotate and a ⋯ menu of hardware
// buttons. Event → message logic (and the keyboard shortcut rules): inputController.ts.
// S3: the header's Own simulator toggle gives the worktree its own device (turning it off deletes that device, so it
// asks first, inline), and a worktree on the repository's shared device says how many others share it.
// S4: where an agent tapped or swiped (`sim.agentTouch`) shows over the live picture as a fading ring or line, and the
// header says "Agent" for a moment. Placement: markers.ts.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { usePluginHost, type WorktreeSlotProps } from '../../../src/shared/plugins/client.ts'
import type { SimButton } from '../shared/input.ts'
import { createSimApi, openSimStream, type SimOwnedEvent } from './api.ts'
import { createSimController, NO_OWN, type SimController, type SimViewState } from './controller.ts'
import { onRepoDeviceChange } from './devices.ts'
import { createInputHandlers, currentOrientation, INITIAL_ROTATE, pictureMatches, rotateNext, shapeOf, type InputHandlers, type RotateRequest } from './inputController.ts'
import { AGENT_BADGE_MS, MARKER_MS, markerStyle, parseAgentTouch, pictureRect, swipeStyle } from './markers.ts'
import { frameFraction, wheelPixels } from './pointer.ts'
import { keepsLastFrame, ownToggleView, simColumnView, UNMAPPED_TEXT, type OwnToggleView } from './view.ts'

const INITIAL: SimViewState = { kind: 'connecting', device: null, busy: null, ...NO_OWN }
const noSubscribe = (): (() => void) => () => {}
const initialState = (): SimViewState => INITIAL

/** The parts of a WebCodecs VideoFrame drawn here */
interface Frame { close(): void; displayWidth?: number; displayHeight?: number }

/**
 * Draws a frame over the whole canvas, then closes it (a frame holds decoder memory). The canvas takes the frame's
 * size (React doesn't set it), so after a rotation the old picture stays until the first frame at the new size.
 */
function drawFrame(canvas: HTMLCanvasElement | null, frame: Frame): void {
  try {
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const { displayWidth: w, displayHeight: h } = frame
    if (w && h && (canvas.width !== w || canvas.height !== h)) {
      canvas.width = w
      canvas.height = h
    }
    ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0, canvas.width, canvas.height)
  } finally {
    frame.close()
  }
}

const MENU_BUTTONS: Array<{ name: SimButton; label: string }> = [
  { name: 'lock', label: 'Lock' },
  { name: 'siri', label: 'Siri' },
  { name: 'volumeUp', label: 'Volume up' },
  { name: 'volumeDown', label: 'Volume down' },
  { name: 'shake', label: 'Shake' }
]

/** Where a client point lands on the canvas's picture (null outside it, unless clamped), and the picture's CSS size */
function pictureAt(canvas: HTMLCanvasElement, clientX: number, clientY: number, clamp: boolean): {
  p: { x: number; y: number } | null
  css: { width: number; height: number }
} {
  const rect = canvas.getBoundingClientRect()
  const frame = { width: canvas.width, height: canvas.height }
  const scale = frame.width && frame.height ? Math.min(rect.width / frame.width, rect.height / frame.height) : 0
  return {
    p: frameFraction(clientX, clientY, rect, frame, { clamp }),
    css: { width: frame.width * scale, height: frame.height * scale }
  }
}

/** An agent's touch on screen, in CSS px within the column body */
type Marker =
  | { id: number; kind: 'tap'; left: number; top: number }
  | { id: number; kind: 'swipe'; left: number; top: number; length: number; angle: number; endLeft: number; endTop: number }

/** Cmd is the shortcut modifier on macOS (and iPadOS, which reports itself as a Mac); Control elsewhere */
function isMacPlatform(): boolean {
  const nav = globalThis.navigator as (Navigator & { userAgentData?: { platform?: string } }) | undefined
  return /mac|iphone|ipad/i.test(nav?.userAgentData?.platform || nav?.platform || '')
}

/** Keyed by worktree, so nothing (controller, last frame, size) carries over from the previous one */
export function SimColumn(props: WorktreeSlotProps): React.JSX.Element {
  return <SimColumnBody key={props.worktree.id} {...props} />
}

function SimColumnBody({ worktree }: WorktreeSlotProps): React.JSX.Element {
  const host = usePluginHost()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  // The canvas as state too: the wheel listener (non-passive, so added by hand) follows it
  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null)
  // A frame decoded before the canvas mounted (the format and the first frame can beat React's commit): drawn on mount
  const pendingFrame = useRef<Frame | null>(null)
  // The size a newly mounted canvas starts at (frames resize it after that)
  const sizeRef = useRef<{ width: number; height: number } | null>(null)
  const setCanvas = useCallback((canvas: HTMLCanvasElement | null) => {
    canvasRef.current = canvas
    setCanvasEl(canvas)
    if (canvas && sizeRef.current) {
      canvas.width = sizeRef.current.width
      canvas.height = sizeRef.current.height
    }
    const frame = pendingFrame.current
    if (canvas && frame) {
      pendingFrame.current = null
      drawFrame(canvas, frame)
    }
  }, [])
  const [controller, setController] = useState<SimController | null>(null)
  const controllerRef = useRef<SimController | null>(null)
  controllerRef.current = controller
  // One set of input handlers for the column's life; sends go to whichever controller is current (it drops them unless live)
  const handlersRef = useRef<InputHandlers | null>(null)
  handlersRef.current ??= createInputHandlers({
    send: (msg) => controllerRef.current?.input(msg),
    raf: (fn) => window.requestAnimationFrame(fn),
    cancelRaf: (id) => window.cancelAnimationFrame(id as number),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id as number),
    mac: isMacPlatform()
  })
  const handlers = handlersRef.current
  // Declared before the controller's effect, so on unmount the finger and keys are lifted before the stream closes
  useEffect(() => () => handlers.dispose(), [handlers])

  useEffect(() => {
    if (!worktree.id) return
    const c = createSimController({
      worktreeId: worktree.id,
      api: createSimApi(host),
      openStream: (id) => openSimStream(host, id),
      onDeviceEvent: (listener) => host.onEvent('device', listener),
      onFrame: (frame) => {
        const canvas = canvasRef.current
        if (canvas) {
          drawFrame(canvas, frame as Frame)
          return
        }
        // No canvas yet: keep only the latest
        pendingFrame.current?.close()
        pendingFrame.current = frame as Frame
      },
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (id) => window.clearTimeout(id as number)
    })
    setController(c)
    void c.start()
    const offChanged = host.onChanged(() => void c.refresh())
    // A device chosen in Settings → Simulator: neither onChanged nor an event says so
    const offDevice = onRepoDeviceChange(host, worktree.repoId, () => void c.refresh())
    // A worktree's own device was made, deleted, forgotten or dropped (here, in another window, or by the server):
    // this worktree's device, or the count sharing the repository's, may have changed
    const offOwned = host.onEvent<SimOwnedEvent>('owned', (e) => {
      if (e && e.projectId === host.projectId) void c.recheck()
    })
    return () => {
      offChanged()
      offDevice()
      offOwned()
      c.stop()
      pendingFrame.current?.close()
      pendingFrame.current = null
      setController(null)
    }
  }, [host, worktree.id, worktree.repoId])

  const state = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getState ?? initialState)
  const [hadFrames, setHadFrames] = useState(false)
  const keep = keepsLastFrame(hadFrames, state)
  if (keep !== hadFrames) setHadFrames(keep)
  // A stream that ended for good leaves no stale picture for the next one to flash
  useEffect(() => {
    const canvas = canvasRef.current
    if (!keep && canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
  }, [keep])
  // The first format mounts the canvas at its size; from then on the frames size it (it keeps the last stream's
  // picture and size while it reconnects or rotates)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  if (state.kind === 'streaming' && (size?.width !== state.format.width || size?.height !== state.format.height)) {
    setSize({ width: state.format.width, height: state.format.height })
  }
  sizeRef.current = size
  const liveFormat = state.kind === 'streaming' ? state.format : null
  const liveFormatRef = useRef(liveFormat)
  liveFormatRef.current = liveFormat
  /** The canvas shows the current stream's picture (not the one from before a rotation) */
  const pictureCurrent = (canvas: HTMLCanvasElement): boolean => {
    const format = liveFormatRef.current
    return format !== null && pictureMatches(canvas, format)
  }
  const stateRef = useRef(state)
  useLayoutEffect(() => { stateRef.current = state })

  // An agent's touches (S4): only over a live picture of this column's device
  const [markers, setMarkers] = useState<Marker[]>([])
  const [agentBadge, setAgentBadge] = useState(false)
  const removeMarker = useCallback((id: number) => setMarkers((all) => all.filter((m) => m.id !== id)), [])
  useEffect(() => {
    let nextId = 1
    const timers = new Set<number>()
    let badgeTimer: number | undefined
    const later = (fn: () => void, ms: number): number => {
      const t = window.setTimeout(() => { timers.delete(t); fn() }, ms)
      timers.add(t)
      return t
    }
    const off = host.onEvent('agentTouch', (data) => {
      const e = parseAgentTouch(data)
      const canvas = canvasRef.current
      const current = stateRef.current
      if (!e || !canvas || canvas.hidden || current.kind !== 'streaming' || current.device?.udid !== e.udid || !pictureCurrent(canvas)) return
      const body = canvas.closest('.sim-body')
      if (!body) return
      // As pointer.ts places touches: the picture fits the canvas's bounding box
      const c = canvas.getBoundingClientRect()
      const rect = pictureRect({ width: c.width, height: c.height }, { width: canvas.width, height: canvas.height })
      if (!rect) return
      // Within the body (the markers layer fills its padding box)
      const b = body.getBoundingClientRect()
      const inBody = { ...rect, left: rect.left + c.left - b.left - body.clientLeft, top: rect.top + c.top - b.top - body.clientTop }
      const id = nextId++
      const marker: Marker = e.kind === 'swipe'
        ? (() => {
            const line = swipeStyle(inBody, e.x, e.y, e.toX ?? e.x, e.toY ?? e.y)
            const end = markerStyle(inBody, e.toX ?? e.x, e.toY ?? e.y)
            return { id, kind: 'swipe', ...line, endLeft: end.left, endTop: end.top }
          })()
        : { id, kind: 'tap', ...markerStyle(inBody, e.x, e.y) }
      setMarkers((all) => [...all, marker])
      // animationend removes it; this is for when it never comes (a hidden window, no animations)
      later(() => removeMarker(id), MARKER_MS + 400)
      setAgentBadge(true)
      if (badgeTimer !== undefined) { window.clearTimeout(badgeTimer); timers.delete(badgeTimer) }
      badgeTimer = later(() => setAgentBadge(false), AGENT_BADGE_MS)
    })
    return () => {
      off()
      for (const t of timers) window.clearTimeout(t)
    }
  }, [host, removeMarker])
  // Not live any more: nothing of the old picture's touches stays
  const streaming = state.kind === 'streaming'
  useEffect(() => { if (!streaming) setMarkers([]) }, [streaming])

  const ownView = ownToggleView(state)
  const view = worktree.id
    ? simColumnView(state, keep)
    : { ...simColumnView(state, false), status: '', message: UNMAPPED_TEXT, spinner: false, headerAction: null, inputEnabled: false }
  const inputEnabled = view.inputEnabled
  const inputEnabledRef = useRef(inputEnabled)
  inputEnabledRef.current = inputEnabled
  // Not live: keys are left alone, and whatever was down is released
  useEffect(() => handlers.setEnabled(inputEnabled), [handlers, inputEnabled])
  // A hidden canvas gives the keyboard back
  const canvasHidden = view.canvas === 'hidden'
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvasHidden && canvas && document.activeElement === canvas) canvas.blur()
  }, [canvasHidden])

  const [focused, setFocused] = useState(false)
  // The orientation last asked for (the server doesn't say which way the device faces)
  const [lastRotate, setLastRotate] = useState<RotateRequest>(INITIAL_ROTATE)
  const activePointer = useRef<number | null>(null)

  // Trackpad scroll → a swipe. React's onWheel is passive, so preventDefault needs a listener of our own.
  useEffect(() => {
    if (!canvasEl) return
    const onWheel = (e: WheelEvent): void => {
      if (!inputEnabledRef.current) return
      e.preventDefault()
      // A pinch (ctrlKey on a trackpad) is not a swipe; nor is a scroll over a picture from before a rotation
      if (e.ctrlKey || !pictureCurrent(canvasEl)) return
      const { p, css } = pictureAt(canvasEl, e.clientX, e.clientY, false)
      handlers.wheel(p, wheelPixels(e.deltaX, e.deltaMode, css.width), wheelPixels(e.deltaY, e.deltaMode, css.height), css)
    }
    canvasEl.addEventListener('wheel', onWheel, { passive: false })
    return () => canvasEl.removeEventListener('wheel', onWheel)
  }, [canvasEl, handlers])

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!inputEnabled || e.button !== 0 || !e.isPrimary) return
    const canvas = e.currentTarget
    canvas.focus({ preventScroll: true })
    if (!pictureCurrent(canvas)) return
    // A down outside the picture (the letterbox) is not a touch
    if (!handlers.pointerDown(pictureAt(canvas, e.clientX, e.clientY, false).p)) return
    e.preventDefault()
    activePointer.current = e.pointerId
    try { canvas.setPointerCapture(e.pointerId) } catch { /* the pointer is gone already */ }
  }
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.pointerId !== activePointer.current || !handlers.pointerActive()) return
    const { p } = pictureAt(e.currentTarget, e.clientX, e.clientY, true)
    if (!p) return
    // The primary button came up where the canvas didn't see it: that was the up
    handlers.pointerMove(p, e.buttons)
    if (!handlers.pointerActive()) activePointer.current = null
  }
  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.pointerId !== activePointer.current) return
    activePointer.current = null
    handlers.pointerUp(pictureAt(e.currentTarget, e.clientX, e.clientY, true).p ?? undefined)
  }
  // Cancelled, or the capture lost: up at the last point
  const onPointerGone = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.pointerId !== activePointer.current) return
    activePointer.current = null
    handlers.pointerUp()
  }
  const onKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>): void => {
    const result = handlers.keyDown(e)
    if (result === 'ignored') return
    e.preventDefault()
    // Esc gives the keyboard back to Trek
    if (result === 'escape') e.currentTarget.blur()
  }
  const onKeyUp = (e: React.KeyboardEvent<HTMLCanvasElement>): void => {
    if (handlers.keyUp(e) === 'handled') e.preventDefault()
  }
  const onPaste = (e: React.ClipboardEvent<HTMLCanvasElement>): void => {
    e.preventDefault()
    handlers.paste(e.clipboardData.getData('text/plain'))
  }
  const onBlur = (): void => {
    setFocused(false)
    handlers.blur()
  }
  const pressButton = (name: SimButton): void => controller?.input({ t: 'button', name })
  const rotate = (shift: boolean): void => {
    const to = rotateNext(currentOrientation(lastRotate, liveFormat), shift)
    setLastRotate({ to, shapeAtRequest: shapeOf(liveFormat) })
    controller?.input({ t: 'rotate', to })
  }

  return (
    <div className="sim-column">
      <div className="sim-header">
        <span className="sim-device" title={state.device?.udid}>{state.device?.name ?? 'Simulator'}</span>
        {agentBadge && <span className="sim-agent" title="An agent is touching the simulator">Agent</span>}
        <span className="sim-status" role="status">{view.status}</span>
        {worktree.id && ownView.show && (
          <OwnToggle view={ownView} onSet={(own) => void controller?.setOwn(own)} />
        )}
        {worktree.id && ownView.shared && (
          <span className="sim-shared" title="Worktrees on the repository's simulator see the same screen">
            {ownView.shared}
          </span>
        )}
        {view.headerAction === 'shutdown' && (
          <>
            <button type="button" className="sim-button" disabled={!inputEnabled} onClick={() => pressButton('home')}>
              Home
            </button>
            <button
              type="button"
              className="sim-button"
              disabled={!inputEnabled}
              title="Rotate (Shift-click: the other way)"
              onClick={(e) => rotate(e.shiftKey)}
            >
              Rotate
            </button>
            <SimMenu disabled={!inputEnabled} onPress={pressButton} />
          </>
        )}
        {view.headerAction === 'boot' && (
          <button type="button" className="sim-button" disabled={view.busy} onClick={() => void controller?.boot()}>
            Boot
          </button>
        )}
        {view.headerAction === 'shutdown' && (
          <button type="button" className="sim-button" disabled={view.busy} onClick={() => void controller?.shutdown()}>
            Shut down
          </button>
        )}
        {worktree.id && ownView.error && (
          <span className="sim-own-error" role="alert">
            {ownView.error}
          </span>
        )}
      </div>
      <div className="sim-body">
        {/* Mounted as soon as a format gives it a size (hidden until there is a frame), and kept while it reconnects so the last frame stays, grayed */}
        {size && (
          <canvas
            ref={setCanvas}
            role="application"
            aria-label={state.device ? `${state.device.name} screen` : 'Simulator screen'}
            aria-roledescription="simulator screen"
            aria-disabled={!inputEnabled}
            tabIndex={0}
            className={`sim-canvas${view.canvas === 'dim' ? ' dim' : ''}${inputEnabled ? ' live' : ''}`}
            hidden={view.canvas === 'hidden'}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerGone}
            onLostPointerCapture={onPointerGone}
            onKeyDown={onKeyDown}
            onKeyUp={onKeyUp}
            onPaste={onPaste}
            onFocus={() => setFocused(true)}
            onBlur={onBlur}
            onContextMenu={(e) => { if (inputEnabled) e.preventDefault() }}
          />
        )}
        {markers.length > 0 && (
          <div className="sim-markers" aria-hidden="true">
            {markers.map((m) =>
              m.kind === 'tap' ? (
                <span key={m.id} className="sim-marker sim-marker-tap" style={{ left: m.left, top: m.top }} onAnimationEnd={() => removeMarker(m.id)} />
              ) : (
                <span key={m.id} className="sim-marker sim-marker-swipe" onAnimationEnd={() => removeMarker(m.id)}>
                  <span className="sim-marker-line" style={{ left: m.left, top: m.top, width: m.length, transform: `rotate(${m.angle}deg)` }} />
                  <span className="sim-marker-end" style={{ left: m.endLeft, top: m.endTop }} />
                </span>
              )
            )}
          </div>
        )}
        {(view.message || view.spinner) && (
          <div className={`sim-message${view.canvas !== 'hidden' ? ' over' : ''}`}>
            {view.spinner && <span className="sim-spinner" aria-hidden="true" />}
            {view.message && <span>{view.message}</span>}
            {view.bootButton && (
              <button type="button" className="sim-button" disabled={view.busy} onClick={() => void controller?.boot()}>
                Boot
              </button>
            )}
            {view.retry && (
              <button type="button" className="sim-button" onClick={() => void controller?.retry()}>
                Retry
              </button>
            )}
          </div>
        )}
      </div>
      {focused && view.canvas !== 'hidden' && <div className="sim-hint">Typing goes to the simulator — Esc to leave</div>}
    </div>
  )
}

/**
 * The Own simulator toggle. Turning it off deletes the device, so it asks first in place: "Delete own simulator?"
 * with Delete and Cancel. Escape, focus leaving the question or a click outside it cancels.
 */
function OwnToggle({ view, onSet }: { view: OwnToggleView; onSet: (own: boolean) => void }): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const toggleRef = useRef<HTMLButtonElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  /** Focus goes back to the toggle once it can take it (after Delete it is disabled until the device is gone) */
  const refocus = useRef(false)
  const questionId = useId()
  // Own went off elsewhere, or a change is in flight: nothing left to confirm
  const asking = confirming && view.pressed && !view.disabled
  useEffect(() => { if (confirming && !asking) setConfirming(false) }, [confirming, asking])
  useEffect(() => {
    if (asking) cancelRef.current?.focus()
    else if (refocus.current && !view.disabled && toggleRef.current) {
      refocus.current = false
      // Only if the focus is still nowhere: the user may have moved on while the device was deleted
      const active = document.activeElement
      if (!active || active === document.body) toggleRef.current.focus()
    }
  }, [asking, view.disabled])
  // A click outside the question cancels it (focus goes where the click put it)
  useEffect(() => {
    if (!asking) return
    const onDown = (e: PointerEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setConfirming(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [asking])

  const cancel = (): void => {
    refocus.current = true
    setConfirming(false)
  }

  if (asking) {
    return (
      <span
        ref={rootRef}
        className="sim-own-confirm"
        role="group"
        aria-labelledby={questionId}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return
          e.preventDefault()
          e.stopPropagation()
          cancel()
        }}
        onBlur={(e) => {
          // Focus left the question (Tab away, or elsewhere): cancelled, focus stays where it went
          const next = e.relatedTarget as Node | null
          if (!next || !e.currentTarget.contains(next)) setConfirming(false)
        }}
      >
        <span id={questionId} className="sim-own-question">Delete own simulator?</span>
        <button
          type="button"
          className="sim-button sim-danger"
          onClick={() => {
            refocus.current = true
            setConfirming(false)
            onSet(false)
          }}
        >
          Delete
        </button>
        <button ref={cancelRef} type="button" className="sim-button" onClick={cancel}>
          Cancel
        </button>
      </span>
    )
  }
  return (
    <span className="sim-own-wrap">
      <button
        ref={toggleRef}
        type="button"
        className="sim-button sim-own"
        aria-pressed={view.pressed}
        aria-busy={view.busy || undefined}
        disabled={view.disabled}
        title={view.title}
        onClick={() => {
          if (view.pressed) setConfirming(true)
          else onSet(true)
        }}
      >
        {view.label}
      </button>
      {/* Always there (empty when idle), so a screen reader announces the change */}
      <span className="sim-own-progress" aria-live="polite">
        {view.progress ?? ''}
      </span>
    </span>
  )
}

/** The ⋯ menu of hardware buttons: closes on Escape (focus back to ⋯), an outside click, or a choice */
function SimMenu({ disabled, onPress }: { disabled: boolean; onPress: (name: SimButton) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const toggleRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const isOpen = open && !disabled
  // Disabled (the stream went away) closes it, so it doesn't pop back open later
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])

  useEffect(() => {
    if (!isOpen) return
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    const onDown = (e: PointerEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [isOpen])

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      toggleRef.current?.focus()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      items[(at + step + items.length) % items.length]?.focus()
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      items[e.key === 'Home' ? 0 : items.length - 1]?.focus()
    } else if (e.key === 'Tab') {
      setOpen(false)
    }
  }

  return (
    <div className="sim-menu-root" ref={rootRef}>
      <button
        ref={toggleRef}
        type="button"
        className="sim-button"
        disabled={disabled}
        aria-label="More buttons"
        title="More buttons"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => setOpen((o) => !o)}
      >
        ⋯
      </button>
      {isOpen && (
        <div className="sim-menu" role="menu" aria-label="Hardware buttons" ref={menuRef} onKeyDown={onMenuKeyDown}>
          {MENU_BUTTONS.map(({ name, label }) => (
            <button
              key={name}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="sim-menu-item"
              onClick={() => {
                setOpen(false)
                toggleRef.current?.focus()
                onPress(name)
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
