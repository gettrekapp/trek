// src/renderer/src/components/workflows/RunList.tsx
// The workflow's runs, newest first, in the side panel: a row shows a run on the canvas and its detail below.
import type { WorkflowRunSummary } from '../../../../shared/model/workflows'
import { isActiveStatus, startedByText } from '../../workflows'
import { RUN_STATUS_WORDS, runDuration } from '../../workflowRuns'
import { useNow, when } from './runHooks'
import { WorkflowMark } from './WorkflowMark'

interface Props {
  runs: readonly WorkflowRunSummary[]
  /** The run shown */
  selected: string | null
  /** The page shows: durations tick only then */
  visible: boolean
  label(subject: WorkflowRunSummary['subject']): string
  onSelect(runId: string): void
}

export function RunList({ runs, selected, visible, label, onSelect }: Props): React.JSX.Element {
  const now = useNow(visible && runs.some((r) => isActiveStatus(r.status)))
  return (
    <ul className="workflow-runs" aria-label="Runs">
      {runs.map((r) => (
        <li key={r.id}>
          <button type="button" className="workflow-run-open" data-run={r.id} aria-current={r.id === selected ? 'true' : undefined} onClick={() => onSelect(r.id)}>
            <WorkflowMark status={r.status} label={RUN_STATUS_WORDS[r.status]} decorative />
            <span className="wf-run-row-main">
              <strong>{RUN_STATUS_WORDS[r.status]}</strong> · {runDuration(r, now)} · {when(r.startedAt)}
            </span>
            <span className="muted wf-run-row-line">
              <span className="workflow-run-by">{startedByText(r)}</span> · {label(r.subject)}
            </span>
            {r.error && (
              <span className="muted workflow-run-error" title={r.error}>
                {r.error}
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  )
}
