// The main-process plugin stream relay's pure rules (iOS Simulator S1b-1).
// The generic relay treats every stream's binary chunks as "flags u32be first": that is the documented binary
// layout for plugin streams today (the sim plugin; PROTOCOL.md "Plugin stream sockets").
export const STREAM_HIGH_WATER = 2 * 1024 * 1024
/** Unacked bytes at which even keyframes are refused (a stalled renderer) */
export const STREAM_HARD_CAP = 4 * STREAM_HIGH_WATER

/** Bit 0 of a /<id>/<name> binary chunk's first u32be: the keyframe flag (plugins/sim/README.md). */
export function isKeyChunk(chunk: Uint8Array): boolean {
  return chunk.length >= 4 && (chunk[3] & 1) === 1
}

/** Bytes forwarded to the renderer but not yet acked. Over the mark, deltas wait for the next keyframe. */
export function createBudget(highWater = STREAM_HIGH_WATER, hardCap = 4 * highWater) {
  // Cumulative: an ack never takes back more than was sent, so the renderer cannot bank credit ahead.
  let sent = 0
  let acked = 0
  let unacked = 0
  let waitingForKey = false
  return {
    /** Bytes forwarded and not yet acked */
    unacked(): number {
      return unacked
    },
    admit(chunk: Uint8Array): boolean {
      if (unacked >= hardCap) {
        waitingForKey = true
        return false
      }
      const key = isKeyChunk(chunk)
      if (waitingForKey && !key) return false
      if (!key && unacked >= highWater) {
        waitingForKey = true
        return false
      }
      waitingForKey = false
      sent += chunk.length
      unacked = sent - acked
      return true
    },
    ack(bytes: number): void {
      if (!Number.isFinite(bytes) || bytes <= 0) return
      acked = Math.min(sent, acked + bytes)
      unacked = sent - acked
    }
  }
}
