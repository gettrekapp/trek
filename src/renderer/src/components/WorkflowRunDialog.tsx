import { useEffect, useRef, useState } from 'react'
import type { Task } from '../../../shared/model/types'
import type { PrTriggerEvent, Workflow } from '../../../shared/model/workflows'
import { checkTestTrigger, sampleTrigger } from '../../../shared/workflows/validate'
import { ticketScopeOf, ticketSearchFilter } from '../../../shared/workflows/registry'
import { mergedWorktrees, useAppStore } from '../store'
import { getBackend } from '../backend'
import { useFeatures } from '../useFeatures'
import { localTimeZone } from '../workflowGraph'
import { useTicketStatuses } from './useTicketStatuses'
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
  scheduleTimeZone,
  testEventFrom,
  testFormFrom,
  testTaskPicked,
  ticketAnyTestChoices,
  ticketTestChoices,
  ticketTriggerNames,
  triggerOf,
  withTestEvent,
  type RunForm,
  type TestEventForm
} from '../workflows'

interface Props {
  workflow: Workflow
  /** The worktree row to start on (from that worktree's "…" menu) */
  worktreePath?: string
  /** A start from a worktree's menu that failed: shown until the next try */
  initialError?: string
  onClose: () => void
}

const NO_TASKS: Task[] = []

/** The Test event field a refusal is about (testEventFrom's or checkTestTrigger's words), for its aria-invalid */
type TestField = 'slot' | 'event' | 'checks' | 'comments' | 'title' | 'description' | 'from' | 'to' | 'ticketId' | 'ticketStatus' | 'ticketTitle' | 'ticketUrl'

function testErrorField(text: string | null): TestField | null {
  if (!text) return null
  const t = text.toLowerCase()
  // W7c, an any-ticket trigger's: testEventFrom's words or the shared check's ("ticket.id must be …", "ticket.status must be …")
  if (t.startsWith('give the ticket an id') || t.startsWith('ticket.id') || t.startsWith('ticket must be')) return 'ticketId'
  if (t.startsWith('pick the status it entered') || t.startsWith('ticket.status')) return 'ticketStatus'
  if (t.startsWith('ticket.title')) return 'ticketTitle'
  if (t.startsWith('ticket.url')) return 'ticketUrl'
  // A ticket trigger's: testEventFrom's words, or the shared check's ("to must be …", "from must be …", "this trigger has no statuses …")
  if (t.startsWith('pick the status it changed to') || /^to\b/.test(t) || t.startsWith('this trigger has no statuses')) return 'to'
  if (t.startsWith('pick the status it changed from') || /^from\b/.test(t)) return 'from'
  if (t.startsWith('task.title') || t.startsWith('the task needs a title')) return 'title'
  if (t.startsWith('task.description')) return 'description'
  if (t.includes('slot')) return 'slot'
  if (t.startsWith('event') || t.startsWith('this trigger has no events')) return 'event'
  if (t.startsWith('checks') || t.startsWith('a check name')) return 'checks'
  if (t.includes('comments')) return 'comments'
  return null
}

/**
 * Runs a workflow by hand: its worktree as its trigger allows (picked, a schedule's pinned one, or none) and its
 * declared inputs as typed fields. An event trigger (W3a) runs with a test event: its fields prefilled with sample
 * values, recorded on the run as a test. Once the run has started, the Workflows page shows it in Runs mode.
 */
export function WorkflowRunDialog({ workflow, worktreePath, initialError, onClose }: Props): React.JSX.Element {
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
  const [error, setError] = useState<string | null>(initialError ?? null)
  const [busy, setBusy] = useState(false)
  const [stepApproval, setStepApproval] = useState(workflow.settings.stepApproval === true)
  const blocked = runBlocked(workflow)
  const pinnedPath = mode.kind === 'pinned' ? pinnedWorktreePath(worktrees, mode) : undefined
  const subjectPath = mode.kind === 'pick' ? path : (pinnedPath ?? '')
  const subjectBranch = worktrees.find((w) => w.path === subjectPath)?.branch ?? ''
  const noWorktree = mode.kind === 'pick' ? path === '' && !mode.allowNone : mode.kind === 'pinned' && pinnedPath === undefined
  // Such a server never has an event trigger (or a ticket one, without workflowTicketTrigger, or W7c an any-ticket one,
  // without workflowExtras); if one shows anyway, it can't take a test event
  const unsupported =
    eventTrigger !== undefined &&
    (!features.workflowTriggers ||
      (eventTrigger.kind === 'trigger.ticket' && (!features.workflowTicketTrigger || (ticketScopeOf(eventTrigger.config) === 'any' && !features.workflowExtras))))
  const openTasks = (project?.tasks ?? NO_TASKS).filter((t) => t.completedAt === undefined && t.archivedAt === undefined)
  const prEvents = eventTrigger?.kind === 'trigger.pr' ? prEventsOf(eventTrigger.config) : []
  const ticketTo = eventTrigger?.kind === 'trigger.ticket' ? ticketTriggerNames(eventTrigger.config, 'to') : []
  const ticketFrom = eventTrigger?.kind === 'trigger.ticket' ? ticketTriggerNames(eventTrigger.config, 'from') : []
  // W7c: an any-ticket trigger's test event is a ticket in one of its statuses
  const ticketAny = eventTrigger?.kind === 'trigger.ticket' && ticketScopeOf(eventTrigger.config) === 'any'
  const ticketStatuses = ticketAny && eventTrigger ? ticketSearchFilter(eventTrigger.config).statuses : []
  // What the test event's choices hang on: a PR trigger's events, a ticket trigger's scope and its To and From names or
  // statuses (which may hold commas)
  const eventsKey = eventTrigger?.kind === 'trigger.ticket' ? JSON.stringify([ticketAny, ticketTo, ticketFrom, ticketStatuses]) : prEvents.join(',')
  const taskIdsKey = openTasks.map((t) => t.id).join('\n')
  // The form follows the trigger: a new kind, a PR event no longer listened for, a ticket status no longer in To (or
  // From, when it has names), or (W7c) a ticket trigger's scope switched or the picked status gone from an any-ticket
  // trigger's statuses, starts again from the sample
  const seededKind = useRef(eventTrigger?.kind)
  useEffect(() => {
    const now = Date.now()
    const reseed = (): TestEventForm => testFormFrom(eventTrigger ? sampleTrigger(eventTrigger, now, null) : {}, now)
    if (seededKind.current !== eventTrigger?.kind) {
      seededKind.current = eventTrigger?.kind
      setTestForm(reseed())
      setTestError(null)
      return
    }
    if (eventTrigger?.kind === 'trigger.pr' && !eventsKey.split(',').includes(testForm.event)) {
      setTestForm(reseed())
      setTestError(null)
    }
    const ticketGone = ticketAny
      ? !testForm.ticket || !ticketStatuses.includes(testForm.ticket.status)
      : testForm.ticket !== undefined || !ticketTo.includes(testForm.to) || (ticketFrom.length > 0 && !ticketFrom.includes(testForm.from))
    if (eventTrigger?.kind === 'trigger.ticket' && ticketGone) {
      setTestForm(reseed())
      setTestError(null)
    }
    // eventTrigger is read through its kind and events or statuses (eventsKey); testForm only when they change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventTrigger?.kind, eventsKey])
  // A picked task that is done, archived or deleted: back to the sample's id, the typed fields kept
  useEffect(() => {
    setTestForm((f) => (f.taskId === SAMPLE_TASK_ID || taskIdsKey.split('\n').includes(f.taskId) ? f : { ...f, taskId: SAMPLE_TASK_ID }))
  }, [taskIdsKey])
  const slotHint = eventTrigger?.kind === 'trigger.schedule' && scheduleTimeZone(workflow) !== localTimeZone()
  const badField = testErrorField(testError)
  const invalid = (field: TestField): true | undefined => (badField === field ? true : undefined)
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
      const made = testEventFrom(eventTrigger, testForm, subjectBranch)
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
      const { runId } = await backend.workflows.run(workflow.id, {
        worktreePath: subjectPath || null,
        inputs,
        ...(testEvent ? { trigger: testEvent } : {}),
        ...(features.workflowStepApproval ? { stepApproval } : {})
      })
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
          <fieldset className="workflow-test-event" disabled={unsupported || blocked !== null}>
            <legend>Test event</legend>
            <span className="muted workflow-test-hint">It runs now as if this had happened. The run is marked as a test.</span>
            {eventTrigger.kind === 'trigger.schedule' && (
              <label className="workflow-run-field">
                <span>Slot{slotHint && <span className="muted"> (this computer&apos;s time)</span>}</span>
                <input type="datetime-local" aria-label="Slot" aria-invalid={invalid('slot')} value={testForm.slot} onChange={(e) => setTest({ slot: e.target.value })} />
              </label>
            )}
            {eventTrigger.kind === 'trigger.pr' && (
              <>
                <label className="workflow-run-field">
                  <span>Event</span>
                  <select
                    aria-label="Event"
                    aria-invalid={invalid('event')}
                    value={testForm.event}
                    onChange={(e) => {
                      setTestForm((f) => withTestEvent(f, e.target.value as PrTriggerEvent))
                      setTestError(null)
                    }}
                  >
                    {prEvents.map((ev) => (
                      <option key={ev} value={ev}>
                        {PR_EVENT_LABEL[ev]}
                      </option>
                    ))}
                  </select>
                </label>
                {testForm.event === 'checksFailed' && (
                  <label className="workflow-run-field">
                    <span>Failed checks</span>
                    <input type="text" aria-label="Failed checks" aria-invalid={invalid('checks')} placeholder="build, lint" value={testForm.checks} onChange={(e) => setTest({ checks: e.target.value })} />
                  </label>
                )}
                {testForm.event === 'comments' && (
                  <label className="workflow-run-field">
                    <span>New comments</span>
                    <input type="text" inputMode="numeric" aria-label="New comments" aria-invalid={invalid('comments')} value={testForm.comments} onChange={(e) => setTest({ comments: e.target.value })} />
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
                  <input type="text" aria-label="Task title" aria-invalid={invalid('title')} value={testForm.title} onChange={(e) => setTest({ title: e.target.value })} />
                </label>
                <label className="workflow-run-field">
                  <span>Description</span>
                  <textarea aria-label="Task description" aria-invalid={invalid('description')} rows={3} value={testForm.description} onChange={(e) => setTest({ description: e.target.value })} />
                </label>
                <span className="muted workflow-test-hint">Its branch is the run&apos;s worktree&apos;s{subjectBranch ? `: ${subjectBranch}` : ''}.</span>
              </>
            )}
            {eventTrigger.kind === 'trigger.ticket' &&
              (ticketAny ? (
                <TicketAnyTestFields config={eventTrigger.config} form={testForm} invalid={invalid} onPick={setTest} />
              ) : (
                <TicketTestFields config={eventTrigger.config} form={testForm} invalid={invalid} onPick={setTest} />
              ))}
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
        {features.workflowStepApproval && (
          <label className="workflow-check">
            <input type="checkbox" checked={stepApproval} onChange={(e) => setStepApproval(e.target.checked)} />
            Approve each step
          </label>
        )}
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

/**
 * A ticket trigger's test event: the statuses it changed from and to (To from the trigger's own, From from its own or,
 * with any status, the provider's list), and whether a workflow's step made the change. Asks for the status list only
 * here, so other triggers' dialogs send nothing.
 */
function TicketTestFields({
  config,
  form,
  invalid,
  onPick
}: {
  config: Record<string, unknown>
  form: TestEventForm
  invalid(field: TestField): true | undefined
  onPick(patch: Partial<TestEventForm>): void
}): React.JSX.Element {
  const view = useTicketStatuses()
  const choices = ticketTestChoices(config, view, form)
  return (
    <>
      <label className="workflow-run-field">
        <span>Changed from</span>
        <select aria-label="Changed from" aria-invalid={invalid('from')} value={form.from} onChange={(e) => onPick({ from: e.target.value })}>
          {form.from === '' && <option value="">Choose a status</option>}
          {choices.from.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="workflow-run-field">
        <span>Changed to</span>
        <select aria-label="Changed to" aria-invalid={invalid('to')} value={form.to} onChange={(e) => onPick({ to: e.target.value })}>
          {form.to === '' && <option value="">Choose a status</option>}
          {choices.to.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="wf-check">
        <input type="checkbox" aria-label="Changed by a workflow" checked={form.byWorkflow} onChange={(e) => onPick({ byWorkflow: e.target.checked })} />
        Changed by a workflow&apos;s Set ticket status step
      </label>
      <span className="muted workflow-test-hint">Its ticket is the run&apos;s worktree&apos;s linked one.</span>
    </>
  )
}

/**
 * W7c: an any-ticket trigger's test event: the ticket (its id, the status it entered, from the trigger's statuses, and
 * an optional title and link). The run has no worktree unless one is picked; no status list is asked for.
 */
function TicketAnyTestFields({
  config,
  form,
  invalid,
  onPick
}: {
  config: Record<string, unknown>
  form: TestEventForm
  invalid(field: TestField): true | undefined
  onPick(patch: Partial<TestEventForm>): void
}): React.JSX.Element {
  const ticket = form.ticket ?? { id: '', status: '', title: '', url: '' }
  const statuses = ticketAnyTestChoices(config, form)
  const pick = (patch: Partial<typeof ticket>): void => onPick({ ticket: { ...ticket, ...patch } })
  return (
    <>
      <label className="workflow-run-field">
        <span>Ticket</span>
        <input type="text" aria-label="Ticket" aria-invalid={invalid('ticketId')} placeholder="ENG-123" value={ticket.id} onChange={(e) => pick({ id: e.target.value })} />
      </label>
      <label className="workflow-run-field">
        <span>Status</span>
        <select aria-label="Status" aria-invalid={invalid('ticketStatus')} value={ticket.status} onChange={(e) => pick({ status: e.target.value })}>
          {ticket.status === '' && <option value="">Choose a status</option>}
          {statuses.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="workflow-run-field">
        <span>Title</span>
        <input type="text" aria-label="Ticket title" aria-invalid={invalid('ticketTitle')} value={ticket.title} onChange={(e) => pick({ title: e.target.value })} />
      </label>
      <label className="workflow-run-field">
        <span>Link</span>
        <input type="text" aria-label="Ticket link" aria-invalid={invalid('ticketUrl')} placeholder="https://" value={ticket.url} onChange={(e) => pick({ url: e.target.value })} />
      </label>
      <span className="muted workflow-test-hint">The ticket that entered the status. The run has no worktree unless you pick one.</span>
    </>
  )
}
