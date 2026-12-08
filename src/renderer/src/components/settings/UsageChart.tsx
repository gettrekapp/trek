import type { ChartLine } from '../../../../shared/usageProjection'

const W = 300
const H = 64

/** One limit's window: the approximate curve so far, the dashed projection, and the 100% line */
export function UsageChart({ line }: { line: ChartLine }): React.JSX.Element {
  const span = line.end - line.start
  const x = (at: number): number => Math.max(0, Math.min(W, ((at - line.start) / span) * W))
  const y = (percent: number): number => H - 2 - (Math.max(0, Math.min(percent, 100)) / 100) * (H - 4)
  const path = (points: { at: number; percent: number }[]): string =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.at).toFixed(1)},${y(p.percent).toFixed(1)}`).join(' ')
  return (
    <svg className="usage-chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Usage over this window (approximate)">
      <line className="usage-chart-limit" x1={0} x2={W} y1={y(100)} y2={y(100)} />
      <path className="usage-chart-actual" d={path(line.actual)} />
      {line.projection.length > 1 && <path className="usage-chart-projection" d={path(line.projection)} />}
    </svg>
  )
}
