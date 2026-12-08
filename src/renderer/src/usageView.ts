// The Usage tab's formatting and which agents get a card (AI usage page). Pure: imported by tests.
import type { AgentModelUsage } from '../../shared/plugins/agents'
import type { AgentInfo, AgentUsageEntry } from '../../shared/protocolV2'
import type { Projection } from '../../shared/usageProjection'

export function formatTokens(n: number): string {
  const short = (v: number, unit: string): string => `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))}${unit}`
  if (n >= 1e9) return short(n / 1e9, 'B')
  if (n >= 1e6) return short(n / 1e6, 'M')
  if (n >= 1e3) return short(n / 1e3, 'k')
  return String(Math.round(n))
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const m = minutes % 60
    return m ? `${hours} h ${m} min` : `${hours} h`
  }
  const days = Math.floor(hours / 24)
  const h = hours % 24
  return h ? `${days} d ${h} h` : `${days} d`
}

export type BarLevel = 'ok' | 'warn' | 'high'

export const barLevel = (percent: number): BarLevel => (percent >= 90 ? 'high' : percent >= 75 ? 'warn' : 'ok')

/** The time when it is today, the short weekday and time within the next 6 days, else the short date and time (ICU's narrow no-break space before AM/PM made a plain one) */
export function formatWhen(ms: number, now: number, locale?: string): string {
  const time = new Date(ms).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ')
  if (new Date(ms).toDateString() === new Date(now).toDateString()) return time
  const ahead = ms - now
  if (ahead > 0 && ahead < 6 * 86_400_000) return `${new Date(ms).toLocaleDateString(locale, { weekday: 'short' })} ${time}`
  return `${new Date(ms).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}, ${time}`
}

export function projectionText(p: Projection, when: (ms: number) => string): string {
  switch (p.kind) {
    case 'runsOut':
      return `Runs out ≈ ${when(p.at)} (${formatDuration(p.beforeResetMs)} before reset)`
    case 'onPace':
      return `On pace: ≈ ${Math.round(p.percentAtReset)}% at reset`
    case 'reached':
      return `Limit reached · resets ${when(p.resetsAt)}`
    case 'early':
      return 'Not enough use yet to estimate'
    case 'reset':
      return 'This window has reset'
    case 'unknown':
      return ''
  }
}

/** The agents to show: those with usage data (limits, models or a note) or an error, and the others while installed (none known: all) */
export function usageCards(entries: readonly AgentUsageEntry[], agents: readonly Pick<AgentInfo, 'provider' | 'installed'>[] | undefined): AgentUsageEntry[] {
  // A hook that found nothing (no limits, models or note) counts as no data: Codex's hook answers even where Codex was never installed.
  const hasData = (e: AgentUsageEntry): boolean =>
    e.error !== undefined || (e.usage !== undefined && (e.usage.limits.length > 0 || e.usage.models.length > 0 || e.usage.note !== undefined))
  return entries.filter((e) => hasData(e) || agents === undefined || agents.some((a) => a.provider === e.provider && a.installed))
}

/** The oldest `checkedAt` among the entries (ms), or null when none has one or it does not parse */
export function oldestChecked(entries: readonly Pick<AgentUsageEntry, 'checkedAt'>[]): number | null {
  const times = entries.map((e) => (e.checkedAt ? Date.parse(e.checkedAt) : NaN)).filter(Number.isFinite)
  return times.length > 0 ? Math.min(...times) : null
}

/** A window's model rows: biggest total (all four counts) first, models with none in the window left out */
export function modelRows(models: readonly AgentModelUsage[], span: 'fiveHour' | 'week'): AgentModelUsage[] {
  const total = (m: AgentModelUsage): number => m[span].input + m[span].output + m[span].cacheWrite + m[span].cacheRead
  return models.filter((m) => total(m) > 0).sort((a, b) => total(b) - total(a))
}
