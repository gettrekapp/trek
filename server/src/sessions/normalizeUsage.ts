// A plugin's usage answer, cut down to the shape agents.usage promises: a fresh object with only the
// known fields, wrong-typed entries dropped or zeroed, so a sloppy plugin can't break the wire or the page.
import type { AgentModelUsage, AgentTokenCounts, AgentUsage, AgentUsageBucket, AgentUsageLimit } from '../../../src/shared/plugins/agents.ts'

const NOTE_MAX = 300

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const count = (v: unknown): number => (finite(v) && v >= 0 ? v : 0)
const isoOf = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function counts(v: unknown): AgentTokenCounts {
  const c = isObject(v) ? v : {}
  return { input: count(c.input), output: count(c.output), cacheWrite: count(c.cacheWrite), cacheRead: count(c.cacheRead) }
}

/** The clean usage, or null when the value is not an object with `limits`, `models` and `series` arrays. */
export function normalizeUsage(value: unknown): AgentUsage | null {
  if (!isObject(value) || !Array.isArray(value.limits) || !Array.isArray(value.models) || !Array.isArray(value.series)) return null
  const limits: AgentUsageLimit[] = []
  for (const l of value.limits as unknown[]) {
    if (!isObject(l) || typeof l.label !== 'string' || !finite(l.usedPercent)) continue
    const limit: AgentUsageLimit = { label: l.label, usedPercent: l.usedPercent }
    const resetsAt = isoOf(l.resetsAt)
    if (resetsAt !== undefined) limit.resetsAt = resetsAt
    if (finite(l.windowMs) && l.windowMs > 0) limit.windowMs = l.windowMs
    limits.push(limit)
  }
  const models: AgentModelUsage[] = []
  for (const m of value.models as unknown[]) {
    if (!isObject(m) || typeof m.model !== 'string') continue
    models.push({ model: m.model, fiveHour: counts(m.fiveHour), week: counts(m.week) })
  }
  const series: AgentUsageBucket[] = []
  for (const b of value.series as unknown[]) {
    if (!isObject(b)) continue
    const at = isoOf(b.at)
    if (at === undefined || !finite(b.tokens) || b.tokens < 0) continue
    series.push({ at, tokens: b.tokens })
  }
  const usage: AgentUsage = { limits, models, series }
  if (typeof value.note === 'string' && value.note) usage.note = value.note.slice(0, NOTE_MAX)
  return usage
}
