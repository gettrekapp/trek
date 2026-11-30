// plugins/sim/shared/input.ts
// Viewer input on /sim/stream (iOS Simulator S2): JSON text messages from the column to the server, forwarded to
// trek-sim's `input` op. Touch coordinates are fractions (0…1) of the current video frame, top-left origin.
export const MAX_TEXT = 4096
export const BUTTONS = ['home', 'lock', 'side', 'siri', 'volumeUp', 'volumeDown', 'shake'] as const
export const ORIENTATIONS = ['portrait', 'portraitUpsideDown', 'landscapeLeft', 'landscapeRight'] as const
export type SimButton = (typeof BUTTONS)[number]
export type SimOrientation = (typeof ORIENTATIONS)[number]
export type SimInput =
  | { t: 'touch'; phase: 'down' | 'move' | 'up'; x: number; y: number }
  | { t: 'key'; dir: 'down' | 'up'; usage: number }
  | { t: 'text'; text: string }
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
