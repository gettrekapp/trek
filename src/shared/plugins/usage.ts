// The usage page's shared aggregation (AI usage page), part of the plugin contract: agents' usage hooks turn their log records
// into per-model counts and an hourly series. Pure: imported by plugins and tests.
import type { AgentModelUsage, AgentTokenCounts, AgentUsage, AgentUsageBucket, AgentUsageLimit } from './agents.ts'

export const HOUR_MS = 3_600_000
export const FIVE_HOURS_MS = 5 * HOUR_MS
export const WEEK_MS = 7 * 24 * HOUR_MS

/** One reply's tokens, as an agent's log records it: counts are finite and ≥ 0; summarizeUsage skips records that are not */
export interface UsageRecord extends AgentTokenCounts {
  /** ms since the epoch */
  at: number
  model: string
}

const zeroCounts = (): AgentTokenCounts => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 })

/** The note for log locations a scan could not read (none: undefined) */
export const skippedLogsNote = (n: number): string | undefined => (n > 0 ? `${n} log location${n === 1 ? '' : 's'} could not be read` : undefined)

const total = (c: AgentTokenCounts): number => c.input + c.output + c.cacheWrite + c.cacheRead

function add(to: AgentTokenCounts, from: AgentTokenCounts): void {
  to.input += from.input
  to.output += from.output
  to.cacheWrite += from.cacheWrite
  to.cacheRead += from.cacheRead
}

/** Where a window of `length` starts: the provider's (its reset − length) when a limit of that length resets after now, else now − length */
export function windowStart(limits: readonly AgentUsageLimit[], length: number, now: number): number {
  for (const limit of limits) {
    if (limit.windowMs !== length || limit.resetsAt === undefined) continue
    const reset = Date.parse(limit.resetsAt)
    if (Number.isFinite(reset) && reset > now) return reset - length
  }
  return now - length
}

/** Per-model counts for the 5-hour and weekly windows, and the last 7 days in hourly buckets */
export function summarizeUsage(records: readonly UsageRecord[], limits: readonly AgentUsageLimit[], now: number): Pick<AgentUsage, 'models' | 'series'> {
  const fiveFrom = windowStart(limits, FIVE_HOURS_MS, now)
  const weekFrom = windowStart(limits, WEEK_MS, now)
  const firstHour = Math.floor((now - WEEK_MS) / HOUR_MS) * HOUR_MS
  const lastHour = Math.floor(now / HOUR_MS) * HOUR_MS
  const buckets = new Array<number>((lastHour - firstHour) / HOUR_MS + 1).fill(0)
  const byModel = new Map<string, AgentModelUsage>()
  for (const r of records) {
    if (!Number.isFinite(r.at) || ![r.input, r.output, r.cacheWrite, r.cacheRead].every((n) => Number.isFinite(n) && n >= 0)) continue
    if (r.at > now || r.at < now - WEEK_MS) continue
    let m = byModel.get(r.model)
    if (!m) {
      m = { model: r.model, fiveHour: zeroCounts(), week: zeroCounts() }
      byModel.set(r.model, m)
    }
    if (r.at >= weekFrom) add(m.week, r)
    if (r.at >= fiveFrom) add(m.fiveHour, r)
    const i = Math.floor((r.at - firstHour) / HOUR_MS)
    if (i >= 0 && i < buckets.length) buckets[i] += r.input + r.output + r.cacheWrite
  }
  const models = [...byModel.values()]
    .filter((m) => total(m.week) > 0)
    .sort((a, b) => total(b.week) - total(a.week) || a.model.localeCompare(b.model))
  const series: AgentUsageBucket[] = buckets.map((tokens, i) => ({ at: new Date(firstHour + i * HOUR_MS).toISOString(), tokens }))
  return { models, series }
}
