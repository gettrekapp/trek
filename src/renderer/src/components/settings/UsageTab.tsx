import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useAppStore } from '../../store'
import { getBackend, subscribeBackend } from '../../backend'
import type { AgentUsageEntry } from '../../../../shared/protocolV2'
import type { AgentModelUsage, AgentUsage, AgentUsageLimit } from '../../../../shared/plugins/agents'
import { chartLine, projectLimit } from '../../../../shared/usageProjection'
import { barLevel, formatTokens, formatWhen, modelRows, oldestChecked, projectionText, usageCards } from '../../usageView'
import { UsageChart } from './UsageChart'

const REFRESH_MS = 60_000

type Span = 'fiveHour' | 'week'

/** Settings → Usage (AI usage page): each agent's plan limits, when they run out at this pace, and tokens by model. */
export function UsageTab({ visible }: { visible: boolean }): React.JSX.Element {
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  const serverAgents = useAppStore((s) => s.serverAgents)
  const [entries, setEntries] = useState<AgentUsageEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadedAt, setLoadedAt] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [span, setSpan] = useState<Span>('week')
  const asked = useRef(0)

  const load = useCallback(async () => {
    const n = ++asked.current
    setLoading(true)
    try {
      const got = await backend.agents.usage()
      if (n !== asked.current) return
      setEntries(got)
      setError(null)
      setLoadedAt(Date.now())
    } catch (err) {
      if (n === asked.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (n === asked.current) setLoading(false)
    }
  }, [backend])

  useEffect(() => {
    if (!visible) return
    void load()
    const id = setInterval(() => void load(), REFRESH_MS)
    return () => {
      clearInterval(id)
      asked.current++ // an answer still in flight never lands after hide or unmount
    }
  }, [visible, load])

  useEffect(() => {
    if (!visible) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [visible])

  // Until the server's agent list is known the installed filter can't apply: no cards rather than a flicker of unfiltered ones
  const cards = entries && serverAgents ? usageCards(entries, serverAgents.agents) : []
  const glyphs = new Map((serverAgents?.agents ?? []).map((a) => [a.provider, a.glyph]))

  const checked = (entries ? oldestChecked(cards) : null) ?? loadedAt

  return (
    <>
      <div className="usage-head">
        <p className="settings-desc">
          Use on the server&apos;s machine, Trek&apos;s sessions or not. Plan limits come from each agent&apos;s provider; the run-out time assumes
          the pace so far this window continues.
        </p>
        <div className="usage-head-actions">
          {checked !== null && <span className="settings-desc">Checked {formatWhen(checked, now)}</span>}
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => {
              if (!loading) void load()
            }}
            aria-busy={loading}
            aria-label="Refresh usage"
            title="Refresh usage"
          >
            ↻
          </button>
        </div>
      </div>
      {entries !== null && cards.some((c) => c.usage && c.usage.models.length > 0) && (
        <div className="usage-span">
          <span className="settings-desc">Tokens:</span>
          <div className="usage-span-buttons" role="group" aria-label="Token window">
            {(['fiveHour', 'week'] as const).map((s) => (
              <button key={s} type="button" className={`btn btn-ghost${span === s ? ' open' : ''}`} aria-pressed={span === s} onClick={() => setSpan(s)}>
                {s === 'fiveHour' ? '5 h' : 'Week'}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && (
        <div className="usage-error" role="alert">
          Usage could not be loaded: {error}{' '}
          <button type="button" className="btn btn-ghost" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      {(entries === null || (serverAgents === null && entries.length > 0)) && !error && <p className="settings-desc">Loading usage…</p>}
      {entries !== null && entries.length === 0 && <p className="settings-desc">No agents are on in this project.</p>}
      {entries !== null && entries.length > 0 && serverAgents !== null && cards.length === 0 && (
        <p className="settings-desc">None of this project&apos;s agents report usage on this server.</p>
      )}
      {cards.map((entry) => (
        <AgentCard key={entry.provider} entry={entry} glyph={glyphs.get(entry.provider)} now={now} span={span} />
      ))}
    </>
  )
}

function AgentCard({ entry, glyph, now, span }: { entry: AgentUsageEntry; glyph?: string; now: number; span: Span }): React.JSX.Element {
  const usage = entry.usage
  const note = entry.error ?? usage?.note
  return (
    <section className="usage-card">
      <h3 className="usage-card-title">
        {glyph && <span className="usage-glyph">{glyph}</span>}
        {entry.label}
      </h3>
      {note && <p className="settings-desc usage-note">{note}</p>}
      {!usage && !entry.error && <p className="settings-desc">This agent doesn&apos;t report usage.</p>}
      {usage && (
        <>
          {usage.limits.map((limit, i) => (
            <LimitRow key={`${i}:${limit.label}`} limit={limit} series={usage.series} now={now} />
          ))}
          {usage.models.length === 0 ? <p className="settings-desc">No usage in the last 7 days.</p> : <ModelTable models={usage.models} span={span} />}
        </>
      )}
    </section>
  )
}

function LimitRow({ limit, series, now }: { limit: AgentUsageLimit; series: AgentUsage['series']; now: number }): React.JSX.Element {
  const when = (ms: number): string => formatWhen(ms, now)
  const sentence = projectionText(projectLimit(limit, now), when)
  const line = chartLine(limit, series, now)
  const resetsAt = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN
  const resetsText = Number.isFinite(resetsAt) ? `resets ${when(resetsAt)}` : ''
  const resets = resetsText ? ` · ${resetsText}` : ''
  return (
    <div className="usage-limit">
      <div className="usage-limit-head">
        <span className="usage-limit-label">{limit.label}</span>
        <span className="settings-desc">
          {Math.round(limit.usedPercent)}%{resets}
        </span>
      </div>
      <div className="usage-bar" role="meter" aria-label={`${limit.label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(limit.usedPercent)} aria-valuetext={`${Math.round(limit.usedPercent)}% used${resetsText ? `, ${resetsText}` : ''}`}>
        <div className={`usage-bar-fill usage-${barLevel(limit.usedPercent)}`} style={{ width: `${Math.min(100, Math.max(0, limit.usedPercent))}%` }} />
      </div>
      {sentence && <span className="settings-desc">{sentence}</span>}
      {line && (
        <>
          <UsageChart line={line} />
          <span className="settings-desc usage-chart-caption">Approximate: shaped by token use in the logs</span>
        </>
      )}
    </div>
  )
}

function ModelTable({ models, span }: { models: AgentModelUsage[]; span: Span }): React.JSX.Element {
  const rows = modelRows(models, span)
  if (rows.length === 0) return <p className="settings-desc">{span === 'fiveHour' ? 'No usage in the last 5 hours.' : 'No usage in the last 7 days.'}</p>
  return (
    <div className="usage-models">
      <table className="usage-table">
        <thead>
          <tr>
            <th>Model</th>
            <th>Input</th>
            <th>Output</th>
            <th>Cache write</th>
            <th>Cache read</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => {
            const c = m[span]
            return (
              <tr key={m.model}>
                <td className="usage-model">{m.model}</td>
                <td>{formatTokens(c.input)}</td>
                <td>{formatTokens(c.output)}</td>
                <td>{formatTokens(c.cacheWrite)}</td>
                <td>{formatTokens(c.cacheRead)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
