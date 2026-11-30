// The main-process plugin stream relay (iOS Simulator S1b-1): a window asks for a plugin's `/<id>/<name>` stream
// by server entry id, path and query (never a URL); main opens the WebSocket, injects the stored token into the
// hello, and relays text and binary frames to that window only. Binary is gated by a per-stream byte budget the
// renderer acks, so a renderer that falls behind loses delta frames, not memory. Mirrors v2relay.ts (owner
// tracking, refusals, the per-window cap); this core is free of Electron so it can be tested with a fake socket
// (v2streamIpc.ts wires it to ipcMain). Never log a token here.
//
// Main validates only the `/<id>/<name>` shape of a path: which plugin may open which stream is enforced by the
// renderer's plugin host (openStream builds the path from the calling plugin's own id), the same trust level as
// v2Socket, where the renderer already speaks the whole protocol with the window's token.
//
// When main drops deltas, the picture freezes until the next keyframe (the sim encoder sends one every 2 s); main
// does not ask the server for one.
import { randomUUID } from 'node:crypto'
import { withToken } from './appServersRules.ts'
import { isLocalEntryId } from '../shared/appServerRules.ts'
import { streamQuery, streamUrl } from '../shared/plugins/streamPath.ts'
import { STREAM_HIGH_WATER, createBudget } from './streamRelayRules.ts'
import { RelayTable, goneRefusal, relayRefusal, type RelayEntry } from './v2relayRules.ts'
import type { StreamRelayEvent, V2StreamOpenRequest, V2StreamOpenResult } from '../shared/types.ts'

/** `/<plugin id>/<name>`, the same rules as streamPath() (src/shared/plugins/streamPath.ts). */
const STREAM_PATH_RE = /^\/[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9_-]{1,64}$/

/** The server's maxPayload for stream sockets (server/src/server.ts MAX_STREAM_FRAME_BYTES): a larger text would only get the socket closed. */
export const MAX_STREAM_TEXT_BYTES = 64 * 1024

/** A renderer that has not acked for this long while frames are refused with its budget over the high-water mark is not reading. */
export const STALL_MS = 30_000
export const STALL_CODE = 4101

const OPEN = 1

/** The part of WebSocket the relay uses (Node's global WebSocket in main; a fake in tests). */
export interface StreamSocket {
  binaryType: string
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (e: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (e: { code: number; reason: string }) => void): void
}

export interface StreamRelayDeps<Owner extends object> {
  WebSocket: new (url: string) => StreamSocket
  /** The app server list, as v2relay reads it (appServers.ts). */
  entries: {
    get(id: string): { url: string } | undefined
    removing(id: string): boolean
    token(id: string): Promise<string | null>
  }
  /** Delivers an event to the owner's page; called only for a stream still in the table. */
  send(owner: Owner, event: StreamRelayEvent): void
  /** False once the owner's page can no longer be sent to (a destroyed WebContents). */
  alive(owner: Owner): boolean
  /** Called once per owner, the first time it opens a stream: attach the listeners that call ownerGone. */
  watch(owner: Owner): void
  newId?: () => string
  now?: () => number
}

interface Stream<Owner> extends RelayEntry<Owner> {
  ws: StreamSocket
  token: string
  budget: ReturnType<typeof createBudget>
  /** When binary frames began being refused with the budget over the high-water mark and no ack since, or null. */
  refusingSince: number | null
  /** A non-ArrayBuffer binary message was already warned about */
  warned: boolean
  /** The first text the renderer sent (the hello, which alone carries the token) has gone */
  helloSent: boolean
}

export function createStreamRelay<Owner extends object>(deps: StreamRelayDeps<Owner>) {
  const streams = new RelayTable<Owner, Stream<Owner>>()
  const newId = deps.newId ?? randomUUID
  const now = deps.now ?? Date.now

  const refuse = (reason: string, removed = false): V2StreamOpenResult => ({ ok: false, removed, reason })

  /** Only for a stream still in the table: once its window moved on, its page never hears of it again. */
  const emit = (s: Stream<Owner>, event: Omit<StreamRelayEvent, 'socketId'>): void => {
    if (streams.has(s.id) && deps.alive(s.owner)) deps.send(s.owner, { socketId: s.id, ...event })
  }

  const closeSocket = (s: Stream<Owner>, code: number, reason: string): void => {
    try {
      s.ws.close(code, reason)
    } catch {
      // already closing
    }
  }

  /** The one close the page hears: report it, then forget the stream. */
  const end = (s: Stream<Owner>, code: number, reason: string): void => {
    if (!streams.has(s.id)) return
    emit(s, { type: 'close', code, reason })
    streams.delete(s.id)
  }

  const onBinary = (s: Stream<Owner>, buf: ArrayBuffer): void => {
    const chunk = new Uint8Array(buf)
    if (s.budget.admit(chunk)) {
      s.refusingSince = null
      emit(s, { type: 'binary', data: chunk })
      return
    }
    // Under the mark, a refusal is only a delta waiting for its keyframe: the renderer has kept up.
    if (s.budget.unacked() < STREAM_HIGH_WATER) {
      s.refusingSince = null
      return
    }
    const t = now()
    if (s.refusingSince === null) s.refusingSince = t
    else if (t - s.refusingSince >= STALL_MS) {
      end(s, STALL_CODE, 'renderer not reading')
      closeSocket(s, 1000, 'renderer not reading')
    }
  }

  async function open(owner: Owner, req: V2StreamOpenRequest): Promise<V2StreamOpenResult> {
    const { serverEntryId, path, query } = (req ?? {}) as Partial<V2StreamOpenRequest>
    if (typeof serverEntryId !== 'string' || !serverEntryId) throw new Error('serverEntryId is required')
    if (typeof path !== 'string' || !STREAM_PATH_RE.test(path)) return refuse('Bad stream path')
    if (typeof query !== 'string') return refuse('Bad stream query')
    let normalized: string
    try {
      normalized = streamQuery(Object.fromEntries(new URLSearchParams(query)))
    } catch (err) {
      return refuse(`Bad stream query: ${err instanceof Error ? err.message : String(err)}`)
    }
    // A remove still writing the list may yet fail and put the entry back: not final until it is written.
    const server = deps.entries.get(serverEntryId)
    if (!server) return goneRefusal(deps.entries.removing(serverEntryId))
    if (streams.watch(owner)) deps.watch(owner)
    const generation = streams.generation(owner)
    if (streams.atCapacity(owner)) return refuse('Too many sockets for this window')
    const token = (await deps.entries.token(serverEntryId)) ?? ''
    // Local with no running server has no URL to open: transient (as v2relay).
    if (isLocalEntryId(serverEntryId) && !token) return refuse('The local server is not running')
    // Removed or re-pointed while the token was read: this token goes nowhere (v2relay.ts explains the ordering).
    const moved = relayRefusal(server, deps.entries.get(serverEntryId), deps.entries.removing(serverEntryId))
    if (moved) return moved
    if (!deps.alive(owner)) return refuse('Window closed')
    if (streams.generation(owner) !== generation) return refuse('Window reloaded')
    if (streams.atCapacity(owner)) return refuse('Too many sockets for this window')
    let ws: StreamSocket
    try {
      ws = new deps.WebSocket(streamUrl(server.url, path, normalized))
      ws.binaryType = 'arraybuffer'
    } catch (err) {
      return refuse(`Could not open a socket: ${err instanceof Error ? err.message : String(err)}`)
    }
    const s: Stream<Owner> = { id: newId(), serverEntryId, owner, ws, token, budget: createBudget(), refusingSince: null, warned: false, helloSent: false }
    streams.add(s)
    let opened = false
    ws.addEventListener('open', () => {
      opened = true
      emit(s, { type: 'open' })
    })
    ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') emit(s, { type: 'text', data: e.data })
      else if (e.data instanceof ArrayBuffer) onBinary(s, e.data)
      else if (!s.warned) {
        s.warned = true
        console.warn(`v2stream: dropping a binary message that is not an ArrayBuffer (stream ${s.id})`)
      }
    })
    ws.addEventListener('error', () => {
      // Node's WebSocket fires error with no close on a refused connect: report the close ourselves.
      if (!opened) {
        end(s, 1006, 'connection failed')
        closeSocket(s, 1000, '')
      }
    })
    // Codes pass through as the server sent them.
    ws.addEventListener('close', (e) => end(s, e.code, e.reason))
    return { ok: true, socketId: s.id }
  }

  return {
    open,

    /** Text only: a renderer's binary, or a text past the server's frame limit, is dropped. The token goes into the first (the hello) only. */
    send(owner: Owner, socketId: unknown, text: unknown): void {
      const s = streams.owned(socketId, owner)
      if (!s || typeof text !== 'string') return
      if (Buffer.byteLength(text, 'utf8') > MAX_STREAM_TEXT_BYTES) return
      if (s.ws.readyState !== OPEN) return
      const out = s.helloSent ? text : withToken(text, s.token)
      s.helloSent = true
      try {
        s.ws.send(out)
      } catch {
        // closing: the close event follows
      }
    },

    ack(owner: Owner, socketId: unknown, bytes: unknown): void {
      const s = streams.owned(socketId, owner)
      if (!s || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return
      s.budget.ack(bytes)
      s.refusingSince = null
    },

    /** The page closed it: no close event follows. */
    close(owner: Owner, socketId: unknown): void {
      const s = streams.owned(socketId, owner)
      if (!s) return
      streams.delete(s.id)
      closeSocket(s, 1000, '')
    },

    /** The window's page is gone (closed, reloaded, crashed): drop its streams without telling it. */
    ownerGone(owner: Owner, reason: string): void {
      streams.bumpGeneration(owner)
      for (const s of streams.forOwner(owner)) {
        streams.delete(s.id)
        closeSocket(s, 1000, reason)
      }
    },

    /** An app server entry was removed or re-pointed: each page hears its streams close at once with 1012 (restart: reconnect later). */
    closeForServer(serverEntryId: string, reason: string): void {
      for (const s of streams.forServer(serverEntryId)) {
        end(s, 1012, reason)
        closeSocket(s, 1000, reason)
      }
    }
  }
}
