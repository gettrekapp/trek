// Where an agent touched the simulator (iOS Simulator S4): the `sim.agentTouch` event in fractions of the picture,
// placed over the canvas. The canvas shows the frame scaled to fit (object-fit: contain), so a fraction maps through
// the letterboxed picture rect, as pointer.ts's frameFraction maps the other way.
import type { SimAgentTouchEvent } from './api.ts'
import { clamp01, type Rect } from './pointer.ts'

/** How long a marker shows (sim.css's sim-marker-fade); a timer removes it if animationend never comes */
export const MARKER_MS = 600
/** How long the header says "Agent" after a marker */
export const AGENT_BADGE_MS = 2000

/** The picture's rect inside a canvas box of `box` CSS px showing `frame` (its pixel size); null when either is empty */
export function pictureRect(box: { width: number; height: number }, frame: { width: number; height: number }): Rect | null {
  if (!frame.width || !frame.height || !box.width || !box.height) return null
  const scale = Math.min(box.width / frame.width, box.height / frame.height)
  const width = frame.width * scale, height = frame.height * scale
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height }
}

/** A fraction of the picture as CSS px within the canvas box */
export function markerStyle(rect: Rect, x: number, y: number): { left: number; top: number } {
  return { left: rect.left + clamp01(x) * rect.width, top: rect.top + clamp01(y) * rect.height }
}

/** A swipe's line: it starts at (`left`, `top`), `length` px long, turned `angle` degrees (clockwise from the right) */
export function swipeStyle(rect: Rect, x: number, y: number, toX: number, toY: number): { left: number; top: number; length: number; angle: number } {
  const from = markerStyle(rect, x, y)
  const to = markerStyle(rect, toX, toY)
  const dx = to.left - from.left, dy = to.top - from.top
  return { ...from, length: Math.hypot(dx, dy), angle: (Math.atan2(dy, dx) * 180) / Math.PI }
}

const unit = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1

/** The event checked: a tap at (x, y), or a swipe from (x, y) to (toX, toY); null for anything else */
export function parseAgentTouch(data: unknown): SimAgentTouchEvent | null {
  const e = data as Partial<SimAgentTouchEvent> | null
  if (!e || typeof e !== 'object' || typeof e.udid !== 'string' || !e.udid || !unit(e.x) || !unit(e.y)) return null
  if (e.kind === 'tap') return { udid: e.udid, x: e.x, y: e.y, kind: 'tap' }
  if (e.kind === 'swipe' && unit(e.toX) && unit(e.toY)) return { udid: e.udid, x: e.x, y: e.y, toX: e.toX, toY: e.toY, kind: 'swipe' }
  return null
}
