// plugins/sim/shared/input.ts
// Viewer input on /sim/stream (iOS Simulator S2): JSON text messages from the column to the server, forwarded to
// trek-sim's `input` op. Touch coordinates are fractions (0…1) of the current video frame, top-left origin.
// Counts UTF-16 code units (String.length), not code points.
export const MAX_TEXT = 4096
// Cut to at most `max` UTF-16 units without splitting a surrogate pair (no lone surrogate at the end).
export function truncateText(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text
  let end = max
  const last = text.charCodeAt(end - 1)
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--
  return text.slice(0, end)
}
export const BUTTONS = ['home', 'lock', 'side', 'siri', 'volumeUp', 'volumeDown', 'shake'] as const
export const ORIENTATIONS = ['portrait', 'portraitUpsideDown', 'landscapeLeft', 'landscapeRight'] as const
export type SimButton = (typeof BUTTONS)[number]
export type SimOrientation = (typeof ORIENTATIONS)[number]
export type SimInput =
  | { t: 'touch'; phase: 'down' | 'move' | 'up'; x: number; y: number }
  // A whole tap (S4, agents): trek-sim sends down, a ~50 ms hold and up as one HID send, so it can't become a long press
  | { t: 'tap'; x: number; y: number }
  | { t: 'key'; dir: 'down' | 'up'; usage: number }
  // `settle` (S4, agents only; viewers' text never has it): trek-sim replies once the guest has taken the keys
  | { t: 'text'; text: string; settle?: true }
  | { t: 'button'; name: SimButton }
  | { t: 'rotate'; to: SimOrientation }

const unit = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1

export function parseInput(raw: string): SimInput | null {
  let v: unknown
  try { v = JSON.parse(raw) } catch { return null }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  switch (o.t) {
    case 'touch':
      return (o.phase === 'down' || o.phase === 'move' || o.phase === 'up') && unit(o.x) && unit(o.y)
        ? { t: 'touch', phase: o.phase, x: o.x, y: o.y } : null
    case 'tap':
      return unit(o.x) && unit(o.y) ? { t: 'tap', x: o.x, y: o.y } : null
    case 'key':
      return (o.dir === 'down' || o.dir === 'up') && Number.isInteger(o.usage) && (o.usage as number) >= 0x04 && (o.usage as number) <= 0xe7
        ? { t: 'key', dir: o.dir, usage: o.usage as number } : null
    case 'text':
      return typeof o.text === 'string' && o.text.length > 0 && o.text.length <= MAX_TEXT ? { t: 'text', text: o.text } : null
    case 'button':
      return (BUTTONS as readonly unknown[]).includes(o.name) ? { t: 'button', name: o.name as SimButton } : null
    case 'rotate':
      return (ORIENTATIONS as readonly unknown[]).includes(o.to) ? { t: 'rotate', to: o.to as SimOrientation } : null
    default:
      return null
  }
}
