// /sim/stream (iOS Simulator S1a): one trek-sim stream per device, fanned out to its viewers. Each viewer starts at
// a keyframe; a viewer more than HIGH_WATER behind drops frames until the next keyframe (asking for one once it has
// drained below LOW_WATER). The format message goes out again when the codec or the size (rotation: trek-sim's
// streamResized) changes. trek-sim says no streamEnded when it crashes, so its exit ends every stream.
// Viewers send input up the same socket (S2): JSON text messages, through a per-device queue to trek-sim's `input` op,
// once the viewer has its format (touch coordinates are fractions of the frame it describes).
import type { PluginStreamContext, PluginStreamSocket, ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { encodeStreamChunk } from '../shared/frames.ts'
import { parseInput } from '../shared/input.ts'
import { createInputQueue } from './inputQueue.ts'
import type { Helper } from './helper.ts'
import type { Devices } from './devices.ts'

const HIGH_WATER = 512 * 1024
/** Viewers joining a running stream share one keyFrame request per this long */
const JOIN_KEY_FRAME_MS = 500
const LOW_WATER = 128 * 1024
const SCALE = 0.5
const FPS = 30
/** A WebSocket close reason's limit is 123 bytes of UTF-8 */
const MAX_REASON_BYTES = 123

interface Viewer {
  id: number
  socket: PluginStreamSocket
  /** Skipping frames until the next keyframe (a new viewer, or one that fell behind) */
  waitingForKey: boolean
  /** Fell behind and hasn't yet asked the helper for a keyframe */
  wantsKeyRequest: boolean
  sentFormat: boolean
  /** Has had a format: its input means something */
  hadFormat: boolean
}
interface DeviceStream {
  udid: string
  streamId: number
  width: number
  height: number
  codec?: string
  viewers: Set<Viewer>
  /** streamStart's request; `started` once it answered */
  starting: Promise<void>
  started: boolean
  /** helper exits before this stream was created: after another exit, trek-sim's stream is gone */
  epoch: number
  /** When a joining viewer last asked for a keyframe */
  joinKeyAt?: number
  /** trek-sim said the size changed (streamResized): streamStart's reply, if it comes later, is stale */
  resized?: boolean
}

/** `text` cut to at most MAX_REASON_BYTES of UTF-8, at a character boundary */
export function closeReason(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_REASON_BYTES) return text
  let out = ''
  let bytes = 0
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (bytes + n > MAX_REASON_BYTES) break
    out += ch
    bytes += n
  }
  return out
}
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const reasonOf = (err: unknown): string => closeReason(messageOf(err))

/** The `avc1.PPCCLL` codec string from an Annex-B keyframe's SPS (profile, constraints, level), if it has one */
export function codecFromKeyFrame(au: Uint8Array): string | undefined {
  for (let i = 0; i + 6 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1 && (au[i + 3] & 0x1f) === 7) {
      return 'avc1.' + [au[i + 4], au[i + 5], au[i + 6]].map((b) => b.toString(16).padStart(2, '0')).join('')
    }
  }
  return undefined
}

export function createStreams(
  host: Pick<ServerPluginHost, 'log' | 'isEnabled'>,
  helper: Pick<Helper, 'request' | 'onVideo' | 'onEvent' | 'onExit'>,
  devices: Pick<Devices, 'forWorktree' | 'state' | 'touch'>,
  options: { now?: () => number } = {}
) {
  const now = options.now ?? Date.now
  const byUdid = new Map<string, DeviceStream>()
  const byId = new Map<number, DeviceStream>()
  let nextStreamId = 1
  let disposed = false
  let helperExits = 0
  let nextViewerId = 1
  const input = createInputQueue({ send: (udid, event) => helper.request('input', { udid, event }), log: host.log })

  const forget = (stream: DeviceStream): void => {
    if (byUdid.get(stream.udid) === stream) byUdid.delete(stream.udid)
    byId.delete(stream.streamId)
  }
  const sendFormat = (stream: DeviceStream, viewer: Viewer): void => {
    // Both the codec (first keyframe) and the size (streamStart's reply) must be known.
    if (viewer.sentFormat || !stream.codec || !stream.width) return
    viewer.sentFormat = true
    viewer.hadFormat = true
    viewer.socket.send(JSON.stringify({ type: 'format', codec: stream.codec, width: stream.width, height: stream.height, udid: stream.udid }))
  }
  const askKeyFrame = (stream: DeviceStream): void => {
    // Before streamStart answers there's no stream to ask (and its first frame is a keyframe anyway).
    if (!stream.started) return
    void helper.request('keyFrame', { streamId: stream.streamId }).catch((err) => host.log.warn(`sim: keyFrame: ${messageOf(err)}`))
  }
  const stop = (stream: DeviceStream): void => {
    forget(stream)
    // Disposed: the helper is stopped next, and its streams with it.
    if (disposed) return
    const send = (err?: unknown): void => {
      // Gone with the helper, or never sent (the helper wasn't running).
      if (disposed || helperExits !== stream.epoch || (err as { code?: string } | undefined)?.code === 'UNAVAILABLE') return
      void helper.request('streamStop', { streamId: stream.streamId }).catch((err) => host.log.warn(`sim: streamStop: ${messageOf(err)}`))
    }
    // trek-sim runs each request on its own, so a streamStop sent now could overtake the streamStart. A start that
    // failed here (say it timed out) may still succeed in trek-sim, so it is stopped too (an unknown id answers {}).
    if (stream.started) send()
    else stream.starting.then(() => send(), send)
  }

  helper.onVideo((frame) => {
    const stream = byId.get(frame.streamId)
    if (!stream) return
    if (frame.key) {
      // frame.au is a view into the decoder's buffer: read it now, keep nothing of it.
      const codec = codecFromKeyFrame(frame.au)
      if (codec && codec !== stream.codec) {
        stream.codec = codec
        for (const v of stream.viewers) v.sentFormat = false
      }
    }
    let chunk: Buffer | undefined
    for (const viewer of stream.viewers) {
      if (frame.key) {
        sendFormat(stream, viewer)
        // A keyframe before the size is known (streamStart not yet answered) can't start a viewer.
        if (viewer.sentFormat) viewer.waitingForKey = false
      }
      const buffered = viewer.socket.bufferedAmount()
      if (viewer.waitingForKey) {
        if (viewer.wantsKeyRequest && buffered < LOW_WATER) {
          viewer.wantsKeyRequest = false
          askKeyFrame(stream)
        }
        continue
      }
      if (buffered > HIGH_WATER) {
        viewer.waitingForKey = true
        viewer.wantsKeyRequest = true
        continue
      }
      chunk ??= encodeStreamChunk(frame.key, frame.timestampMicros, frame.au)
      viewer.socket.send(chunk)
    }
  })
  helper.onEvent((e) => {
    if (typeof e.streamId !== 'number') return
    const stream = byId.get(e.streamId)
    if (!stream) return
    if (e.event === 'streamResized') {
      const { width, height } = e
      if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return
      stream.width = width
      stream.height = height
      stream.resized = true
      // Each viewer reconfigures its decoder for the new size, then starts again at the next keyframe. trek-sim
      // doesn't send one for a resize (the new size's first IDR may even have come before this event), so ask.
      for (const v of stream.viewers) {
        v.sentFormat = false
        v.waitingForKey = true
        sendFormat(stream, v)
      }
      askKeyFrame(stream)
      return
    }
    if (e.event !== 'streamEnded') return
    forget(stream)
    // Before the viewers close (their viewerGone then finds no finger): a device still booted gets its finger lifted;
    // one that left booted has nothing to lift.
    input.clear(stream.udid, { lift: devices.state(stream.udid) === 'booted' })
    for (const v of [...stream.viewers]) v.socket.close(4004, 'stream ended')
  })
  helper.onExit(({ gaveUp }) => {
    helperExits++
    const all = [...byId.values()]
    for (const s of all) forget(s)
    // trek-sim's HID connections went with it: nothing to lift.
    for (const s of all) input.clear(s.udid)
    for (const s of all) for (const v of [...s.viewers]) v.socket.close(gaveUp ? 4005 : 4004, gaveUp ? 'trek-sim stopped' : 'trek-sim restarted')
  })

  const accept = (socket: PluginStreamSocket, ctx: PluginStreamContext): void => {
    const viewer: Viewer = { id: nextViewerId++, socket, waitingForKey: true, wantsKeyRequest: false, sentFormat: false, hadFormat: false }
    let stream: DeviceStream | undefined
    let closed = false
    const projectId = ctx.query.get('projectId')
    // Registered before any await: a listener registered after the socket closed never fires.
    socket.onMessage((text) => {
      if (!stream || !viewer.hadFormat || byId.get(stream.streamId) !== stream) return
      // The plugin turned off for the project after the stream opened
      if (!projectId || !host.isEnabled(projectId)) return
      const event = parseInput(text)
      if (event) input.push(stream.udid, viewer.id, event)
    })
    socket.onClose(() => {
      closed = true
      if (!stream) return
      // Before the stream stops: a finger this viewer held is lifted first.
      input.viewerGone(stream.udid, viewer.id)
      stream.viewers.delete(viewer)
      if (stream.viewers.size === 0 && byId.get(stream.streamId) === stream) stop(stream)
    })
    if (disposed) {
      socket.close(1001, 'server shutting down')
      return
    }
    // The server doesn't gate streams by project, and the query is the client's.
    if (!projectId || !host.isEnabled(projectId)) {
      socket.close(4005, 'the iOS Simulator plugin is off for this project')
      return
    }
    void (async () => {
      let device, own
      try {
        ;({ device, own } = await devices.forWorktree(projectId, ctx.query.get('worktreeId')))
      } catch (err) {
        const reason = (err as { details?: { reason?: string } }).details?.reason
        socket.close(reason === 'unavailable' || reason === 'off' ? 4005 : 4004, reasonOf(err))
        return
      }
      if (closed) return
      if (disposed) {
        socket.close(1001, 'server shutting down')
        return
      }
      if (device.state !== 'booted') {
        // A live stream's queue is its own to clear (streamEnded).
        if (!byUdid.has(device.udid)) input.clear(device.udid)
        socket.close(4004, 'not booted')
        return
      }
      let s = byUdid.get(device.udid)
      if (!s) {
        const streamId = nextStreamId++
        const created: DeviceStream = {
          udid: device.udid,
          streamId,
          width: 0,
          height: 0,
          viewers: new Set(),
          started: false,
          epoch: helperExits,
          starting: helper.request('streamStart', { udid: device.udid, streamId, scale: SCALE, fps: FPS }).then((r: { width: number; height: number }) => {
            created.started = true
            if (!created.resized) {
              created.width = r.width
              created.height = r.height
              return
            }
            // Resized before the reply: its size is newer, and the keyframe its viewers wait for wasn't asked yet.
            if (byId.get(created.streamId) === created) askKeyFrame(created)
          })
        }
        byUdid.set(created.udid, created)
        byId.set(created.streamId, created)
        s = created
      } else if (s.joinKeyAt === undefined || now() - s.joinKeyAt >= JOIN_KEY_FRAME_MS) {
        // A burst of joins (a reconnect, several windows) shares one: its keyframe starts them all.
        if (s.started) s.joinKeyAt = now()
        askKeyFrame(s)
      }
      stream = s
      s.viewers.add(viewer)
      if (own) {
        // Bookkeeping only: it never closes the stream.
        try { devices.touch(device.udid) } catch (err) { host.log.warn(`sim: touching ${device.udid}: ${messageOf(err)}`) }
      }
      try {
        await s.starting
      } catch (err) {
        if (byId.get(s.streamId) === s) {
          stop(s)
          const code = (err as { code?: string }).code === 'UNAVAILABLE' ? 4005 : 4004
          for (const v of [...s.viewers]) v.socket.close(code, reasonOf(err))
        }
        return
      }
      if (closed) return
      sendFormat(s, viewer)
    })().catch((err) => {
      host.log.warn(`sim: /sim/stream: ${messageOf(err)}`)
      socket.close(4004, reasonOf(err))
    })
  }

  return {
    accept,
    /** The per-device input queue the viewers' input goes through; an agent's input shares it (S4: one finger per device) */
    input,
    /** How many viewers the device's stream has now */
    viewers: (udid: string): number => byUdid.get(udid)?.viewers.size ?? 0,
    /** Dispose: every viewer closes with 1001 and every helper stream stops */
    closeAll(): void {
      disposed = true
      const all = [...byId.values()]
      for (const s of all) stop(s)
      for (const s of all) for (const v of [...s.viewers]) v.socket.close(1001, 'server shutting down')
    }
  }
}
