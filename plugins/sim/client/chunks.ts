// The sim client's /sim/stream parsing (iOS Simulator S1b-1), without Buffer (plugins/sim/shared/frames.ts is
// the server's): a binary message is u32be flags (bit 0 = keyframe) · u64be timestampMicros · an Annex-B access
// unit; the text message `format` names the codec and the coded size.

export interface StreamChunk { key: boolean; timestampMicros: number; au: Uint8Array }
export interface StreamFormat { codec: string; width: number; height: number; udid: string }

/** A binary stream message, or null when it is shorter than its header */
export function parseChunk(data: Uint8Array): StreamChunk | null {
  if (data.length < 12) return null
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const flags = view.getUint32(0)
  const ts = view.getBigUint64(4)
  return { key: (flags & 1) === 1, timestampMicros: Number(ts), au: data.subarray(12) }
}

/** A `format` text message, or null for anything else */
export function parseFormat(text: string): StreamFormat | null {
  let v: unknown
  try { v = JSON.parse(text) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.type !== 'format' || typeof o.codec !== 'string' || !/^avc1\.[0-9a-f]{6}$/i.test(o.codec)) return null
  if (!Number.isInteger(o.width) || !Number.isInteger(o.height) || typeof o.udid !== 'string') return null
  return { codec: o.codec, width: o.width as number, height: o.height as number, udid: o.udid }
}
