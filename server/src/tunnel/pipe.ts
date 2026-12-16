// server/src/tunnel/pipe.ts — one tunnel socket ↔ one TCP connection (remote stack port forwarding). Binary
// frames only after `ready`; either side closing closes the other. Backpressure: TCP pauses while the socket has
// more than TUNNEL_HIGH_WATER unsent; the socket pauses while TCP's write buffer is full.
import type { Socket } from 'node:net'
import { WebSocket, type RawData } from 'ws'
import { TUNNEL_HIGH_WATER, TUNNEL_READY } from '../../../src/shared/tunnel.ts'

const DRAIN_POLL_MS = 10
/** After the socket closes, how long TCP may take to flush what it was sent before it is cut */
const TCP_END_GRACE_MS = 5000

export const rawBytes = (raw: RawData): Buffer =>
  Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer)

/**
 * Pipes `ws` and `tcp` (already connected) both ways and sends `ready`. `early`: binary frames the socket received
 * before TCP was up, written first. A paused `ws` (paused while TCP connected) is resumed here, unless TCP is
 * already full.
 */
export function pipeTunnel(ws: WebSocket, tcp: Socket, early: Buffer[] = []): void {
  let drainTimer: NodeJS.Timeout | undefined
  let ended = false
  let wsPausedForTcp = false
  const waitForDrain = (): void => {
    if (drainTimer) return
    tcp.pause()
    drainTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount <= TUNNEL_HIGH_WATER / 2) {
        clearInterval(drainTimer)
        drainTimer = undefined
        tcp.resume()
      }
    }, DRAIN_POLL_MS)
  }
  const toTcp = (buf: Buffer): void => {
    if (ended) return
    if (!tcp.write(buf) && !wsPausedForTcp) {
      wsPausedForTcp = true
      ws.pause()
      tcp.once('drain', () => {
        wsPausedForTcp = false
        if (ws.readyState === WebSocket.OPEN) ws.resume()
      })
    }
  }
  const end = (code: number, reason: string): void => {
    if (ended) return
    ended = true
    clearInterval(drainTimer)
    if (ws.readyState === WebSocket.OPEN) {
      // A paused socket would never read the client's close frame
      ws.resume()
      ws.close(code, reason)
    }
    // What the socket already handed TCP still goes out; then TCP is cut, whatever the other end does.
    tcp.end()
    setTimeout(() => tcp.destroy(), TCP_END_GRACE_MS).unref()
  }
  tcp.on('data', (chunk: Buffer) => {
    if (ws.readyState !== WebSocket.OPEN) return
    ws.send(chunk, { binary: true })
    if (ws.bufferedAmount > TUNNEL_HIGH_WATER) waitForDrain()
  })
  ws.on('message', (raw: RawData, isBinary: boolean) => {
    // Closing (revoked, or the other side ended): nothing more is piped
    if (ws.readyState !== WebSocket.OPEN) return
    if (!isBinary) return end(1003, 'binary frames only')
    toTcp(rawBytes(raw))
  })
  tcp.on('close', () => end(1000, 'closed'))
  tcp.on('error', () => {
    end(1011, 'connection error')
    tcp.destroy()
  })
  ws.on('close', () => end(1000, 'closed'))
  ws.send(TUNNEL_READY)
  for (const buf of early) toTcp(buf)
  if (!wsPausedForTcp && ws.isPaused) ws.resume()
}
