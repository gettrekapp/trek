import { useState } from 'react'
import type { Task } from '../../../shared/model/types'
import type { PrTriggerEvent, Workflow } from '../../../shared/model/workflows'
import { checkTestTrigger, sampleTrigger } from '../../../shared/workflows/validate'
import { mergedWorktrees, useAppStore } from '../store'
import { getBackend } from '../backend'
import { useFeatures } from '../useFeatures'
import {
  PR_EVENT_LABEL,
  SAMPLE_TASK_ID,
  initialRunForm,
  initialWorktree,
  pinnedWorktreePath,
  prEventsOf,
  runBlocked,
  runErrorText,
  runInputsFrom,
  runSubjectMode,
  runWorktreeChoices,
  testEventFrom,
  testFormFrom,
  testTaskPicked,
  triggerOf,
  withTestEvent,
  type RunForm,
  type TestEventForm
} from '../workflows'

interface Props {
  workflow: Workflow
  /** The worktree row to start on (from that worktree's "…" menu) */
  worktreePath?: string
  onClose: () => void
}

const NO_TASKS: Task[] = []

/**
 * Runs a workflow by hand: its worktree as its trigger allows (picked, a schedule's pinned one, or none) and its
 * declared inputs as typed fields. An event trigger (W3a) runs with a test event: its fields prefilled with sample
 * values, recorded on the run as a test. Once the run has started, the Workflows page shows it on the Runs tab.
 */
export function WorkflowRunDialog({ workflow, worktreePath, onClose }: Props): React.JSX.Element {
  const project = useAppStore((s) => s.project)
  const hostWorktrees = useAppStore((s) => s.hostWorktrees)
  const offline = useAppStore((s) => s.serverOffline)
  const features = useFeatures()
  const worktrees = project ? mergedWorktrees(project, hostWorktrees) : []
  const choices = project ? runWorktreeChoices(worktrees, project.repositories) : []
  const trigger = triggerOf(workflow)
  const mode = runSubjectMode(trigger)
  /** An event trigger: the run needs a test event */
  const eventTrigger = trigger && trigger.kind !== 'trigger.manual' ? trigger : undefined
  const [path, setPath] = useState(() => initialWorktree(choices, worktreePath, useAppStore.getState().selected?.path))
  const [form, setForm] = useState<RunForm>(() => initialRunForm(workflow.inputs))
  const [testForm, setTestForm] = useState<TestEventForm>(() => {
    const now = Date.now()
    return testFormFrom(eventTrigger ? sampleTrigger(eventTrigger, now, null) : {}, now)
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [testError, setTestError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const blocked = runBlocked(workflow)
  const pinnedPath = mode.kind === 'pinned' ? pinnedWorktreePath(worktrees, mode) : undefined
  const subjectPath = mode.kind === 'pick' ? path : (pinnedPath ?? '')
  const subjectBranch = worktrees.find((w) => w.path === subjectPath)?.branch ?? ''
  const noWorktree = mode.kind === 'pick' ? path === '' && !mode.allowNone : mode.kind === 'pinned' && pinnedPath === undefined
  // Such a server never has an event trigger; if one shows anyway, it can't take a test event
  const unsupported = eventTrigger !== undefined && !features.workflowTriggers
  const openTasks = (project?.tasks ?? NO_TASKS).filter((t) => t.completedAt === undefined && t.archivedAt === undefined)
  const set = (key: string, value: string | boolean): void => setForm((f) => ({ ...f, [key]: value }))
  const setTest = (patch: Partial<TestEventForm>): void => {
    setTestForm((f) => ({ ...f, ...patch }))
    setTestError(null)
  }

  const start = async (): Promise<void> => {
    if (busy || blocked || noWorktree || unsupported) return
    const { inputs, errors: found } = runInputsFrom(form, workflow.inputs)
    setErrors(found)
    setTestError(null)
    let testEvent: Record<string, unknown> | undefined
    if (eventTrigger) {
      const made = testEventFrom(eventTrigger.kind, testForm, subjectBranch)
      if ('error' in made) {
        setTestError(made.error)
        return
      }
      // The server's own check, before anything is sent
      const checked = checkTestTrigger(eventTrigger, made.fields)
      if (!checked.ok) {
        setTestError(checked.problem)
        return
      }
      testEvent = made.fields
    }
    if (Object.keys(found).length > 0) return
    setBusy(true)
    setError(null)
    const backend = getBackend()
    try {
      const { runId } = await backend.workflows.run(workflow.id, { worktreePath: subjectPath || null, inputs, ...(testEvent ? { trigger: testEvent } : {}) })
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
        {unsupported && <div className="error">This server can&apos;t run this trigger by hand.</div>}
        {mode.kind === 'pick' && (
          <label className="workflow-run-field">
            <span>Worktree</span>
            <select value={path} autoFocus onChange={(e) => setPath(e.target.value)}>
              {choices.map((c) => (
                <option key={c.path} value={c.path}>
                  {c.label}
                </option>
              ))}
              {mode.allowNone && <option value="">No worktree</option>}
            </select>
          </label>
        )}
        {mode.kind === 'pick' && choices.length === 0 && !mode.allowNone && <p className="error-text">No worktree has a branch checked out to run it on.</p>}
        {mode.kind === 'pinned' && (
          <div className="workflow-run-field">
            <span>Worktree</span>
            {pinnedPath ? (
              <span className="workflow-run-pinned">
                {mode.branch} <span className="muted">(its schedule&apos;s)</span>
              </span>
            ) : (
              <span className="error-text">Its schedule&apos;s worktree, {mode.branch || 'with no branch yet'}, isn&apos;t checked out here.</span>
            )}
          </div>
        )}
        {mode.kind === 'none' && (
          <div className="workflow-run-field">
            <span>Worktree</span>
            <span className="muted">None: its schedule runs without one</span>
          </div>
        )}
        {eventTrigger && (
          <fieldset className="workflow-test-event" disabled={unsupported}>
            <legend>Test event</legend>
            <span className="muted workflow-test-hint">It runs now as if this had happened. The run is marked as a test.</span>
            {eventTrigger.kind === 'trigger.schedule' && (
              <label className="workflow-run-field">
                <span>Slot</span>
                <input type="datetime-local" aria-label="Slot" value={testForm.slot} onChange={(e) => setTest({ slot: e.target.value })} />
              </label>
            )}
            {eventTrigger.kind === 'trigger.pr' && (
              <>
                <label className="workflow-run-field">
                  <span>Event</span>
                  <select
                    aria-label="Event"
                    value={testForm.event}
                    onChange={(e) => {
                      setTestForm((f) => withTestEvent(f, e.target.value as PrTriggerEvent))
                      setTestError(null)
                    }}
                  >
                    {prEventsOf(eventTrigger.config).map((ev) => (
                      <option key={ev} value={ev}>
                        {PR_EVENT_LABEL[ev]}
                      </option>
                    ))}
                  </select>
                </label>
                {testForm.event === 'checksFailed' && (
                  <label className="workflow-run-field">
                    <span>Failed checks</span>
                    <input type="text" aria-label="Failed checks" placeholder="build, lint" value={testForm.checks} onChange={(e) => setTest({ checks: e.target.value })} />
                  </label>
                )}
                {testForm.event === 'comments' && (
                  <label className="workflow-run-field">
                    <span>New comments</span>
                    <input type="text" inputMode="numeric" aria-label="New comments" value={testForm.comments} onChange={(e) => setTest({ comments: e.target.value })} />
                  </label>
                )}
              </>
            )}
            {eventTrigger.kind === 'trigger.task' && (
              <>
                <label className="workflow-run-field">
                  <span>Task</span>
                  <select
                    aria-label="Task"
                    value={testForm.taskId}
                    onChange={(e) => {
                      setTestForm((f) => testTaskPicked(f, openTasks.find((t) => t.id === e.target.value)))
                      setTestError(null)
                    }}
                  >
                    <option value={SAMPLE_TASK_ID}>A sample task</option>
                    {openTasks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="workflow-run-field">
                  <span>Title</span>
                  <input type="text" aria-label="Task title" value={testForm.title} onChange={(e) => setTest({ title: e.target.value })} />
                </label>
                <label className="workflow-run-field">
                  <span>Description</span>
                  <textarea aria-label="Task description" rows={3} value={testForm.description} onChange={(e) => setTest({ description: e.target.value })} />
                </label>
                <span className="muted workflow-test-hint">Its branch is the run&apos;s worktree&apos;s{subjectBranch ? `: ${subjectBranch}` : ''}.</span>
              </>
            )}
            {testError && (
              <span className="error-text" role="alert">
                {testError}
              </span>
            )}
          </fieldset>
        )}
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
          <button type="submit" className="primary" disabled={busy || offline || blocked !== null || noWorktree || unsupported}>
            {busy ? 'Starting…' : eventTrigger ? 'Run test' : 'Run'}
          </button>
        </div>
      </form>
    </div>
  )
}
