// trek-sim's stdio frames (iOS Simulator S1a): u32be length (of kind + payload) · u8 kind · payload.
// 'J' payload: UTF-8 JSON. 'V' payload: u32be streamId · u32be flags (bit 0 keyframe) · u64be timestampMicros · AU.
export const KIND_JSON = 0x4a
export const KIND_VIDEO = 0x56
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
const VIDEO_HEADER_BYTES = 16

/**
 * A decoded frame. For a video frame, `au` is a view into the decoder's internal buffer, valid only during the
 * `onFrame` call. Copy it (`Buffer.from(au)`) to keep it past the callback.
 */
export type HelperFrame =
  | { kind: typeof KIND_JSON; json: Record<string, unknown> }
  | { kind: typeof KIND_VIDEO; streamId: number; key: boolean; timestampMicros: bigint; au: Uint8Array }

function assertFits(frameBytes: number): void {
  if (frameBytes > MAX_FRAME_BYTES) throw new Error(`trek-sim frame too large (${frameBytes} bytes)`)
}

export function encodeJson(value: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  assertFits(1 + body.length)
  const out = Buffer.alloc(5 + body.length)
  out.writeUInt32BE(1 + body.length, 0)
  out[4] = KIND_JSON
  body.copy(out, 5)
  return out
}

export function encodeVideo(streamId: number, key: boolean, timestampMicros: bigint, au: Uint8Array): Buffer {
  assertFits(1 + VIDEO_HEADER_BYTES + au.length)
  const out = Buffer.alloc(5 + VIDEO_HEADER_BYTES + au.length)
  out.writeUInt32BE(1 + VIDEO_HEADER_BYTES + au.length, 0)
  out[4] = KIND_VIDEO
  out.writeUInt32BE(streamId, 5)
  out.writeUInt32BE(key ? 1 : 0, 9)
  out.writeBigUInt64BE(timestampMicros, 13)
  out.set(au, 5 + VIDEO_HEADER_BYTES)
  return out
}

/**
 * Collects stdout chunks and calls `onFrame` per whole frame. A malformed frame throws (the caller restarts the
 * helper). After a throw the decoder is dead: later `push` calls do nothing, so a dying helper's trailing output
 * does not throw again. `onFrame` must not throw: a throw from it surfaces from `push` as a protocol error.
 */
export class FrameDecoder {
  #buf: Buffer = Buffer.alloc(0)
  #onFrame: (frame: HelperFrame) => void
  #failed = false
  constructor(onFrame: (frame: HelperFrame) => void) {
    this.#onFrame = onFrame
  }
  push(chunk: Uint8Array): void {
    if (this.#failed) return
    try {
      this.#drain(chunk)
    } catch (err) {
      this.#failed = true
      this.#buf = Buffer.alloc(0)
      throw err
    }
  }
  #drain(chunk: Uint8Array): void {
    this.#buf = this.#buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.#buf, chunk])
    while (this.#buf.length >= 4) {
      const length = this.#buf.readUInt32BE(0)
      if (length < 1 || length > MAX_FRAME_BYTES) throw new Error(`trek-sim frame too large or empty (${length} bytes)`)
      if (this.#buf.length < 4 + length) return
      const kind = this.#buf[4]
      const payload = this.#buf.subarray(5, 4 + length)
      this.#buf = this.#buf.subarray(4 + length)
      if (kind === KIND_JSON) {
        let json: unknown
        try {
          json = JSON.parse(payload.toString('utf8'))
        } catch {
          throw new Error('trek-sim sent bad JSON')
        }
        if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('trek-sim sent a JSON frame that is not an object')
        this.#onFrame({ kind: KIND_JSON, json: json as Record<string, unknown> })
      } else if (kind === KIND_VIDEO) {
        if (payload.length < VIDEO_HEADER_BYTES) throw new Error('trek-sim sent a short video frame')
        this.#onFrame({
          kind: KIND_VIDEO,
          streamId: payload.readUInt32BE(0),
          key: (payload.readUInt32BE(4) & 1) === 1,
          timestampMicros: payload.readBigUInt64BE(8),
          au: payload.subarray(VIDEO_HEADER_BYTES)
        })
      } else {
        throw new Error(`trek-sim sent an unknown frame kind ${kind}`)
      }
    }
  }
}

/** One /sim/stream binary message: u32be flags (bit 0 keyframe) · u64be timestampMicros · AU. */
export function encodeStreamChunk(key: boolean, timestampMicros: bigint, au: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + au.length)
  out.writeUInt32BE(key ? 1 : 0, 0)
  out.writeBigUInt64BE(timestampMicros, 4)
  out.set(au, 12)
  return out
}

/** Whether an Annex-B access unit holds an IDR slice (NAL type 5). Kept for S1b and tests (trek-sim flags keyframes). */
export function isKeyFrameAU(au: Uint8Array): boolean {
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      if ((au[i + 3] & 0x1f) === 5) return true
      i += 2
    }
  }
  return false
}
