// When a plan limit runs out at the current pace, and the usage page's approximate chart line
// (AI usage page). Pure: the renderer formats what this decides.
import type { AgentUsageBucket, AgentUsageLimit } from './plugins/agents.ts'
import { HOUR_MS } from './plugins/usage.ts'

/** Less use than this into a window is too little to estimate from */
export const MIN_ELAPSED_MS = 5 * 60_000

export type Projection =
  | { kind: 'unknown' }
  | { kind: 'reached'; resetsAt: number }
  | { kind: 'reset' }
  | { kind: 'early' }
  | { kind: 'runsOut'; at: number; beforeResetMs: number }
  | { kind: 'onPace'; percentAtReset: number }

interface Window {
  start: number
  end: number
}

function windowOf(limit: AgentUsageLimit): Window | null {
  if (limit.resetsAt === undefined || limit.windowMs === undefined) return null
  if (!Number.isFinite(limit.windowMs) || limit.windowMs <= 0) return null
  const end = Date.parse(limit.resetsAt)
  if (!Number.isFinite(end)) return null
  return { start: end - limit.windowMs, end }
}

/** The window-average pace: percent used over the time since the window began, carried to 100% or the reset */
export function projectLimit(limit: AgentUsageLimit, now: number): Projection {
  if (!Number.isFinite(limit.usedPercent)) return { kind: 'unknown' }
  const w = windowOf(limit)
  if (!w) return { kind: 'unknown' }
  if (w.end <= now) return { kind: 'reset' }
  if (limit.usedPercent >= 100) return { kind: 'reached', resetsAt: w.end }
  const elapsed = now - w.start
  if (elapsed < MIN_ELAPSED_MS || limit.usedPercent <= 0) return { kind: 'early' }
  const rate = limit.usedPercent / elapsed
  const at = now + (100 - limit.usedPercent) / rate
  if (at < w.end) return { kind: 'runsOut', at: Math.round(at), beforeResetMs: Math.round(w.end - at) }
  return { kind: 'onPace', percentAtReset: Math.floor(rate * (w.end - w.start) + 1e-9) }
}

export interface ChartPoint {
  at: number
  percent: number
}

export interface ChartLine {
  start: number
  end: number
  /** From 0 at the window's start to usedPercent now, shaped by the hourly tokens (approximate) */
  actual: ChartPoint[]
  /** Dashed: from now at the window-average pace; empty when there is nothing to project */
  projection: ChartPoint[]
}

export function chartLine(limit: AgentUsageLimit, series: readonly AgentUsageBucket[], now: number): ChartLine | null {
  if (!Number.isFinite(limit.usedPercent)) return null
  const w = windowOf(limit)
  if (!w || now < w.start) return null
  const used = limit.usedPercent
  const inWindow = series
    .map((b) => ({ at: Date.parse(b.at), tokens: b.tokens }))
    .filter((b) => b.at + HOUR_MS > w.start && b.at <= now)
  const sum = inWindow.reduce((n, b) => n + b.tokens, 0)
  const actual: ChartPoint[] = [{ at: w.start, percent: 0 }]
  if (sum > 0) {
    let cum = 0
    for (const b of inWindow) {
      cum += b.tokens
      const at = Math.min(b.at + HOUR_MS, now)
      if (at >= now) break
      actual.push({ at, percent: (used * cum) / sum })
    }
  }
  actual.push({ at: Math.min(now, w.end), percent: used })
  const p = projectLimit(limit, now)
  const projection: ChartPoint[] =
    p.kind === 'runsOut'
      ? [{ at: now, percent: used }, { at: p.at, percent: 100 }]
      : p.kind === 'onPace'
        ? [{ at: now, percent: used }, { at: w.end, percent: p.percentAtReset }]
        : []
  return { start: w.start, end: w.end, actual, projection }
}
