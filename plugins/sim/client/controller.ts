// The Simulator column's view state for one worktree (iOS Simulator S1b-1): from sim.status, sim.worktreeDevice,
// the sim.device event and the worktree's /sim/stream, which it owns (at most one open at a time). Everything it
// touches is injected (requests, stream, event, decoder, clock), so it runs under node --test. Its lifetime is
// the mounted column's: start() on mount, stop() on unmount, refresh() when the host's onChanged fires (the
// window's streams end silently when it leaves the project, so nothing here outlives the column).
import { parseChunk, parseFormat, type StreamFormat } from './chunks.ts'
import { closeFrame, createDecoder as createWebCodecsDecoder, type DecoderDeps, type SimDecoder } from './decoder.ts'
import { errorCode, errorMessage, errorReason, type SimApi, type SimDevice, type SimDeviceEvent } from './api.ts'
import type { PluginStream, PluginStreamClose } from '../../../src/shared/plugins/clientCore.ts'
import type { SimInput } from '../shared/input.ts'

export type SimViewKind =
  | { kind: 'unavailable'; problem: string }
  | { kind: 'off' }
  | { kind: 'noDevice' }
  | { kind: 'shutdown' }
  | { kind: 'booting' }
  /** Opening the stream, or waiting to reopen it (keep the last frame, grayed) */
  | { kind: 'connecting' }
  /** `hasFrame`: a frame has been decoded (until then the canvas is empty: show a spinner) */
  | { kind: 'streaming'; format: StreamFormat; hasFrame: boolean }
  /** The server has no /sim/stream */
  | { kind: 'noStream' }
  /** No WebCodecs, or not this codec */
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string }

export type SimViewState = SimViewKind & {
  /** The worktree's simulator, once known. Its `state` is the live one: Boot is no use while it is `shuttingDown`. */
  device: SimDevice | null
  /** A Boot or Shut down the user asked for is in flight */
  busy: 'boot' | 'shutdown' | null
} & SimOwnState

/** The worktree's Own simulator (S3), from the last worktreeDevice answer */
export interface SimOwnState {
  /** The worktree has its own simulator */
  own: boolean
  /** The repository's other worktrees on the shared device (0 when own) */
  sharedWith: number
  /** Why Own can't be turned on, or null */
  ownProblem: string | null
  /** A setOwn in flight: 'on' while the device is made, 'off' while it is deleted */
  ownBusy: 'on' | 'off' | null
  /** The last setOwn's failure, until the next setOwn */
  ownError: string | null
}

export const NO_OWN: SimOwnState = { own: false, sharedWith: 0, ownProblem: null, ownBusy: null, ownError: null }

export interface SimControllerDeps {
  worktreeId: string
  api: Pick<SimApi, 'status' | 'worktreeDevice' | 'boot' | 'shutdown' | 'setOwn'>
  /** The worktree's /sim/stream (api.ts openSimStream) */
  openStream(worktreeId: string): PluginStream
  /** Subscribes to sim.device; returns the unsubscribe */
  onDeviceEvent(listener: (event: SimDeviceEvent) => void): () => void
  /** Default: WebCodecs from globalThis */
  createDecoder?: (deps: Pick<DecoderDeps, 'onFrame' | 'onError'>) => SimDecoder
  /** A decoded VideoFrame: the receiver draws and closes it (one without a receiver is closed here) */
  onFrame?(frame: unknown): void
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export interface SimController {
  getState(): SimViewState
  /** Returns the unsubscribe */
  subscribe(listener: () => void): () => void
  start(): Promise<void>
  refresh(): Promise<void>
  retry(): Promise<void>
  stop(): void
  boot(): Promise<void>
  shutdown(): Promise<void>
  /**
   * Gives the worktree its own simulator, or deletes it (S3); then checks again, so the column moves to the
   * worktree's device now (after a failure too: the server may have got part way). Ignored while it, a Boot or a
   * Shut down is in flight.
   */
  setOwn(own: boolean): Promise<void>
  /** Asks sim.worktreeDevice again (no status): another worktree's own device changed, so the shared count may have */
  recheck(): Promise<void>
  /** Sends a viewer input message up the open stream while it is live (streaming with a frame); otherwise dropped */
  input(msg: SimInput): void
}

/** Reopen delays after a stream ends while the device stays booted, or the connection drops */
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000]
/** A stream that streamed this long starts the back-off over */
const BACKOFF_RESET_AFTER_MS = 10_000
/** Decode failures in a row, with no frame between, before the column gives up */
const MAX_DECODE_FAILURES = 3

const defaultDecoder = (deps: Pick<DecoderDeps, 'onFrame' | 'onError'>): SimDecoder => {
  const g = globalThis as unknown as Partial<Pick<DecoderDeps, 'VideoDecoder' | 'EncodedVideoChunk'>>
  return createWebCodecsDecoder({ VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, ...deps })
}

/** The open stream: `udid` is the device it shows */
interface OpenStream { stream: PluginStream; decoder: SimDecoder; off: Array<() => void>; udid: string | undefined }

interface CheckOptions {
  /** Ask sim.status first */
  withStatus: boolean
  /** A booted device's stream reopens after the back-off, not at once */
  viaBackoff?: boolean
  /** The connection dropped: a failed request keeps retrying with the back-off */
  reconnecting?: boolean
}

export function createSimController(deps: SimControllerDeps): SimController {
  const makeDecoder = deps.createDecoder ?? defaultDecoder
  const listeners = new Set<() => void>()
  let state: SimViewState = { kind: 'connecting', device: null, busy: null, ...NO_OWN }
  let device: SimDevice | null = null
  let busy: SimViewState['busy'] = null
  let ownInfo: Pick<SimOwnState, 'own' | 'sharedWith' | 'ownProblem'> = { own: false, sharedWith: 0, ownProblem: null }
  let ownBusy: SimOwnState['ownBusy'] = null
  let ownError: string | null = null
  let current: OpenStream | null = null
  let timer: unknown = null
  let attempts = 0
  let streamingSince: number | null = null
  /** Bumped by each check and each device event that acts: an older check's answer is dropped */
  let generation = 0
  /** Bumped by start/refresh/retry/stop and the plugin turning off: a Boot or Shut down answer from before is re-checked */
  let epoch = 0
  let decodeFailures = 0
  let alive = false
  let offDevice: (() => void) | null = null

  const emit = (kind: SimViewKind): void => {
    state = { ...kind, device, busy, ...ownInfo, ownBusy, ownError }
    for (const l of [...listeners]) l()
  }
  /** Re-emits the current kind with the latest device and busy */
  const reemit = (): void => {
    const { device: _d, busy: _b, own: _o, sharedWith: _s, ownProblem: _p, ownBusy: _ob, ownError: _oe, ...kind } = state
    emit(kind as SimViewKind)
  }

  const cancelTimer = (): void => {
    if (timer !== null) deps.clearTimeout(timer)
    timer = null
  }

  const scheduleBackoff = (fn: () => void): void => {
    cancelTimer()
    const delay = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)]
    attempts++
    timer = deps.setTimeout(() => {
      timer = null
      if (alive) fn()
    }, delay)
  }

  /** Forgets the open stream (the caller closes it or it closed); a long one starts the back-off over */
  const detach = (open: OpenStream): void => {
    current = null
    for (const off of open.off) off()
    open.decoder.close()
    if (streamingSince !== null && deps.now() - streamingSince >= BACKOFF_RESET_AFTER_MS) attempts = 0
    streamingSince = null
  }

  const closeStream = (): void => {
    const open = current
    if (!open) return
    detach(open)
    open.stream.close()
  }

  const openNow = (): void => {
    cancelTimer()
    closeStream()
    let stream: PluginStream | null = null
    let open: OpenStream | null = null
    try {
      const s = deps.openStream(deps.worktreeId)
      stream = s
      const decoder = makeDecoder({
        onFrame: (frame) => {
          if (current !== open || !deps.onFrame) { closeFrame(frame); return }
          decodeFailures = 0
          if (state.kind === 'streaming' && !state.hasFrame) emit({ kind: 'streaming', format: state.format, hasFrame: true })
          try { deps.onFrame(frame) } catch { closeFrame(frame) }
        },
        onError: (message) => {
          if (current !== open) return
          closeStream()
          if (message === 'unsupported') { cancelTimer(); emit({ kind: 'unsupported' }); return }
          if (++decodeFailures >= MAX_DECODE_FAILURES) { cancelTimer(); emit({ kind: 'error', message: "Couldn't decode the simulator stream" }); return }
          // The new stream starts at a keyframe
          emit({ kind: 'connecting' })
          scheduleBackoff(openNow)
        }
      })
      const o: OpenStream = { stream: s, decoder, off: [], udid: device?.udid }
      open = o
      current = o
      o.off.push(
        s.onText((text) => {
          if (current !== o) return
          const format = parseFormat(text)
          if (!format) return
          // Re-sent with a new size after a rotation: the decoder reconfigures (a keyframe follows) and the picture stays
          void decoder.configure(format)
          // It may have failed at once (no WebCodecs): the stream is gone then
          if (current !== o) return
          if (state.kind !== 'streaming') streamingSince = deps.now()
          emit({ kind: 'streaming', format, hasFrame: state.kind === 'streaming' && state.hasFrame })
        }),
        s.onBinary((data) => {
          if (current !== o) return
          const chunk = parseChunk(data)
          if (chunk) decoder.push(chunk)
        }),
        s.onClose((close) => {
          if (current !== o) return
          detach(o)
          onServerClose(close)
        })
      )
    } catch (err) {
      if (open && current === open) detach(open)
      if (stream) { try { stream.close() } catch { /* already closed */ } }
      emit({ kind: 'error', message: errorMessage(err) })
      return
    }
    emit({ kind: 'connecting' })
  }

  /** Connecting; checks again after the back-off (and at once on refresh()) */
  const reconnect = (): void => {
    emit({ kind: 'connecting' })
    scheduleBackoff(() => void check({ withStatus: true, reconnecting: true }))
  }

  const onServerClose = ({ code, reason }: PluginStreamClose): void => {
    switch (code) {
      case 4100:
        cancelTimer()
        emit({ kind: 'noStream' })
        return
      case 4004: // not booted, stream ended, trek-sim restarted, …: what is the device doing now?
        emit({ kind: 'connecting' })
        void check({ withStatus: false, viaBackoff: true })
        return
      case 4005: // off, or trek-sim unavailable or stopped
        emit({ kind: 'connecting' })
        void check({ withStatus: true, viaBackoff: true })
        return
      case 4003:
        emit({ kind: 'error', message: 'Not signed in to this server' })
        return
      case 4101:
        if (reason === 'plugin turned off') { epoch++; device = null; forgetOwn(); emit({ kind: 'off' }); return }
        if (reason === 'renderer not reading') { reconnect(); return }
        emit({ kind: 'error', message: 'Not connected to the server' })
        return
      case 1001:
      case 1006: // a dropped connection, or a connect that failed
      case 1012: // the server went away or restarted: the window reconnects and calls refresh(); retry meanwhile
        reconnect()
        return
      default:
        emit({ kind: 'error', message: reason ? `The simulator stream closed: ${reason}` : `The simulator stream closed (${code})` })
    }
  }

  /** Off or unavailable: no Own toggle to show */
  const forgetOwn = (): void => {
    ownInfo = { own: false, sharedWith: 0, ownProblem: null }
  }

  const applyDevice = (viaBackoff: boolean): void => {
    const s = device?.state
    // The worktree's device changed (Settings, or Own turned on or off): the stream of the old one goes
    if (current && current.udid !== device?.udid) closeStream()
    if (s === 'booted') {
      if (current) {
        if (state.kind !== 'streaming') emit({ kind: 'connecting' })
        else reemit()
        return
      }
      if (viaBackoff) {
        emit({ kind: 'connecting' })
        scheduleBackoff(openNow)
      } else {
        openNow()
      }
      return
    }
    cancelTimer()
    closeStream()
    emit({ kind: s === 'booting' ? 'booting' : 'shutdown' })
  }

  const check = async (options: CheckOptions): Promise<void> => {
    const gen = ++generation
    cancelTimer()
    const stale = (): boolean => !alive || gen !== generation
    try {
      if (options.withStatus) {
        const status = await deps.api.status()
        if (stale()) return
        if (!status.available) {
          closeStream()
          device = null
          forgetOwn()
          emit({ kind: 'unavailable', problem: status.problem ?? 'The iOS Simulator is not available on this server' })
          return
        }
      }
      const result = await deps.api.worktreeDevice(deps.worktreeId)
      if (stale()) return
      device = result.device
      ownInfo = {
        own: result.own === true,
        sharedWith: typeof result.sharedWith === 'number' ? result.sharedWith : 0,
        ownProblem: typeof result.ownProblem === 'string' && result.ownProblem ? result.ownProblem : null
      }
      if (!device) {
        closeStream()
        emit({ kind: 'noDevice' })
        return
      }
      applyDevice(options.viaBackoff === true)
    } catch (err) {
      if (stale()) return
      const reason = errorCode(err) === 'TOOL_ERROR' ? errorReason(err) : undefined
      if (reason === 'off') {
        closeStream()
        device = null
        forgetOwn()
        emit({ kind: 'off' })
      } else if (reason === 'unavailable') {
        closeStream()
        device = null
        forgetOwn()
        emit({ kind: 'unavailable', problem: errorMessage(err) })
      } else if (current) {
        // A passing failure (the connection blinked): the stream that works stays
        reemit()
      } else if (options.reconnecting) {
        emit({ kind: 'connecting' })
        scheduleBackoff(() => void check(options))
      } else {
        closeStream()
        emit({ kind: 'error', message: errorMessage(err) })
      }
    }
  }

  const onDevice = (event: SimDeviceEvent): void => {
    if (!alive || !device || !event || event.udid !== device.udid) return
    device = { ...device, state: event.state }
    const k = state.kind
    if (k === 'unavailable' || k === 'off' || k === 'noDevice') return
    if (k === 'noStream' || k === 'unsupported' || busy === 'shutdown') { reemit(); return }
    if (event.state === 'booted') {
      if (current) { reemit(); return }
      generation++
      openNow()
      return
    }
    generation++
    cancelTimer()
    closeStream()
    emit({ kind: event.state === 'booting' ? 'booting' : 'shutdown' })
  }

  const start = (): Promise<void> => {
    alive = true
    offDevice ??= deps.onDeviceEvent(onDevice)
    epoch++
    attempts = 0
    decodeFailures = 0
    return check({ withStatus: true })
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start,
    refresh: start,
    retry: start,
    input(msg) {
      const open = current
      // Not while Own changes: the device is about to change under it
      if (!open || state.kind !== 'streaming' || !state.hasFrame || ownBusy) return
      try { open.stream.send(JSON.stringify(msg)) } catch { /* fire-and-forget: a closing stream drops it */ }
    },
    stop() {
      alive = false
      generation++
      epoch++
      cancelTimer()
      closeStream()
      offDevice?.()
      offDevice = null
    },
    async boot() {
      // busy: a second click while one is in flight
      if (!alive || !device || busy || ownBusy || device.state === 'shuttingDown') return
      const at = epoch
      // A check in flight would answer from before this action
      generation++
      cancelTimer()
      busy = 'boot'
      emit({ kind: 'booting' })
      try {
        await deps.api.boot(deps.worktreeId)
      } catch (err) {
        if (!alive) return
        busy = null
        if (at !== epoch) { reemit(); return }
        emit({ kind: 'error', message: errorMessage(err) })
        return
      }
      if (!alive) return
      busy = null
      // Things changed meanwhile (a refresh, the plugin turned off): ask again rather than trust either answer
      if (at !== epoch) { await check({ withStatus: true }); return }
      if (current) reemit()
      else if (device?.state === 'booted') openNow()
      else await check({ withStatus: false })
    },
    async setOwn(own) {
      if (!alive || ownBusy || busy) return
      // A Boot or Shut down answer from before is about the old device: it re-checks
      epoch++
      ownBusy = own ? 'on' : 'off'
      ownError = null
      reemit()
      try {
        await deps.api.setOwn(deps.worktreeId, own)
      } catch (err) {
        if (!alive) return
        ownBusy = null
        ownError = errorMessage(err)
        reemit()
        await check({ withStatus: false })
        return
      }
      if (!alive) return
      ownBusy = null
      await check({ withStatus: false })
    },
    // A stream waiting to reopen keeps its back-off
    recheck: () => (alive ? check({ withStatus: false, viaBackoff: true }) : Promise.resolve()),
    async shutdown() {
      if (!alive || !device || busy || ownBusy) return
      const at = epoch
      // A check in flight would answer from before this action
      generation++
      cancelTimer()
      closeStream()
      busy = 'shutdown'
      emit({ kind: 'shutdown' })
      try {
        await deps.api.shutdown(deps.worktreeId)
      } catch (err) {
        if (!alive) return
        busy = null
        if (at !== epoch) { reemit(); return }
        emit({ kind: 'error', message: errorMessage(err) })
        return
      }
      if (!alive) return
      busy = null
      if (at !== epoch) { await check({ withStatus: true }); return }
      cancelTimer()
      closeStream()
      if (device) device = { ...device, state: 'shutdown' }
      emit({ kind: 'shutdown' })
    }
  }
}
