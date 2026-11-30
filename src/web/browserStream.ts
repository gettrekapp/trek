// Plugin streams from the web client (iOS Simulator S1b-1): the page opens /<id>/<name> on its own origin, so the
// browser sends the HttpOnly session cookie and a same-origin Origin (server.ts acceptStream reads both). Same
// surface and event semantics as the desktop relay (src/main/v2stream.ts) from the renderer's point of view; the
// hello's token stays '' (the cookie authenticates). Known gap: there is no relay backpressure on the web (the page
// owns the socket, `ack` does nothing); the sim client's decoder drops deltas when its queue grows.
import { streamQuery, streamUrl } from '../shared/plugins/streamPath.ts'
import type { RendererApi } from '../preload/index'

export type V2StreamApi = RendererApi['v2Stream']
type StreamEvent = Parameters<Parameters<V2StreamApi['onEvent']>[0]>[0]

/** What this needs of the browser's WebSocket. */
export interface StreamBrowserSocket {
  /** A real WebSocket has it; the injected class may not (browserRelay's BrowserSocket), so it is optional. */
  binaryType?: string
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onerror: ((e: unknown) => void) | null
  onclose: ((e: { code: number; reason: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export type StreamSocketClass = new (url: string) => StreamBrowserSocket

/** The same rules as v2stream.ts STREAM_PATH_RE and streamPath(). */
const STREAM_PATH_RE = /^\/[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9_-]{1,64}$/
/** The server's frame limit for stream sockets (v2stream.ts MAX_STREAM_TEXT_BYTES). */
const MAX_TEXT_BYTES = 64 * 1024
/** Per page, as the desktop RelayTable (v2relayRules.ts MAX_SOCKETS_PER_OWNER). */
const MAX_SOCKETS = 16

export function browserStream(locationUrl: () => string, Socket: StreamSocketClass): V2StreamApi {
  const sockets = new Map<string, StreamBrowserSocket>()
  const listeners = new Set<(e: StreamEvent) => void>()
  let next = 0
  const emit = (e: StreamEvent): void => {
    for (const l of [...listeners]) {
      try {
        l(e)
      } catch {
        // one listener's throw must not skip the others
      }
    }
  }
  const refuse = (reason: string) => ({ ok: false as const, removed: false, reason })
  return {
    // The entry id is ignored: the page talks to its own server only.
    open: async (req) => {
      const { path, query } = (req ?? {}) as Partial<{ path: unknown; query: unknown }>
      if (typeof path !== 'string' || !STREAM_PATH_RE.test(path)) return refuse('Bad stream path')
      if (typeof query !== 'string') return refuse('Bad stream query')
      let normalized: string
      try {
        normalized = streamQuery(Object.fromEntries(new URLSearchParams(query)))
      } catch (err) {
        return refuse(`Bad stream query: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (sockets.size >= MAX_SOCKETS) return refuse('Too many sockets for this window')
      const socketId = `web-stream-${++next}`
      let ws: StreamBrowserSocket
      try {
        ws = new Socket(streamUrl(locationUrl(), path, normalized))
        ws.binaryType = 'arraybuffer'
      } catch (err) {
        return refuse(`Could not open a socket: ${err instanceof Error ? err.message : String(err)}`)
      }
      sockets.set(socketId, ws)
      // After a page-initiated close (or the one close event) the socket is out of the map: nothing more is heard.
      const live = (): boolean => sockets.get(socketId) === ws
      const end = (code: number, reason: string): void => {
        if (!live()) return
        sockets.delete(socketId)
        emit({ socketId, type: 'close', code, reason })
      }
      ws.onopen = () => {
        if (live()) emit({ socketId, type: 'open' })
      }
      ws.onmessage = (m) => {
        if (!live()) return
        if (typeof m.data === 'string') emit({ socketId, type: 'text', data: m.data })
        else if (m.data instanceof ArrayBuffer) emit({ socketId, type: 'binary', data: new Uint8Array(m.data) })
      }
      // A browser fires error then close; report the close from onclose only.
      ws.onerror = () => {}
      ws.onclose = (c) => end(c.code, c.reason)
      return { ok: true, socketId }
    },
    send: (socketId, text) => {
      const ws = sockets.get(socketId)
      if (!ws || typeof text !== 'string') return
      if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) return
      try {
        ws.send(text)
      } catch {
        // closing: the close event follows
      }
    },
    ack: () => {},
    close: (socketId) => {
      const ws = sockets.get(socketId)
      if (!ws) return
      sockets.delete(socketId)
      try {
        ws.close(1000, '')
      } catch {
        // already closing
      }
    },
    onEvent: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  }
}
