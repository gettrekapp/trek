// A step's text field that reads properties: a template ({{ ticket.id }}), a command, or an If
// condition. Shows its type problems against the step's scope inline, with where they are.
import { useId, useMemo } from 'react'
import type { PropertyType } from '../../../shared/model/workflows'
import type { FieldKind } from '../workflowScope'
import { fieldProblems } from '../workflowScope'

export interface ExpressionFieldProps {
  label: string
  kind: FieldKind
  value: string
  scope: PropertyType
  disabled: boolean
  onChange(text: string): void
  multiline?: boolean
  placeholder?: string
  /** A line under the label */
  hint?: string
}

export function ExpressionField({ label, kind, value, scope, disabled, onChange, multiline, placeholder, hint }: ExpressionFieldProps): React.JSX.Element {
  const id = useId()
  const problems = useMemo(() => fieldProblems(kind, value, scope), [kind, value, scope])
  const common = {
    id,
    value,
    disabled,
    placeholder,
    spellCheck: false,
    'aria-invalid': problems.length > 0 ? true : undefined,
    'aria-describedby': problems.length > 0 ? `${id}-problems` : undefined,
    className: `wf-expr${kind === 'template' ? '' : ' mono'}`
  }
  return (
    <div className="wf-field">
      <label htmlFor={id} className="wf-field-label">
        {label}
      </label>
      {hint && <span className="wf-field-hint muted">{hint}</span>}
      {multiline ? (
        <textarea {...common} rows={kind === 'expr' ? 2 : 4} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input type="text" {...common} onChange={(e) => onChange(e.target.value)} />
      )}
      {problems.length > 0 && (
        <ul id={`${id}-problems`} className="wf-field-problems">
          {problems.map((p, i) => (
            <li key={i} className="error-text">
              {p.message}
              {p.near && (
                <>
                  {' '}
                  — near <code>{p.near}</code>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
