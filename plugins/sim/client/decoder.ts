// The sim client's H.264 decode controller (iOS Simulator S1b-1) over WebCodecs, injected so tests need none:
// one VideoDecoder per codec and size, configured for Annex-B (no `description`) and low latency. Chunks are
// dropped until a keyframe after each (re)configure, while the decode queue is backed up (deltas until the next
// keyframe), and after a decode error (on a fresh decoder). No WebCodecs or an unsupported codec → 'unsupported'.
import type { StreamChunk, StreamFormat } from './chunks.ts'

export interface VideoDecoderConfigLike { codec: string; codedWidth: number; codedHeight: number; optimizeForLatency: boolean }
export interface VideoDecoderLike {
  readonly decodeQueueSize: number
  readonly state: string
  configure(config: VideoDecoderConfigLike): void
  decode(chunk: unknown): void
  close(): void
}
export interface VideoDecoderClassLike {
  new (init: { output(frame: unknown): void; error(err: unknown): void }): VideoDecoderLike
  isConfigSupported(config: VideoDecoderConfigLike): Promise<{ supported?: boolean }>
}
export type EncodedVideoChunkClassLike = new (init: { type: 'key' | 'delta'; timestamp: number; data: Uint8Array }) => unknown

export interface DecoderDeps {
  VideoDecoder: VideoDecoderClassLike | undefined
  EncodedVideoChunk: EncodedVideoChunkClassLike | undefined
  /** A decoded VideoFrame: the receiver closes it */
  onFrame(frame: unknown): void
  /** 'unsupported', or a decode error's text */
  onError(message: string): void
}

export interface SimDecoder {
  configure(format: StreamFormat): Promise<void>
  push(chunk: StreamChunk): void
  close(): void
}

/** Over this many queued chunks, deltas are dropped until the next keyframe */
const MAX_QUEUE = 8

export function createDecoder(deps: DecoderDeps): SimDecoder {
  let decoder: VideoDecoderLike | null = null
  let config: VideoDecoderConfigLike | null = null
  let waitingKey = true
  let generation = 0
  let closed = false

  const closeDecoder = (): void => {
    const d = decoder
    decoder = null
    if (d && d.state !== 'closed') {
      try { d.close() } catch { /* already closed */ }
    }
  }

  const make = (cfg: VideoDecoderConfigLike): void => {
    const VD = deps.VideoDecoder as VideoDecoderClassLike
    const d: VideoDecoderLike = new VD({
      output: (frame) => deps.onFrame(frame),
      error: (err) => { if (d === decoder) fail(err) }
    })
    decoder = d
    waitingKey = true
    d.configure(cfg)
  }

  // A failed decoder is closed by WebCodecs: start a fresh one with the same (supported) config, from a keyframe.
  const fail = (err: unknown): void => {
    closeDecoder()
    deps.onError(String(err))
    if (!closed && config && !decoder) {
      try { make(config) } catch (e) { deps.onError(String(e)) }
    }
  }

  return {
    async configure(format) {
      if (closed) return
      if (!deps.VideoDecoder || !deps.EncodedVideoChunk) { deps.onError('unsupported'); return }
      const cfg: VideoDecoderConfigLike = { codec: format.codec, codedWidth: format.width, codedHeight: format.height, optimizeForLatency: true }
      if (decoder && config && config.codec === cfg.codec && config.codedWidth === cfg.codedWidth && config.codedHeight === cfg.codedHeight) return
      const gen = ++generation
      let supported = false
      try { supported = (await deps.VideoDecoder.isConfigSupported(cfg)).supported === true } catch { supported = false }
      if (closed || gen !== generation) return
      closeDecoder()
      config = cfg
      if (!supported) { config = null; deps.onError('unsupported'); return }
      try { make(cfg) } catch (err) { fail(err) }
    },
    push(chunk) {
      const d = decoder
      if (closed || !d || !deps.EncodedVideoChunk) return
      if (!chunk.key && (waitingKey || d.decodeQueueSize > MAX_QUEUE)) { waitingKey = true; return }
      try {
        d.decode(new deps.EncodedVideoChunk({ type: chunk.key ? 'key' : 'delta', timestamp: chunk.timestampMicros, data: chunk.au }))
        waitingKey = false
      } catch (err) {
        fail(err)
      }
    },
    close() {
      closed = true
      generation++
      closeDecoder()
      config = null
    }
  }
}
