// src/renderer/src/components/workflows/WorkflowRunsPanel.tsx
// Runs mode's side panel: the run list, then the run shown. With no runs, one line and a way to start one.
import type { Workflow, WorkflowRun, WorkflowRunSummary } from '../../../../shared/model/workflows'
import { scheduleTimeZone } from '../../workflows'
import { RunDetail } from './RunDetail'
import { OFFLINE_LINE, useSubjectLabel } from './runHooks'
import { RunList } from './RunList'

interface Props {
  workflow: Workflow
  runs: readonly WorkflowRunSummary[] | null
  listError: string | null
  /** The run shown (runToShow) */
  runId: string | null
  /** It, once fetched */
  run: WorkflowRun | null
  runError: string | null
  offline: boolean
  visible: boolean
  picked: string | null
  reveal: { nodeId: string; seq: number } | null
  onRevealed(seq: number): void
  onSelectRun(runId: string): void
  onPickStep(nodeId: string): void
  onAnswered(): void
  /** Why Run… can't start (runBlocked), or null */
  runBlocked: string | null
  onRun(): void
}

export function WorkflowRunsPanel(p: Props): React.JSX.Element {
  const label = useSubjectLabel()
  const loading = <p className="muted">{p.offline ? OFFLINE_LINE : 'Loading…'}</p>
  return (
    <div className="wf-runs-panel">
      <h3 className="wf-inspector-title">Runs</h3>
      {p.listError && <div className="error">{p.listError}</div>}
      {p.runs === null ? (
        !p.listError && loading
      ) : p.runs.length === 0 && p.runId === null ? (
        <div className="wf-empty">
          <span>No runs yet.</span>
          <button type="button" className="primary wf-empty-run" disabled={p.offline || p.runBlocked !== null} title={p.runBlocked ?? undefined} onClick={p.onRun}>
            ▶ Run…
          </button>
        </div>
      ) : (
        <RunList runs={p.runs} selected={p.runId} visible={p.visible} label={label} onSelect={p.onSelectRun} />
      )}
      {p.runError && <div className="error">{p.runError}</div>}
      {p.runId !== null &&
        (p.run ? (
          <RunDetail
            key={p.run.id}
            run={p.run}
            currentVersion={p.workflow.version}
            timeZone={scheduleTimeZone(p.workflow)}
            offline={p.offline}
            visible={p.visible}
            label={label}
            picked={p.picked}
            reveal={p.reveal}
            onRevealed={p.onRevealed}
            onPickStep={p.onPickStep}
            onAnswered={p.onAnswered}
          />
        ) : (
          // While the list is on its way too, its Loading… line says it for both
          !p.runError && (p.runs !== null || p.listError !== null) && loading
        ))}
    </div>
  )
}
