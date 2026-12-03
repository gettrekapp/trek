import { useState } from 'react'
import type { Workflow } from '../../../shared/model/workflows'
import { mergedWorktrees, useAppStore } from '../store'
import { getBackend } from '../backend'
import { allowsNoWorktree, initialRunForm, initialWorktree, runBlocked, runErrorText, runInputsFrom, runWorktreeChoices, type RunForm } from '../workflows'

interface Props {
  workflow: Workflow
  /** The worktree row to start on (from that worktree's "…" menu) */
  worktreePath?: string
  onClose: () => void
}

/**
 * Runs a workflow by hand: its worktree (or none, where the trigger allows it) and its declared
 * inputs as typed fields. Once the run has started, the Workflows page shows it on the Runs tab.
 */
export function WorkflowRunDialog({ workflow, worktreePath, onClose }: Props): React.JSX.Element {
  const project = useAppStore((s) => s.project)
  const hostWorktrees = useAppStore((s) => s.hostWorktrees)
  const offline = useAppStore((s) => s.serverOffline)
  const choices = project ? runWorktreeChoices(mergedWorktrees(project, hostWorktrees), project.repositories) : []
  const allowNone = allowsNoWorktree(workflow)
  const [path, setPath] = useState(() => initialWorktree(choices, worktreePath, useAppStore.getState().selected?.path))
  const [form, setForm] = useState<RunForm>(() => initialRunForm(workflow.inputs))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const blocked = runBlocked(workflow)
  const noWorktree = path === '' && !allowNone
  const set = (key: string, value: string | boolean): void => setForm((f) => ({ ...f, [key]: value }))

  const start = async (): Promise<void> => {
    if (busy || blocked || noWorktree) return
    const { inputs, errors: found } = runInputsFrom(form, workflow.inputs)
    setErrors(found)
    if (Object.keys(found).length > 0) return
    setBusy(true)
    setError(null)
    const backend = getBackend()
    try {
      const { runId } = await backend.workflows.run(workflow.id, { worktreePath: path || null, inputs })
      useAppStore.getState().showWorkflow(workflow.id, runId)
      onClose()
    } catch (err) {
      setError(runErrorText(err) ?? backend.errors.inline(err))
      setBusy(false)
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={onClose}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
      }}
    >
      <form
        className="modal workflow-run-dialog"
        aria-label={`Run ${workflow.name}`}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          void start()
        }}
      >
        <h2>Run {workflow.name}</h2>
        {blocked && <div className="error">{blocked}</div>}
        <label className="workflow-run-field">
          <span>Worktree</span>
          <select value={path} autoFocus onChange={(e) => setPath(e.target.value)}>
            {choices.map((c) => (
              <option key={c.path} value={c.path}>
                {c.label}
              </option>
            ))}
            {allowNone && <option value="">No worktree</option>}
          </select>
        </label>
        {choices.length === 0 && !allowNone && <p className="error-text">No worktree has a branch checked out to run it on.</p>}
        {workflow.inputs.map((d) => {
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
                <input id={id} type="checkbox" checked={value === true} onChange={(e) => set(d.key, e.target.checked)} />
              ) : d.type === 'enum' ? (
                <select id={id} value={typeof value === 'string' ? value : ''} aria-invalid={why ? true : undefined} aria-describedby={described} onChange={(e) => set(d.key, e.target.value)}>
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
                  onChange={(e) => set(d.key, e.target.value)}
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
        {error && <div className="error">{error}</div>}
        <div className="modal-footer workflow-run-footer">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || offline || blocked !== null || noWorktree}>
            {busy ? 'Starting…' : 'Run'}
          </button>
        </div>
      </form>
    </div>
  )
}
