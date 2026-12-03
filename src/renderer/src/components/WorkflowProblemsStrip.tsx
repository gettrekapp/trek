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
      <div className="wf-strip ok" role="region" aria-label="Problems">
        <span role="status">
          <span className={warnings > 0 ? 'wf-strip-warnings' : undefined}>{warnings === 0 ? 'No problems' : plural(warnings, 'warning')}</span>
          <span className="muted">{off ? ' · It is off, so it can’t run.' : ' · It can run.'}</span>
        </span>
        {off && (
          <button type="button" disabled={disabled} onClick={onEnable}>
            Turn it on
          </button>
        )}
        {warnings > 0 && <StripList graph={graph} problems={problems} onShow={onShow} />}
      </div>
    )
  }
  return (
    <div className="wf-strip" role="region" aria-label="Problems">
      <span className="wf-strip-count error-text" role="status">
        {plural(errors, 'problem')}
        {warnings > 0 ? `, ${plural(warnings, 'warning')}` : ''} · it can’t run until {errors === 1 ? 'it is' : 'they are'} fixed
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
        const mark = p.severity === 'error' ? '⚠ ' : ''
        return (
          <li key={i}>
            {at === null ? (
              // The workflow's own (or a step that is gone): nothing to show on the canvas
              <span className={`wf-strip-item ${p.severity}`}>
                {mark}
                {p.message}
              </span>
            ) : (
              <button type="button" className={`wf-strip-item ${p.severity}`} onClick={() => onShow(at)}>
                {mark}
                <code>{at}</code>
                {p.field ? ` · ${p.field}` : ''}
                {': '}
                {p.message}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
