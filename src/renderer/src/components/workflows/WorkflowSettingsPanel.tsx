// src/renderer/src/components/workflows/WorkflowSettingsPanel.tsx
import { useEffect, useRef, useState } from 'react'
import type { Workflow, WorkflowProblem } from '../../../../shared/model/workflows'
import { MAX_WORKFLOW_DESCRIPTION, MAX_WORKFLOW_NAME } from '../../../../shared/model/workflows.ts'
import { getBackend } from '../../backend'
import { useFeatures } from '../../useFeatures'
import { localTimeZone } from '../../workflowGraph'
import { workflowSaves } from '../../workflowSaves'
import {
  CONCURRENCY_OPTIONS,
  DECIDE_PROVIDER_OPTIONS,
  allowsNoWorktree,
  nameError,
  nextRunText,
  saveErrorText,
  saveNotice,
  triggerOf,
  triggerProblemText,
  triggerSummary,
  withSettings,
  type SettingsPatch
} from '../../workflows'
import { useDraftValue } from '../useDraftValue'
import { WorkflowInputsEditor } from '../WorkflowInputsEditor'

const sameTrimmed = (edit: string, stored: string): boolean => edit.trim() === stored

interface Props {
  workflow: Workflow
  offline: boolean
  /** Just created: the name field takes the focus, its text selected */
  focusName: boolean
}

/**
 * A workflow's own settings, in the side panel while no step is selected, saved as they change: name,
 * description, what happens when a run is already going, the default Decide provider, runs without a
 * worktree, and the inputs the Run dialog asks for. On/off is the toolbar's switch. Every save goes
 * through the window's save queue, built from the newest stored workflow.
 */
export function WorkflowSettingsPanel({ workflow, offline, focusName }: Props): React.JSX.Element {
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const id = workflow.id
  // A server without workflowDecide has no Decide steps, so no default for them
  const decideOn = useFeatures().workflowDecide
  const nameField = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!focusName) return
    nameField.current?.focus()
    nameField.current?.select()
    // When it turns true, not only on mount: the page's `created` state can land a render after the
    // store's selection mounts this panel
  }, [focusName])
  const stepApprovalOn = useFeatures().workflowStepApproval

  /** A text field's save went through: tell the user when its problems keep it (or turned it) off */
  const noticeAfter =
    (patch: SettingsPatch) =>
    (result: { problems: WorkflowProblem[] }, from: Workflow): void =>
      setNotice(saveNotice(from, patch, result.problems))

  /** A switch or a choice: saved at once; a failure shows above the fields */
  const saveNow = (patch: SettingsPatch): void => {
    setError(null)
    const backend = getBackend()
    workflowSaves.enqueue(id, (latest) => withSettings(latest, patch)).then(
      (done) => {
        if (done.sent) setNotice(saveNotice(done.from, patch, done.result.problems))
      },
      (err: unknown) => setError(saveErrorText(err) ?? backend.errors.inline(err))
    )
  }

  const name = useDraftValue(id, workflow.name, (w, text) => withSettings(w, { name: text }), {
    field: 'Name',
    same: sameTrimmed,
    ready: (text) => nameError(text) === null,
    onSaved: noticeAfter({})
  })
  const description = useDraftValue(id, workflow.description ?? '', (w, text) => withSettings(w, { description: text }), {
    field: 'Description',
    same: sameTrimmed,
    onSaved: noticeAfter({})
  })
  const nameWhy = nameError(name.value) ?? name.error
  const nextRun = nextRunText(workflow)

  return (
    <div className="wf-settings">
      <h3 className="wf-inspector-title">Workflow</h3>
      <p className="muted wf-settings-meta">
        {triggerSummary(workflow)} · version {workflow.version}
        {nextRun ? ` · ${nextRun}` : ''}
      </p>
      {workflow.lastTriggerProblem && (
        <p className="muted wf-settings-meta workflow-trigger-problem" title={workflow.lastTriggerProblem.text}>
          {triggerProblemText(workflow.lastTriggerProblem, localTimeZone())}
        </p>
      )}
      {notice && (
        <div className="workflow-notice" role="status">
          {notice}
        </div>
      )}
      {error && <div className="error">{error}</div>}
      <label className="wf-setting">
        <span className="wf-setting-name">Name</span>
        <input
          ref={nameField}
          type="text"
          value={name.value}
          maxLength={MAX_WORKFLOW_NAME}
          disabled={offline}
          aria-invalid={nameWhy ? true : undefined}
          onChange={(e) => name.change(e.target.value)}
          onBlur={name.commit}
        />
      </label>
      {nameWhy && <div className="workflow-field-error error-text">{nameWhy}</div>}
      <label className="wf-setting">
        <span className="wf-setting-name">Description</span>
        <textarea
          rows={3}
          value={description.value}
          maxLength={MAX_WORKFLOW_DESCRIPTION}
          disabled={offline}
          placeholder="What it is for (optional)"
          onChange={(e) => description.change(e.target.value)}
          onBlur={description.commit}
        />
      </label>
      {description.error && <div className="workflow-field-error error-text">{description.error}</div>}
      <div className="wf-setting">
        <span className="wf-setting-name">When a run is going</span>
        <div className="workflow-choices" role="radiogroup" aria-label="When a run is going">
          {CONCURRENCY_OPTIONS.map((o) => (
            <label key={o.value} className="workflow-choice">
              <input type="radio" name={`concurrency-${id}`} checked={workflow.settings.concurrency === o.value} disabled={offline} onChange={() => saveNow({ concurrency: o.value })} />
              <span>
                <strong>{o.label}</strong> <span className="muted">{o.line}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
      {stepApprovalOn && (
        <div className="wf-setting">
          <span className="wf-setting-name">Approve each step</span>
          <label className="workflow-check">
            <input type="checkbox" checked={workflow.settings.stepApproval === true} disabled={offline} onChange={(e) => saveNow({ stepApproval: e.target.checked })} />
            Pause before every step until someone approves it (a hand run can choose otherwise)
          </label>
        </div>
      )}
      {decideOn && (
        <div className="wf-setting">
          <span className="wf-setting-name">Default Decide provider</span>
          <div className="workflow-choices" role="radiogroup" aria-label="Default Decide provider">
            {DECIDE_PROVIDER_OPTIONS.map((o) => (
              <label key={o.value} className="workflow-choice">
                <input
                  type="radio"
                  name={`decide-provider-${id}`}
                  checked={(workflow.settings.decideProvider ?? 'auto') === o.value}
                  disabled={offline}
                  onChange={() => saveNow({ decideProvider: o.value })}
                />
                <span>
                  <strong>{o.label}</strong> <span className="muted">{o.line}</span>
                </span>
              </label>
            ))}
          </div>
          <span className="muted workflow-choices-hint">New Decide steps start with it; steps already added keep their own.</span>
        </div>
      )}
      {/* Run by hand's own setting: a schedule has its pin, a PR event and a task always have a worktree */}
      {(triggerOf(workflow)?.kind ?? 'trigger.manual') === 'trigger.manual' && (
        <div className="wf-setting">
          <span className="wf-setting-name">Worktree</span>
          <label className="workflow-check">
            <input type="checkbox" checked={allowsNoWorktree(workflow)} disabled={offline} onChange={(e) => saveNow({ allowNoWorktree: e.target.checked })} />
            Allow running without a worktree
          </label>
        </div>
      )}
      <div className="wf-setting">
        <span className="wf-setting-name">Inputs</span>
        <WorkflowInputsEditor workflow={workflow} offline={offline} onSaved={noticeAfter({})} />
      </div>
    </div>
  )
}
