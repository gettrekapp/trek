// Under the canvas: the workflow's problems, each a button that selects its step and brings it into
// view; with none, whether it can run (and, when it is off, a button to turn it on).
import type { WorkflowProblem } from '../../../shared/model/workflows'
import type { Graph } from '../workflowGraph'
import { problemTarget } from '../workflowGraph'

interface Props {
  graph: Graph
  problems: readonly WorkflowProblem[]
  /** The workflow is stored off */
  off: boolean
  disabled: boolean
  onShow(nodeId: string): void
  onEnable(): void
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export function WorkflowProblemsStrip({ graph, problems, off, disabled, onShow, onEnable }: Props): React.JSX.Element {
  const errors = problems.filter((p) => p.severity === 'error').length
  const warnings = problems.length - errors
  if (errors === 0) {
    return (
      <div className="wf-strip ok" role="status">
        <span>{warnings === 0 ? 'No problems' : plural(warnings, 'warning')}</span>
        {off ? (
          <>
            <span className="muted">· It is off, so it can’t run.</span>
            <button type="button" disabled={disabled} onClick={onEnable}>
              Turn it on
            </button>
          </>
        ) : (
          <span className="muted">· It can run.</span>
        )}
        {warnings > 0 && <StripList graph={graph} problems={problems} onShow={onShow} />}
      </div>
    )
  }
  return (
    <div className="wf-strip" role="region" aria-label="Problems">
      <span className="wf-strip-count error-text">
        {plural(errors, 'problem')}
        {warnings > 0 ? `, ${plural(warnings, 'warning')}` : ''} · it can’t run until they are fixed
      </span>
      <StripList graph={graph} problems={problems} onShow={onShow} />
    </div>
  )
}

function StripList({ graph, problems, onShow }: { graph: Graph; problems: readonly WorkflowProblem[]; onShow(nodeId: string): void }): React.JSX.Element {
  return (
    <ul className="wf-strip-list">
      {problems.map((p, i) => {
        const at = problemTarget(graph, p)
        return (
          <li key={i}>
            <button type="button" className={`wf-strip-item ${p.severity}`} disabled={at === null} onClick={() => at !== null && onShow(at)}>
              {p.severity === 'error' ? '⚠ ' : ''}
              {at !== null && <code>{at}</code>}
              {at !== null && p.field ? ` · ${p.field}` : ''}
              {at !== null ? ': ' : ''}
              {p.message}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
