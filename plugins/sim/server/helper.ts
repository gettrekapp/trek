// trek-sim, the plugin's Swift helper (iOS Simulator S1a): one per server, started on first use, restarted with
// back-off when it crashes. Requests are JSON frames with ids; replies, events and video frames come back on stdout.
import { encodeJson, FrameDecoder, KIND_VIDEO, type HelperFrame } from '../shared/frames.ts'
import type { SpawnOptions, SpawnedProgram } from '../../../src/shared/plugins/server.ts'

export interface HelperStatus { ok: boolean; problem?: string; helperVersion?: string; xcodeVersion?: string; xcodePath?: string; coreSimulatorVersion?: string }
/** `au` is a view valid only during the listener call: copy it to keep it */
export interface VideoFrame { streamId: number; key: boolean; timestampMicros: bigint; au: Uint8Array }
export interface HelperEvent { event: string; [key: string]: unknown }
export type HelperError = Error & { code: string }
/** A running trek-sim exited (not by stop()). `gaveUp`: it won't be restarted (too many crashes, or its hello said it can't run). */
export interface HelperExit { gaveUp: boolean }

export interface HelperOptions {
  command: string
  /** Arguments (tests run the fake helper as `node fakeTrekSim.mjs`) */
  args?: string[]
  cwd: string
  spawn(command: string, args: string[], options: SpawnOptions): Promise<SpawnedProgram>
  log: { info(m: string): void; warn(m: string): void }
  backoffMs?: number[]
  crashLimit?: { count: number; windowMs: number }
  timeoutMs?: { default: number }
  /** How long a started helper may take to say hello before it is killed (and restarted); default 20 s */
  helloTimeoutMs?: number
  /**
   * After a start that failed (the program didn't spawn, or its hello said it can't run), how long ready() keeps that
   * answer before trying again (Xcode installed or trek-sim built meanwhile); default 30 s. Not after giving up.
   */
  retryAfterMs?: number
}

const helperError = (code: string, message: string): HelperError => Object.assign(new Error(message), { code })
// boot: trek-sim caps a cold boot at 170 s.
const SLOW_OPS: Record<string, number> = { boot: 180_000, shutdown: 60_000, streamStart: 15_000, input: 55_000, create: 120_000, delete: 120_000, screenshot: 15_000, describeUi: 20_000, openUrl: 20_000, install: 120_000, launch: 60_000, logs: 30_000 }

export function createHelper(options: HelperOptions) {
  const backoff = options.backoffMs ?? [1000, 2000, 5000, 10_000, 30_000]
  const limit = options.crashLimit ?? { count: 5, windowMs: 120_000 }
  const defaultTimeout = options.timeoutMs?.default ?? 5000
  let program: SpawnedProgram | undefined
  let status: HelperStatus | undefined
  let gaveUp: string | undefined
  let stopped = false
  let starting = false
  let helloTimer: NodeJS.Timeout | undefined
  let nextId = 1
  let lastStderr = ''
  let restartTimer: NodeJS.Timeout | undefined
  /** When the last start failed (no spawn, or hello ok: false), for ready()'s retry */
  let failedAt: number | undefined
  const retryAfterMs = options.retryAfterMs ?? 30_000
  const crashes: number[] = []
  const pending = new Map<number, { resolve(v: any): void; reject(e: HelperError): void; timer: NodeJS.Timeout }>()
  const eventListeners = new Set<(e: HelperEvent) => void>()
  const videoListeners = new Set<(f: VideoFrame) => void>()
  const restartListeners = new Set<(n: number) => void>()
  const exitListeners = new Set<(e: HelperExit) => void>()
  let readyWaiters: Array<(s: HelperStatus) => void> = []

  const settleReady = (s: HelperStatus): void => {
    if (helloTimer) clearTimeout(helloTimer)
    helloTimer = undefined
    status = s
    const waiters = readyWaiters
    readyWaiters = []
    for (const w of waiters) w(s)
  }
  const failPending = (err: HelperError): void => {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(err) }
    pending.clear()
  }
  /** A consumer's bug must not look like a protocol error */
  const notify = <T>(listeners: Set<(v: T) => void>, value: T, what: string): void => {
    for (const l of listeners) {
      try { l(value) } catch (err) { options.log.warn(`trek-sim ${what} listener threw: ${err instanceof Error ? err.message : String(err)}`) }
    }
  }

  const onFrame = (frame: HelperFrame): void => {
    if (frame.kind === KIND_VIDEO) {
      notify(videoListeners, frame, 'video')
      return
    }
    const json = frame.json
    if (typeof json.id === 'number') {
      const p = pending.get(json.id)
      if (!p) return
      pending.delete(json.id)
      clearTimeout(p.timer)
      if (json.ok === true) p.resolve(json.result ?? {})
      else {
        const e = (json.error ?? {}) as { code?: string; message?: string }
        p.reject(helperError(typeof e.code === 'string' ? e.code : 'FAILED', typeof e.message === 'string' ? e.message : 'trek-sim failed'))
      }
      return
    }
    if (json.event === 'hello') {
      if (json.ok !== true) failedAt = Date.now()
      settleReady({
        ok: json.ok === true,
        ...(typeof json.problem === 'string' ? { problem: json.problem } : {}),
        ...(typeof json.helperVersion === 'string' ? { helperVersion: json.helperVersion } : {}),
        ...(typeof json.xcodeVersion === 'string' ? { xcodeVersion: json.xcodeVersion } : {}),
        ...(typeof json.xcodePath === 'string' ? { xcodePath: json.xcodePath } : {}),
        ...(typeof json.coreSimulatorVersion === 'string' ? { coreSimulatorVersion: json.coreSimulatorVersion } : {})
      })
      return
    }
    if (typeof json.event === 'string') notify(eventListeners, json as HelperEvent, 'event')
  }

  const start = async (): Promise<void> => {
    if (stopped || gaveUp || starting || program) return
    starting = true
    try {
      await spawnOne()
    } finally {
      starting = false
    }
  }

  const spawnOne = async (): Promise<void> => {
    // Frames from a stopped helper or a superseded process are dropped
    const decoder = new FrameDecoder((frame) => {
      if (stopped || program !== spawned) return
      onFrame(frame)
    })
    let spawned: SpawnedProgram | undefined
    try {
      spawned = await options.spawn(options.command, options.args ?? [], {
        cwd: options.cwd,
        binaryStdio: true,
        onStdout: (chunk) => {
          try {
            decoder.push(chunk)
          } catch (err) {
            options.log.warn(`trek-sim: ${err instanceof Error ? err.message : String(err)}; restarting it`)
            spawned?.kill()
          }
        },
        onOutput: (stream, text) => {
          if (stream !== 'stderr') return
          const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
          if (lines.length) lastStderr = lines.at(-1)!
        }
      })
    } catch (err) {
      failedAt = Date.now()
      const missing = (err as { code?: string }).code === 'ENOENT'
      settleReady({
        ok: false,
        problem: missing
          ? 'trek-sim is not installed (build it with npm run sim:build, or set TREK_SIM_PATH)'
          : `trek-sim could not start: ${err instanceof Error ? err.message : String(err)}`
      })
      return
    }
    const mine = spawned!
    if (stopped) { mine.kill(); return }
    program = mine
    helloTimer = setTimeout(() => {
      helloTimer = undefined
      options.log.warn('trek-sim did not say hello in time; restarting it')
      mine.kill()
    }, options.helloTimeoutMs ?? 20_000)
    helloTimer.unref()
    void mine.done.then(({ code, signal }) => {
      if (program !== mine) return
      program = undefined
      if (helloTimer) clearTimeout(helloTimer)
      helloTimer = undefined
      const wasReady = status?.ok === true
      failPending(helperError('FAILED', 'trek-sim stopped'))
      if (stopped) return
      const now = Date.now()
      crashes.push(now)
      while (crashes.length && now - crashes[0] > limit.windowMs) crashes.shift()
      if (crashes.length >= limit.count) {
        gaveUp = `trek-sim stopped after ${limit.count} crashes${lastStderr ? `: ${lastStderr}` : ''}`
        options.log.warn(gaveUp)
        settleReady({ ok: false, problem: gaveUp })
        notify(exitListeners, { gaveUp: true }, 'exit')
        return
      }
      if (!wasReady && status && !status.ok) {
        notify(exitListeners, { gaveUp: true }, 'exit')
        return // hello said it can't run: don't loop
      }
      status = undefined
      notify(exitListeners, { gaveUp: false }, 'exit')
      const delay = backoff[Math.min(crashes.length - 1, backoff.length - 1)] ?? 1000
      options.log.warn(`trek-sim exited (${signal ?? code}); restarting in ${delay} ms`)
      restartTimer = setTimeout(() => {
        restartTimer = undefined
        notify(restartListeners, crashes.length, 'restart')
        void start()
      }, delay)
      restartTimer.unref()
    })
  }

  return {
    /** Starts it if needed and resolves with its hello (or why it gave up, failed to start or was stopped) */
    ready(): Promise<HelperStatus> {
      if (stopped) return Promise.resolve({ ok: false, problem: 'trek-sim was stopped' })
      if (gaveUp) return Promise.resolve({ ok: false, problem: gaveUp })
      if (status && !status.ok && failedAt !== undefined && Date.now() - failedAt >= retryAfterMs && !restartTimer && !starting) {
        // Try again: drop the failed answer, and a program whose hello said it can't run (its exit is then ignored).
        failedAt = undefined
        status = undefined
        const old = program
        program = undefined
        old?.stdin?.end()
        old?.kill()
      }
      if (status) return Promise.resolve(status)
      const waiting = new Promise<HelperStatus>((resolve) => readyWaiters.push(resolve))
      if (!program && !restartTimer && !starting) void start()
      return waiting
    },
    /** Without starting it (kept for S1b and tests; the server's sim.status uses ready()) */
    status(): HelperStatus {
      return gaveUp ? { ok: false, problem: gaveUp } : status ?? { ok: false, problem: 'trek-sim is starting' }
    },
    async request(op: string, params: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<any> {
      const s = await this.ready()
      if (!s.ok) throw helperError('UNAVAILABLE', s.problem ?? 'trek-sim is not available')
      const stdin = program?.stdin
      if (!stdin) throw helperError('UNAVAILABLE', 'trek-sim is restarting')
      const id = nextId++
      const timeoutMs = opts.timeoutMs ?? SLOW_OPS[op] ?? defaultTimeout
      let frame: Uint8Array
      try { frame = encodeJson({ ...params, id, op }) } catch (err) { throw helperError('FAILED', err instanceof Error ? err.message : String(err)) }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(helperError('TIMEOUT', `trek-sim did not answer ${op} in ${timeoutMs} ms`)) }, timeoutMs)
        pending.set(id, { resolve, reject, timer })
        stdin.write(frame)
      })
    },
    onEvent(l: (e: HelperEvent) => void) { eventListeners.add(l); return () => eventListeners.delete(l) },
    onVideo(l: (f: VideoFrame) => void) { videoListeners.add(l); return () => videoListeners.delete(l) },
    onRestart(l: (n: number) => void) { restartListeners.add(l); return () => restartListeners.delete(l) },
    /** Every exit of a running trek-sim that stop() didn't cause; its streams are gone (it says no streamEnded) */
    onExit(l: (e: HelperExit) => void) { exitListeners.add(l); return () => exitListeners.delete(l) },
    stop(): void {
      stopped = true
      if (restartTimer) clearTimeout(restartTimer)
      restartTimer = undefined
      if (helloTimer) clearTimeout(helloTimer)
      helloTimer = undefined
      failPending(helperError('FAILED', 'trek-sim stopped'))
      settleReady({ ok: false, problem: 'trek-sim was stopped' })
      const p = program
      program = undefined
      p?.stdin?.end()
      p?.kill()
    }
  }
}

export type Helper = ReturnType<typeof createHelper>

/** A helper that never starts: ready() and every request say `problem` (an Intel Mac, where Xcode 27 can't run) */
export function unavailableHelper(problem: string): Helper {
  const status: HelperStatus = { ok: false, problem }
  const none = () => () => false
  return {
    ready: async () => status,
    status: () => status,
    request: async () => { throw helperError('UNAVAILABLE', problem) },
    onEvent: none,
    onVideo: none,
    onRestart: none,
    onExit: none,
    stop: () => {}
  }
}
