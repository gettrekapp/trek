import type { Workflow, WorkflowProblem } from '../../../shared/model/workflows'
import { editorOutline, problemsOf } from '../workflows'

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

/** The Editor tab until the canvas comes: the steps in the order they run, where each port leads, and their problems. Read-only. */
export function WorkflowEditorTab({ workflow }: { workflow: Workflow }): React.JSX.Element {
  const { steps, general } = editorOutline(workflow, problemsOf(workflow))
  return (
    <div className="workflow-outline">
      <p className="muted workflow-outline-note">A canvas to edit the steps is on its way. Until then, here are the steps in the order they run, with their problems.</p>
      <ProblemList problems={general} />
      <ol className="workflow-steps">
        {steps.map((s) => (
          <li key={s.node.id} className={`workflow-step${s.reachable ? '' : ' dim'}`}>
            <div className="workflow-step-head">
              <strong>{s.label}</strong> <code>{s.node.id}</code>
              {!s.reachable && <span className="muted"> · never runs: nothing leads to it</span>}
            </div>
            {s.summary && <div className="workflow-step-summary">{s.summary}</div>}
            {s.next.length > 0 && <div className="workflow-step-next muted">{s.next.map((n) => `${n.port} → ${n.to ?? 'nothing'}`).join(' · ')}</div>}
            <ProblemList problems={s.problems} />
          </li>
        ))}
      </ol>
    </div>
  )
}
