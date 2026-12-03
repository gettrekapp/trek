// An If step's condition: rows (property ▾ test ▾ value) joined by all or any, or the condition as
// text. Both edit the same text (conditionBuilder.ts); a condition rows can't hold opens as text,
// with the builder off and a line saying why.
import { useEffect, useMemo, useState } from 'react'
import type { PropertyType } from '../../../shared/model/workflows'
import type { BuiltCondition, ConditionRow, RowOp } from '../conditionBuilder'
import { OP_LABELS, conditionText, operatorsFor, parseCondition, pathType, valueKind } from '../conditionBuilder'
import type { ScopePath } from '../workflowScope'
import { fieldProblems, scopePaths } from '../workflowScope'
import { ExpressionField } from './ExpressionField'

const TOO_COMPLEX = 'The builder shows conditions joined all by && or all by ||, each a property tested against a value of its type. Edit this one as text.'

interface Props {
  value: string
  scope: PropertyType
  disabled: boolean
  onChange(text: string): void
}

export function ConditionField({ value, scope, disabled, onChange }: Props): React.JSX.Element {
  const parsed = useMemo(() => parseCondition(value, scope), [value, scope])
  const [mode, setMode] = useState<'builder' | 'text'>(parsed ? 'builder' : 'text')
  const [built, setBuilt] = useState<BuiltCondition>(parsed ?? { join: 'all', rows: [] })
  const inScope = useMemo(() => scopePaths(scope), [scope])
  const paths = useMemo(() => inScope.filter((p) => operatorsFor(p.type).length > 0), [inScope])
  const problems = useMemo(() => fieldProblems('expr', value, scope), [value, scope])

  // The text changed elsewhere (undo, the text mode, another window): the rows follow it, unless they
  // already say it (a row just added, with no property yet, says nothing).
  // `built` is read, not followed: only a new text resets the rows
  useEffect(() => {
    if (conditionText(built, scope) === value) return
    if (parsed) setBuilt(parsed)
    else setMode('text')
  }, [value, parsed, scope])

  const update = (next: BuiltCondition): void => {
    setBuilt(next)
    onChange(conditionText(next, scope))
  }
  const setRow = (i: number, patch: Partial<ConditionRow>): void => update({ ...built, rows: built.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) })
  const choosePath = (i: number, path: string): void => {
    const t = pathType(scope, path)
    const op = operatorsFor(t)[0] ?? '=='
    const vk = valueKind(t, op)
    // A value of the property's type from the start: the condition is valid as soon as it is picked
    setRow(i, { path, op, value: vk.kind === 'enum' ? (vk.values[0] ?? '') : vk.kind === 'boolean' ? 'true' : vk.kind === 'number' ? '0' : '' })
  }
  const chooseOp = (i: number, op: RowOp): void => {
    const r = built.rows[i]
    const vk = valueKind(pathType(scope, r.path), op)
    // Into or out of "is one of": a list and one value don't carry over
    const listChange = (r.op === 'in') !== (op === 'in')
    const v = vk.kind === 'none' || (listChange && (vk.kind === 'text' || vk.kind === 'number')) ? '' : vk.kind === 'enum' && !vk.values.includes(r.value) ? (vk.values[0] ?? '') : vk.kind === 'boolean' && r.value !== 'false' ? 'true' : r.value
    setRow(i, { op, value: v })
  }

  return (
    <div className="wf-field wf-condition">
      <div className="wf-condition-head">
        <span className="wf-field-label">Condition</span>
        <div className="wf-mode" role="group" aria-label="Edit the condition as">
          <button
            type="button"
            aria-pressed={mode === 'builder'}
            disabled={!parsed}
            title={parsed ? undefined : TOO_COMPLEX}
            onClick={() => {
              if (!parsed) return
              setBuilt(parsed)
              setMode('builder')
            }}
          >
            Builder
          </button>
          <button type="button" aria-pressed={mode === 'text'} onClick={() => setMode('text')}>
            Text
          </button>
        </div>
      </div>
      {mode === 'text' ? (
        <>
          {!parsed && <p className="muted wf-field-hint">{TOO_COMPLEX}</p>}
          <ExpressionField label="Condition as text" kind="expr" multiline value={value} scope={scope} disabled={disabled} onChange={onChange} placeholder="steps.shell1.exitCode == 0" />
        </>
      ) : (
        <>
          {built.rows.length > 1 && (
            <label className="wf-check">
              True when
              <select aria-label="Join" value={built.join} disabled={disabled} onChange={(e) => update({ ...built, join: e.target.value === 'any' ? 'any' : 'all' })}>
                <option value="all">all of these hold</option>
                <option value="any">any of these holds</option>
              </select>
            </label>
          )}
          {built.rows.map((r, i) => (
            <RowEditor
              key={i}
              row={r}
              index={i}
              paths={paths}
              inScope={inScope}
              scope={scope}
              disabled={disabled}
              onPath={(path) => choosePath(i, path)}
              onOp={(op) => chooseOp(i, op)}
              onValue={(v) => setRow(i, { value: v })}
              onRemove={() => update({ ...built, rows: built.rows.filter((_, j) => j !== i) })}
            />
          ))}
          <button type="button" className="link-button wf-condition-add" disabled={disabled} onClick={() => update({ ...built, rows: [...built.rows, { path: '', op: '==', value: '' }] })}>
            + Add condition
          </button>
          {problems.length > 0 && (
            <ul className="wf-field-problems">
              {problems.map((p, i) => (
                <li key={i} className="error-text">
                  {p.message}
                </li>
              ))}
            </ul>
          )}
          {value !== '' && (
            <p className="muted wf-condition-text">
              <code>{value}</code>
            </p>
          )}
        </>
      )}
    </div>
  )
}

interface RowProps {
  row: ConditionRow
  index: number
  /** The properties the row can test */
  paths: readonly ScopePath[]
  /** Every property in scope (some can't be tested against a value) */
  inScope: readonly ScopePath[]
  scope: PropertyType
  disabled: boolean
  onPath(path: string): void
  onOp(op: RowOp): void
  onValue(value: string): void
  onRemove(): void
}

function RowEditor({ row, index, paths, inScope, scope, disabled, onPath, onOp, onValue, onRemove }: RowProps): React.JSX.Element {
  const n = index + 1
  const t = pathType(scope, row.path)
  const ops = operatorsFor(t)
  const vk = valueKind(t, row.op)
  return (
    <div className="wf-condition-row">
      <select aria-label={`Condition ${n} property`} value={row.path} disabled={disabled} onChange={(e) => onPath(e.target.value)}>
        <option value="">Choose a property</option>
        {row.path !== '' && !paths.some((p) => p.path === row.path) && (
          <option value={row.path}>{inScope.some((p) => p.path === row.path) ? row.path : `${row.path} (not in scope here)`}</option>
        )}
        {paths.map((p) => (
          <option key={p.path} value={p.path}>
            {p.path}
          </option>
        ))}
      </select>
      <select aria-label={`Condition ${n} test`} value={row.op} disabled={disabled || row.path === ''} onChange={(e) => onOp(e.target.value as RowOp)}>
        {(ops.includes(row.op) ? ops : [row.op, ...ops]).map((op) => (
          <option key={op} value={op}>
            {OP_LABELS[op]}
          </option>
        ))}
      </select>
      {vk.kind === 'enum' ? (
        <select aria-label={`Condition ${n} value`} value={row.value} disabled={disabled} onChange={(e) => onValue(e.target.value)}>
          {(vk.values.includes(row.value) ? vk.values : [row.value, ...vk.values]).map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
      ) : vk.kind === 'boolean' ? (
        <select aria-label={`Condition ${n} value`} value={row.value === 'false' ? 'false' : 'true'} disabled={disabled} onChange={(e) => onValue(e.target.value)}>
          <option value="true">yes</option>
          <option value="false">no</option>
        </select>
      ) : vk.kind === 'none' ? (
        // Keeps the remove button in its column
        <span aria-hidden="true" />
      ) : (
        <input
          type="text"
          aria-label={`Condition ${n} value`}
          inputMode={vk.kind === 'number' ? 'decimal' : undefined}
          placeholder={row.op === 'in' ? 'a, b, c' : ''}
          value={row.value}
          disabled={disabled || row.path === ''}
          onChange={(e) => onValue(e.target.value)}
        />
      )}
      <button type="button" className="wf-condition-remove" aria-label={`Remove condition ${n}`} disabled={disabled} onClick={onRemove}>
        ✕
      </button>
    </div>
  )
}
