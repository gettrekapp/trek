// The main-process plugin stream relay's pure rules (iOS Simulator S1b-1).
// The generic relay treats every stream's binary chunks as "flags u32be first": that is the documented binary
// layout for plugin streams today (the sim plugin; PROTOCOL.md "Plugin stream sockets").
export const STREAM_HIGH_WATER = 2 * 1024 * 1024

/** Bit 0 of a /<id>/<name> binary chunk's first u32be: the keyframe flag (plugins/sim/README.md). */
export function isKeyChunk(chunk: Uint8Array): boolean {
  return chunk.length >= 4 && (chunk[3] & 1) === 1
}

/** Bytes forwarded to the renderer but not yet acked. Over the mark, deltas wait for the next keyframe. */
export function createBudget(highWater = STREAM_HIGH_WATER) {
  let unacked = 0
  let waitingForKey = false
  return {
    admit(chunk: Uint8Array): boolean {
      const key = isKeyChunk(chunk)
      if (waitingForKey && !key) return false
      if (!key && unacked >= highWater) {
        waitingForKey = true
        return false
      }
      waitingForKey = false
      unacked += chunk.length
      return true
    },
    ack(bytes: number): void {
      unacked = Math.max(0, unacked - Math.max(0, bytes))
    }
  }
}
