import { useRef, useState } from 'react'
import type { Workflow, WorkflowProblem } from '../../../shared/model/workflows'
import { MAX_WORKFLOW_DESCRIPTION, MAX_WORKFLOW_NAME } from '../../../shared/model/workflows.ts'
import { getBackend } from '../backend'
import { workflowSaves } from '../workflowSaves'
import {
  CONCURRENCY_OPTIONS,
  ENABLE_BLOCKED,
  INPUT_TYPES,
  allowsNoWorktree,
  canAddInput,
  checkInputRows,
  inputRowsFrom,
  inputsFormError,
  inputsFromRows,
  isInvalid,
  nameError,
  newInputRow,
  saveErrorText,
  saveNotice,
  syncRowIds,
  withSettings,
  type InputRow,
  type SettingsPatch
} from '../workflows'
import { useDraftValue } from './useDraftValue'

const sameTrimmed = (edit: string, stored: string): boolean => edit.trim() === stored
const sameRows = (edit: InputRow[], stored: InputRow[]): boolean => JSON.stringify(inputsFromRows(edit)) === JSON.stringify(inputsFromRows(stored))
const rowsReady = (rows: InputRow[]): boolean => inputsFormError(rows) === null && checkInputRows(rows).every((p) => p === null)

/** A row with its choices retyped: a stored comma in an option no longer stands in the way */
function withChoices(row: InputRow, optionsText: string): InputRow {
  const { commaOption: _comma, ...rest } = row
  void _comma
  return { ...rest, optionsText }
}

interface Props {
  workflow: Workflow
  offline: boolean
}

/**
 * A workflow's settings, saved as they change: name, description, on/off, concurrency, runs without
 * a worktree, and the inputs the Run dialog asks for. Every save goes through the window's save
 * queue, built from the newest stored workflow. The page mounts it with `key={workflow.id}`.
 */
export function WorkflowSettingsTab({ workflow, offline }: Props): React.JSX.Element {
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const id = workflow.id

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
  const inputs = useDraftValue(id, inputRowsFrom(workflow.inputs), (w, rows) => withSettings(w, { inputs: inputsFromRows(rows) }), {
    field: 'Inputs',
    same: sameRows,
    ready: rowsReady,
    onSaved: noticeAfter({})
  })
  // Each row's React key, kept with the row while rows are added and removed (never saved)
  const nextRowId = useRef(0)
  const rowIds = useRef<string[]>([])
  rowIds.current = syncRowIds(rowIds.current, inputs.value.length, () => `input-row-${nextRowId.current++}`)
  const rowProblems = checkInputRows(inputs.value)
  const formProblem = inputsFormError(inputs.value)
  const invalid = isInvalid(workflow)
  const nameWhy = nameError(name.value) ?? name.error
  const setRow = (i: number, patch: Partial<InputRow>): void => inputs.change(inputs.value.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const setRowNow = (i: number, patch: Partial<InputRow>): void => {
    setRow(i, patch)
    inputs.commit()
  }

  return (
    <div className="workflow-settings">
      {notice && (
        <div className="workflow-notice" role="status">
          {notice}
        </div>
      )}
      {error && <div className="error">{error}</div>}
      <label className="settings-row">
        <span className="settings-name">Name</span>
        <input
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
      <label className="settings-row">
        <span className="settings-name">Description</span>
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
      <div className="settings-row">
        <span className="settings-name">Enabled</span>
        <label className="workflow-check" title={invalid && !workflow.enabled ? ENABLE_BLOCKED : undefined}>
          <input
            type="checkbox"
            role="switch"
            className="plugin-switch"
            checked={workflow.enabled}
            disabled={offline || (invalid && !workflow.enabled)}
            onChange={(e) => saveNow({ enabled: e.target.checked })}
          />
          {workflow.enabled ? 'On: it can be run' : invalid ? ENABLE_BLOCKED : 'Off: it cannot be run'}
        </label>
      </div>
      <div className="settings-row">
        <span className="settings-name">When a run is going</span>
        <div className="workflow-choices" role="radiogroup" aria-label="When a run is going">
          {CONCURRENCY_OPTIONS.map((o) => (
            <label key={o.value} className="workflow-choice">
              <input
                type="radio"
                name={`concurrency-${id}`}
                checked={workflow.settings.concurrency === o.value}
                disabled={offline}
                onChange={() => saveNow({ concurrency: o.value })}
              />
              <span>
                <strong>{o.label}</strong> <span className="muted">{o.line}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
      <div className="settings-row">
        <span className="settings-name">Worktree</span>
        <label className="workflow-check">
          <input type="checkbox" checked={allowsNoWorktree(workflow)} disabled={offline} onChange={(e) => saveNow({ allowNoWorktree: e.target.checked })} />
          Allow running without a worktree
        </label>
      </div>
      <div className="settings-row">
        <span className="settings-name">Inputs</span>
        <div className="workflow-inputs">
          <span className="muted">
            What the Run dialog asks for. A step reads one as <code>{'{{ inputs.<key> }}'}</code>.
          </span>
          {inputs.value.map((r, i) => (
            <div key={rowIds.current[i]} className="workflow-input-row">
              <input type="text" aria-label={`Input ${i + 1} key`} placeholder="key" value={r.key} disabled={offline} onChange={(e) => setRow(i, { key: e.target.value })} onBlur={inputs.commit} />
              <input type="text" aria-label={`Input ${i + 1} label`} placeholder="Label" value={r.label} disabled={offline} onChange={(e) => setRow(i, { label: e.target.value })} onBlur={inputs.commit} />
              <select aria-label={`Input ${i + 1} type`} value={r.type} disabled={offline} onChange={(e) => setRowNow(i, { type: e.target.value as InputRow['type'] })}>
                {INPUT_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
              {r.type === 'enum' && (
                <input
                  type="text"
                  aria-label={`Input ${i + 1} choices`}
                  placeholder="Choices, separated by commas"
                  value={r.optionsText}
                  disabled={offline}
                  onChange={(e) => inputs.change(inputs.value.map((row, j) => (j === i ? withChoices(row, e.target.value) : row)))}
                  onBlur={inputs.commit}
                />
              )}
              <label className="workflow-check">
                <input type="checkbox" aria-label={`Input ${i + 1} required`} checked={r.required} disabled={offline} onChange={(e) => setRowNow(i, { required: e.target.checked })} />
                Required
              </label>
              <button
                type="button"
                className="workflow-input-remove"
                aria-label={`Remove ${r.label.trim() || r.key.trim() || `input ${i + 1}`}`}
                disabled={offline}
                onClick={() => {
                  // The rows after it keep their keys
                  rowIds.current = rowIds.current.filter((_, j) => j !== i)
                  inputs.change(inputs.value.filter((_, j) => j !== i))
                  inputs.commit()
                }}
              >
                ✕
              </button>
              {rowProblems[i] && <span className="workflow-input-problem error-text">{rowProblems[i]}</span>}
            </div>
          ))}
          <button type="button" className="workflow-add-input" disabled={offline || !canAddInput(inputs.value)} onClick={() => inputs.change([...inputs.value, newInputRow(inputs.value)])}>
            + Add input
          </button>
          {formProblem && <span className="error-text">{formProblem}</span>}
          {inputs.error && <span className="error-text">{inputs.error}</span>}
        </div>
      </div>
    </div>
  )
}
