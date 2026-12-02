// A plugin's stream (`/<id>/<name>`, iOS Simulator S1b-1) over the window's v2Stream transport: the desktop relay
// (src/main/v2stream.ts, through the preload) or the page's own socket (src/web/browserStream.ts). Transport-agnostic:
// the transport is injected, so node's tests drive it with a fake. It sends the hello once the socket is open (both
// transports drop a send before then), turns a `welcome` answer (a server without the stream) into close 4100, acks
// consumed binary bytes so the desktop relay keeps sending, and fires one close. Listeners that throw are logged.
import { PROTOCOL_VERSION_V2 } from '../../../shared/protocolV2.ts'
import { streamPath, streamQuery } from '../../../shared/plugins/streamPath.ts'
import type { PluginStream, PluginStreamClose } from '../../../shared/plugins/clientCore.ts'
import type { StreamRelayEvent, V2StreamOpenRequest, V2StreamOpenResult } from '../../../shared/types.ts'

/** The window's `v2Stream` (preload or web client): what this uses of it. */
export interface StreamTransport {
  open(req: V2StreamOpenRequest): Promise<V2StreamOpenResult>
  send(socketId: string, text: string): void
  ack(socketId: string, bytes: number): void
  close(socketId: string): void
  onEvent(callback: (event: StreamRelayEvent) => void): () => void
}

/** This server has no such stream: it answered the hello with `welcome`. */
export const NO_STREAM_CODE = 4100
/** The window's connection to the server is gone or not available (a refused open, no backend, the plugin turned off). */
export const UNAVAILABLE_CODE = 4101
/** Consumed binary bytes are acked in steps of this (the relay's budget is 2 MiB). */
export const ACK_BYTES = 256 * 1024

export interface OpenPluginStreamOptions {
  transport: StreamTransport
  serverEntryId: string
  pluginId: string
  name: string
  query: Record<string, string>
  /** The hello's client and clientVersion, as the window's connection sends them */
  client: string
  clientVersion: string
  /**
   * The hello's token (S5: the phone's WebView page, which has no cookie and no relay). Default '': the desktop
   * relay and the web page's cookie authenticate instead.
   */
  token?: string
}

type Listener<T> = (value: T) => void

/** The listeners of one stream; a throw in one is logged and the rest still run. */
function listenerSet<T>(label: string) {
  const set = new Set<Listener<T>>()
  return {
    add(listener: Listener<T>): () => void {
      // Wrapped, so adding the same function twice still gets two calls and two unsubscribes.
      const entry: Listener<T> = (value) => listener(value)
      set.add(entry)
      return () => {
        set.delete(entry)
      }
    },
    emit(value: T): void {
      for (const listener of [...set]) {
        try {
          listener(value)
        } catch (err) {
          console.warn(`[plugin stream] a ${label} listener threw`, err)
        }
      }
    },
    clear(): void {
      set.clear()
    }
  }
}

/**
 * The stream's events and its one close. `finish` reports a close (to listeners now and to any added later, on a
 * microtask); `silence` ends it with nothing reported (the plugin closed it).
 */
function streamCore() {
  const texts = listenerSet<string>('text')
  const binaries = listenerSet<Uint8Array>('binary')
  const closes = listenerSet<PluginStreamClose>('close')
  let ended: PluginStreamClose | 'silent' | null = null
  return {
    ended: (): boolean => ended !== null,
    text: (text: string): void => {
      if (ended === null) texts.emit(text)
    },
    binary: (data: Uint8Array): void => {
      if (ended === null) binaries.emit(data)
    },
    finish(close: PluginStreamClose): void {
      if (ended !== null) return
      ended = close
      texts.clear()
      binaries.clear()
      closes.emit(close)
      closes.clear()
    },
    silence(): void {
      if (ended !== null) return
      ended = 'silent'
      texts.clear()
      binaries.clear()
      closes.clear()
    },
    stream(close: () => void, send: (text: string) => void = () => {}): PluginStream {
      return {
        onText: (listener) => (ended === null ? texts.add(listener) : () => {}),
        onBinary: (listener) => (ended === null ? binaries.add(listener) : () => {}),
        onClose: (listener) => {
          if (ended === null) return closes.add(listener)
          if (ended === 'silent') return () => {}
          // Closed before this listener came: it still hears the close, once.
          const close = ended
          let off = false
          queueMicrotask(() => {
            if (off) return
            try {
              listener(close)
            } catch (err) {
              console.warn('[plugin stream] a close listener threw', err)
            }
          })
          return () => {
            off = true
          }
        },
        send: (text) => {
          if (ended === null) send(text)
        },
        close
      }
    }
  }
}

/** A stream that is already over: it closes with 4101 (the window has no server connection to open it on). */
export function unavailableStream(reason: string): PluginStream {
  const core = streamCore()
  core.finish({ code: UNAVAILABLE_CODE, reason })
  return core.stream(() => core.silence())
}

/** The server's first text frame is its `welcome`: it treated the socket as a v2 connection, so has no such stream. */
function isWelcome(text: string): boolean {
  try {
    const frame: unknown = JSON.parse(text)
    return typeof frame === 'object' && frame !== null && (frame as { type?: unknown }).type === 'welcome'
  } catch {
    return false
  }
}

const asBytes = (data: unknown): Uint8Array | null =>
  data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null

/**
 * Opens `/<pluginId>/<name>?<query>` on the transport. A bad name or query throws here (a plugin's bug); every
 * other failure is a close: 4101 for a refused open, 1006 for a socket that never opened (a failed connect, worth
 * retrying while the window's main connection is up), 4100 for a server without the stream, else the server's code.
 */
export function openPluginStream(opts: OpenPluginStreamOptions): PluginStream {
  const { transport } = opts
  const path = streamPath(opts.pluginId, opts.name)
  const query = streamQuery(opts.query)
  const core = streamCore()
  let socketId: string | null = null
  /** Events heard before open() resolved with this stream's id (a fast transport) */
  let early: StreamRelayEvent[] | null = []
  let opened = false
  let firstText = true
  let unacked = 0
  let warnedBinary = false

  const off = transport.onEvent((event) => {
    if (core.ended()) return
    if (socketId === null) {
      // Only open and close can come before open() resolves: the server sends nothing until it has the hello.
      if (event.type === 'open' || event.type === 'close') early?.push(event)
      return
    }
    if (event.socketId === socketId) handle(event)
  })

  const finish = (close: PluginStreamClose): void => {
    off()
    core.finish(close)
  }

  /** Closes the socket and reports `close` */
  const end = (close: PluginStreamClose): void => {
    if (socketId !== null) transport.close(socketId)
    finish(close)
  }

  function handle(event: StreamRelayEvent): void {
    if (core.ended()) return
    const id = socketId as string
    switch (event.type) {
      case 'open': {
        if (opened) return
        opened = true
        const hello = { type: 'hello', protocolVersion: PROTOCOL_VERSION_V2, client: opts.client, clientVersion: opts.clientVersion, token: opts.token ?? '' }
        transport.send(id, JSON.stringify(hello))
        return
      }
      case 'text': {
        if (typeof event.data !== 'string') return
        if (firstText) {
          firstText = false
          if (isWelcome(event.data)) {
            end({ code: NO_STREAM_CODE, reason: 'no stream' })
            return
          }
        }
        core.text(event.data)
        return
      }
      case 'binary': {
        const data = asBytes(event.data)
        if (!data) {
          if (!warnedBinary) {
            warnedBinary = true
            console.warn(`[plugin stream] ${path}: a binary frame that is not bytes was dropped`)
          }
          return
        }
        core.binary(data)
        if (core.ended()) return
        unacked += data.byteLength
        if (unacked >= ACK_BYTES) {
          transport.ack(id, unacked)
          unacked = 0
        }
        return
      }
      case 'close':
        // A socket that never opened is a connect that failed (1006, as a dropped one): the plugin may retry it.
        finish(
          opened
            ? { code: typeof event.code === 'number' ? event.code : 1006, reason: typeof event.reason === 'string' ? event.reason : '' }
            : { code: 1006, reason: typeof event.reason === 'string' && event.reason ? event.reason : 'connection failed' }
        )
        return
    }
  }

  const refused = (reason: string): void => {
    early = null
    finish({ code: UNAVAILABLE_CODE, reason })
  }

  let request: Promise<V2StreamOpenResult>
  try {
    request = transport.open({ serverEntryId: opts.serverEntryId, path, query })
  } catch (err) {
    request = Promise.reject(err)
  }
  request.then(
    (result) => {
      if (!result.ok) {
        refused(result.reason)
        return
      }
      if (core.ended()) {
        // Closed by the plugin while it opened: the socket goes at once.
        transport.close(result.socketId)
        return
      }
      socketId = result.socketId
      const heard = early ?? []
      early = null
      for (const event of heard) if (event.socketId === socketId) handle(event)
    },
    (err: unknown) => refused(err instanceof Error ? err.message : String(err))
  )

  return core.stream(
    () => {
      if (core.ended()) return
      off()
      core.silence()
      early = null
      if (socketId !== null) transport.close(socketId)
    },
    (text) => {
      // Dropped until the hello is out (both transports drop a send before open) and after the stream ended.
      if (!opened || socketId === null || core.ended()) return
      try {
        transport.send(socketId, text)
      } catch (err) {
        console.warn(`[plugin stream] ${path}: a send failed`, err)
      }
    }
  )
}

/** A tracked stream: closed with a close event reported (`report`), or silently (null) */
type TrackedEnd = (report: PluginStreamClose | null) => void

/** The streams one owner (a plugin's host, a window's backend) opened, closed together when it goes. */
export function createStreamTracker() {
  const open = new Map<PluginStream, TrackedEnd>()
  return {
    /** Tracks `stream` until it closes; returns it with close() also untracking it */
    track(stream: PluginStream): PluginStream {
      const core = streamCore()
      const end: TrackedEnd = (report) => {
        open.delete(wrapped)
        try {
          stream.close()
        } catch (err) {
          console.warn('[plugin stream] closing a stream threw', err)
        }
        if (report) core.finish(report)
        else core.silence()
      }
      const wrapped = core.stream(
        () => {
          if (!core.ended()) end(null)
        },
        (text) => stream.send(text)
      )
      open.set(wrapped, end)
      stream.onText((text) => core.text(text))
      stream.onBinary((data) => core.binary(data))
      stream.onClose((close) => {
        open.delete(wrapped)
        core.finish(close)
      })
      return wrapped
    },
    /**
     * Closes every tracked stream: with `report`, each one's close listeners hear it (a plugin turned off);
     * without, nothing follows (the window left the project, its plugin components unmount with it).
     */
    closeAll(options: { report?: PluginStreamClose } = {}): void {
      for (const end of [...open.values()]) end(options.report ?? null)
    },
    size: (): number => open.size
  }
}
