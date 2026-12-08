import type { WorkflowInput } from '../../../shared/model/workflows'
import type { RunForm } from '../workflows'

interface Props {
  inputs: readonly WorkflowInput[]
  form: RunForm
  /** By input key: runInputsFrom's words */
  errors: Record<string, string>
  onChange: (key: string, value: string | boolean) => void
}

/** A workflow's declared inputs as typed fields: the Run dialog's, and a workflow automation's in its editor */
export function WorkflowInputFields({ inputs, form, errors, onChange }: Props): React.JSX.Element {
  return (
    <>
      {inputs.map((d) => {
        const id = `workflow-input-${d.key}`
        const why = errors[d.key]
        const value = form[d.key]
        const described = why ? `${id}-error` : undefined
        return (
          <div key={d.key} className="workflow-run-field">
            <label htmlFor={id}>
              {d.label}
              {d.required && (
                <span className="workflow-required" aria-label="required">
                  {' '}
                  *
                </span>
              )}
            </label>
            {d.type === 'boolean' ? (
              <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(d.key, e.target.checked)} />
            ) : d.type === 'enum' ? (
              <select id={id} value={typeof value === 'string' ? value : ''} aria-invalid={why ? true : undefined} aria-describedby={described} onChange={(e) => onChange(d.key, e.target.value)}>
                <option value="">{d.required ? 'Choose…' : 'None'}</option>
                {(d.options ?? []).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              // A number as text: a number input hides what it can't parse (an empty value), so runInputsFrom could not say why
              <input
                id={id}
                type="text"
                inputMode={d.type === 'number' ? 'decimal' : undefined}
                value={typeof value === 'string' ? value : ''}
                aria-invalid={why ? true : undefined}
                aria-describedby={described}
                onChange={(e) => onChange(d.key, e.target.value)}
              />
            )}
            {why && (
              <span id={described} className="error-text">
                {why}
              </span>
            )}
          </div>
        )
      })}
    </>
  )
}
