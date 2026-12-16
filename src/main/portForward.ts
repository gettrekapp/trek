// The desktop side of remote stack port forwarding (spec 2026-12-16): for a worktree on a remote server, listens on
// the stack's own port numbers on this computer (127.0.0.1 and ::1, as browsers resolve *.localhost to both) and
// opens one /_tunnel socket per TCP connection, with the stored token in its hello. Electron-free so it can be tested
// with a fake socket (portForwardIpc.ts wires it to windows). The renderer never sees the token or the bytes.
// Never log a token here.
//
// Per connection: TCP stays paused until the server's `ready`, so no byte goes out before it and none is reordered;
// then binary both ways in frames of at most TUNNEL_MAX_FRAME. Node's WebSocket can't pause its reads, so a browser
// that stops reading has its connection cut past MAX_PENDING_TO_BROWSER; TCP → socket pauses on bufferedAmount.
import { createServer, type Server, type Socket } from 'node:net'
import { streamUrl } from '../shared/plugins/streamPath.ts'
import { isLocalEntryId } from '../shared/appServerRules.ts'
import { CLOSE_UNAUTHORIZED, PROTOCOL_VERSION_V2 } from '../shared/protocolV2.ts'
import { TUNNEL_CLOSE_REFUSED, TUNNEL_HIGH_WATER, TUNNEL_MAX_FRAME, TUNNEL_PATH, TUNNEL_READY, tunnelQuery } from '../shared/tunnel.ts'
import type { PortForwardEvent, PortForwardPortState, PortForwardRequest } from '../shared/types.ts'
import { MAX_REQUEST_PORTS } from './portForwardRules.ts'

/** Close a connection whose browser stopped reading with more than this waiting for it */
export const MAX_PENDING_TO_BROWSER = 8 * 1024 * 1024
const DRAIN_POLL_MS = 10
/** After a normal close, how long TCP may take to flush to the browser before it is cut (as the server's pipe.ts) */
const TCP_END_GRACE_MS = 5000
/** A connection whose server hasn't said `ready` by then is ended */
export const READY_TIMEOUT_MS = 15_000
const CONNECTING = 0
const OPEN = 1

/** The part of WebSocket the forwarder uses (Node's global WebSocket in main; a fake in tests). */
export interface TunnelSocket {
  binaryType: string
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (e: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (e: { code: number }) => void): void
}

export interface PortForwarderDeps<Owner> {
  WebSocket: new (url: string) => TunnelSocket
  /** The app server list, as v2stream reads it (appServers.ts) */
  entries: { get(id: string): { url: string } | undefined; token(id: string): Promise<string | null> }
  /** Tells a window a port's state changed after forward() returned (refused by the server) */
  send(owner: Owner, event: PortForwardEvent): void
  /** Default 127.0.0.1 and ::1 */
  bindHosts?: string[]
  /** Default READY_TIMEOUT_MS (tests shorten it) */
  readyTimeoutMs?: number
}

export const forwardKey = (r: Pick<PortForwardRequest, 'serverEntryId' | 'projectId' | 'worktreeId' | 'scope'>): string =>
  `${r.serverEntryId}:${r.projectId}:${r.worktreeId}${r.scope ? `:${r.scope}` : ''}`

interface Listener<Owner> {
  port: number
  key: string
  target: Omit<PortForwardRequest, 'ports' | 'scope'>
  owners: Set<Owner>
  servers: Server[]
  /** Each connection's kill (cut now, even mid-flush) */
  conns: Set<() => void>
  closed: boolean
  /** Settles once every host is bound (or one failed): a second forward of the port while binding waits on it. Set right after the listener goes in the table. */
  bound: Promise<PortForwardPortState> | null
}

const isIPv6 = (host: string): boolean => host.includes(':')

const toBytes = (data: unknown): Uint8Array | null =>
  data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null

export function createPortForwarder<Owner>(deps: PortForwarderDeps<Owner>) {
  const hosts = deps.bindHosts ?? ['127.0.0.1', '::1']
  const readyTimeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS
  const listeners = new Map<number, Listener<Owner>>()
  /** Each owner's forward() calls still binding */
  const inflight = new Map<Owner, Set<{ gone: boolean }>>()

  /** The server, or null for an IPv6 loopback this machine doesn't have (IPv4 alone is fine) */
  const listenOn = (host: string, port: number, onConn: (c: Socket) => void): Promise<Server | null> =>
    new Promise((resolve, reject) => {
      const server = createServer(onConn)
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (isIPv6(host) && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) resolve(null)
        else reject(err)
      })
      server.listen(port, host, () => resolve(server))
    })

  const close = (l: Listener<Owner>): void => {
    if (l.closed) return
    l.closed = true
    if (listeners.get(l.port) === l) listeners.delete(l.port)
    for (const s of l.servers) s.close()
    for (const kill of [...l.conns]) kill()
  }

  const tell = (l: Listener<Owner>, state: PortForwardPortState): void => {
    for (const owner of l.owners) deps.send(owner, { key: l.key, ports: [state] })
  }

  const tunnel = (l: Listener<Owner>, tcp: Socket): void => {
    tcp.on('error', () => {})
    // Nothing is read until the server is ready
    tcp.pause()
    tcp.setNoDelay(true)
    const entry = l.closed ? undefined : deps.entries.get(l.target.serverEntryId)
    if (!entry) return void tcp.destroy()
    let ws: TunnelSocket
    try {
      ws = new deps.WebSocket(streamUrl(entry.url, TUNNEL_PATH, tunnelQuery({ ...l.target, port: l.port })))
      ws.binaryType = 'arraybuffer'
    } catch {
      return void tcp.destroy()
    }
    let ready = false
    /** The pipe is over (nothing more goes either way); TCP may still be flushing to the browser */
    let ended = false
    let drain: ReturnType<typeof setInterval> | undefined
    let grace: ReturnType<typeof setTimeout> | undefined
    const readyTimer = setTimeout(() => finish(false), readyTimeoutMs)

    /**
     * Ends the pipe once. `flush`: what the socket already handed TCP still reaches the browser (a normal close),
     * then TCP is cut after TCP_END_GRACE_MS whatever the browser does; otherwise TCP is cut now.
     */
    const finish = (flush: boolean): void => {
      if (!ended) {
        ended = true
        clearTimeout(readyTimer)
        clearInterval(drain)
        drain = undefined
        if (ws.readyState === CONNECTING || ws.readyState === OPEN) {
          try {
            ws.close(1000)
          } catch {
            // already closing
          }
        }
      }
      if (!flush || tcp.destroyed) return kill()
      if (grace) return
      // Read (and drop) what the browser still sends, so its FIN arrives and TCP closes on its own
      tcp.resume()
      tcp.end()
      grace = setTimeout(kill, TCP_END_GRACE_MS)
      grace.unref?.()
    }
    /** Cuts TCP now, flushing or not (errors, a stalled browser, the listener closing) */
    function kill(): void {
      clearTimeout(grace)
      l.conns.delete(kill)
      if (!ended) finish(false)
      tcp.destroy()
    }
    l.conns.add(kill)

    const send = (data: string | Uint8Array): boolean => {
      try {
        ws.send(data)
        return true
      } catch {
        finish(false)
        return false
      }
    }
    ws.addEventListener('open', () => {
      deps.entries.token(l.target.serverEntryId).then(
        (token) => {
          if (!ended && ws.readyState === OPEN) send(JSON.stringify({ type: 'hello', protocolVersion: PROTOCOL_VERSION_V2, token: token ?? '' }))
        },
        () => finish(false)
      )
    })
    ws.addEventListener('message', (e) => {
      // Closing (ours or the server's): nothing more is piped
      if (ended || ws.readyState !== OPEN) return
      if (!ready) {
        if (e.data === TUNNEL_READY) {
          ready = true
          clearTimeout(readyTimer)
          tcp.resume()
        }
        return
      }
      const bytes = toBytes(e.data)
      if (!bytes || tcp.destroyed || !tcp.writable) return
      tcp.write(bytes)
      if (tcp.writableLength > MAX_PENDING_TO_BROWSER) finish(false)
    })
    ws.addEventListener('close', (e) => {
      if (e.code === TUNNEL_CLOSE_REFUSED && !l.closed) {
        finish(false)
        tell(l, { port: l.port, state: 'refused', message: 'not running on the server' })
        return close(l)
      }
      if (e.code === CLOSE_UNAUTHORIZED && !l.closed) tell(l, { port: l.port, state: 'error', message: 'the server refused the token' })
      // A normal close (the target closed its end), or TUNNEL_CLOSE_CONNECT_FAILED (the service is still starting:
      // the browser retries on its own): what came before it still reaches the browser.
      finish(true)
    })
    // Node's WebSocket fires error (then close) when the connection fails: nothing to flush that close would keep
    ws.addEventListener('error', () => finish(false))
    tcp.on('data', (chunk: Buffer) => {
      if (ended || !ready || ws.readyState !== OPEN) return
      for (let i = 0; i < chunk.length; i += TUNNEL_MAX_FRAME) if (!send(chunk.subarray(i, i + TUNNEL_MAX_FRAME))) return
      if (ws.bufferedAmount > TUNNEL_HIGH_WATER && !drain) {
        tcp.pause()
        drain = setInterval(() => {
          if (ended || ws.readyState !== OPEN) return finish(false)
          if (ws.bufferedAmount <= TUNNEL_HIGH_WATER / 2) {
            clearInterval(drain)
            drain = undefined
            tcp.resume()
          }
        }, DRAIN_POLL_MS)
      }
    })
    // The browser ended its side. The protocol has no half-close, and a net server without allowHalfOpen ends ours
    // too, so the tunnel closes normally (browsers don't half-close a request they want answered).
    tcp.on('end', () => finish(true))
    tcp.on('close', kill)
  }

  const bind = async (l: Listener<Owner>): Promise<PortForwardPortState> => {
    const { port } = l
    try {
      for (const host of hosts) {
        const s = await listenOn(host, port, (c) => tunnel(l, c))
        if (!s) continue
        l.servers.push(s)
        // Stopped while binding: what was bound closes
        if (l.closed) s.close()
      }
      if (l.closed) return stopped(port)
      if (l.servers.length === 0) throw new Error(`could not listen on port ${port}`)
      return { port, state: 'forwarding' }
    } catch (err) {
      close(l)
      const code = (err as NodeJS.ErrnoException).code
      return code === 'EADDRINUSE'
        ? { port, state: 'busy', message: `port ${port} is in use on this computer` }
        : { port, state: 'error', message: (err as Error).message }
    }
  }

  /** The owner lets go of the listener; the last one out closes it */
  const release = (owner: Owner, l: Listener<Owner> | undefined): void => {
    if (l && l.owners.delete(owner) && l.owners.size === 0) close(l)
  }
  const stopped = (port: number): PortForwardPortState => ({ port, state: 'error', message: 'stopped' })

  const forwardOne = async (owner: Owner, req: PortForwardRequest, key: string, port: number): Promise<PortForwardPortState> => {
    const existing = listeners.get(port)
    if (existing) {
      if (existing.key !== key) return { port, state: 'busy', message: `port ${port} is forwarded by another panel or worktree` }
      existing.owners.add(owner)
      const state: PortForwardPortState = (await existing.bound) ?? { port, state: 'forwarding' }
      if (state.state !== 'forwarding') existing.owners.delete(owner)
      return state
    }
    const l: Listener<Owner> = {
      port,
      key,
      // No scope: the tunnel names the worktree, the scope is only this side's key
      target: { serverEntryId: req.serverEntryId, projectId: req.projectId, worktreeId: req.worktreeId },
      owners: new Set([owner]),
      servers: [],
      conns: new Set(),
      closed: false,
      bound: null
    }
    // In the table before the first await, so a concurrent forward of this port joins instead of binding again
    listeners.set(port, l)
    l.bound = bind(l)
    return l.bound
  }

  return {
    async forward(owner: Owner, req: PortForwardRequest): Promise<PortForwardEvent> {
      if (isLocalEntryId(req.serverEntryId)) throw new Error('the local server needs no forwarding')
      if (!deps.entries.get(req.serverEntryId)) throw new Error('this server is no longer listed')
      const ports = [...new Set(req.ports)].filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535).slice(0, MAX_REQUEST_PORTS)
      const key = forwardKey(req)
      // Cancelled by ownerGone: a page reloaded mid-forward keeps none of the ports bound for it
      const call = { gone: false }
      const calls = inflight.get(owner) ?? new Set()
      inflight.set(owner, calls.add(call))
      const states: PortForwardPortState[] = []
      try {
        for (const port of ports) {
          if (call.gone) {
            states.push(stopped(port))
            continue
          }
          const state = await forwardOne(owner, req, key, port)
          if (call.gone && state.state === 'forwarding') {
            release(owner, listeners.get(port))
            states.push(stopped(port))
          } else states.push(state)
        }
      } finally {
        calls.delete(call)
        if (calls.size === 0 && inflight.get(owner) === calls) inflight.delete(owner)
      }
      return { key, ports: states }
    },
    stop(owner: Owner, key: string): void {
      for (const l of [...listeners.values()]) if (l.key === key) release(owner, l)
    },
    /** The owner's page is gone (closed, reloaded, crashed): its ports, and any forward still binding for it, stop */
    ownerGone(owner: Owner): void {
      for (const call of inflight.get(owner) ?? []) call.gone = true
      inflight.delete(owner)
      for (const l of [...listeners.values()]) release(owner, l)
    },
    /** An app server entry was removed or re-pointed: its forwarded ports close (the windows already know) */
    closeForServer(serverEntryId: string): void {
      for (const l of [...listeners.values()]) if (l.target.serverEntryId === serverEntryId) close(l)
    }
  }
}
