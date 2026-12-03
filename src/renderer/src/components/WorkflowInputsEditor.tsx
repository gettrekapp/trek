// The inputs a workflow's Run dialog asks for, saved as they are edited (useDraftValue). In the
// Settings tab and in the Editor's inspector when no step is selected. Key it by workflow id.
import { useRef } from 'react'
import type { Workflow, WorkflowProblem } from '../../../shared/model/workflows'
import {
  INPUT_TYPES,
  canAddInput,
  checkInputRows,
  inputRowsFrom,
  inputsFormError,
  inputsFromRows,
  newInputRow,
  syncRowIds,
  withSettings,
  type InputRow
} from '../workflows'
import { useDraftValue } from './useDraftValue'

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
  /** After a save that went out (the Settings tab's notice) */
  onSaved?(result: { version: number; problems: WorkflowProblem[] }, from: Workflow): void
}

export function WorkflowInputsEditor({ workflow, offline, onSaved }: Props): React.JSX.Element {
  const inputs = useDraftValue(workflow.id, inputRowsFrom(workflow.inputs), (w, rows) => withSettings(w, { inputs: inputsFromRows(rows) }), {
    field: 'Inputs',
    same: sameRows,
    ready: rowsReady,
    onSaved
  })
  // Each row's React key, kept with the row while rows are added and removed (never saved)
  const nextRowId = useRef(0)
  const rowIds = useRef<string[]>([])
  rowIds.current = syncRowIds(rowIds.current, inputs.value.length, () => `input-row-${nextRowId.current++}`)
  const rowProblems = checkInputRows(inputs.value)
  const formProblem = inputsFormError(inputs.value)
  const setRow = (i: number, patch: Partial<InputRow>): void => inputs.change(inputs.value.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const setRowNow = (i: number, patch: Partial<InputRow>): void => {
    setRow(i, patch)
    inputs.commit()
  }

  return (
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
  )
}
