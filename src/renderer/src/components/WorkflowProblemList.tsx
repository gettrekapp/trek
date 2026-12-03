import type { WorkflowProblem } from '../../../shared/model/workflows'

/** Problems as lines: an error with ⚠, a warning in the attention colour; the config field first where there is one */
export function ProblemList({ problems }: { problems: readonly WorkflowProblem[] }): React.JSX.Element | null {
  if (problems.length === 0) return null
  return (
    <ul className="workflow-problems">
      {problems.map((p, i) => (
        <li key={i} className={p.severity === 'error' ? 'error-text' : 'workflow-warning'}>
          {p.severity === 'error' ? '⚠ ' : ''}
          {p.field ? `${p.field}: ` : ''}
          {p.message}
        </li>
      ))}
    </ul>
  )
}
