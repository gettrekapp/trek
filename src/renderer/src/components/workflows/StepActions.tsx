// src/renderer/src/components/workflows/StepActions.tsx
// Run handling on one step's record (feature workflowRunHandling). Its ⋯ menu offers, on the step an active run is on,
// Mark complete…, Retry step… and Fail step…, and on a record of a failed or cancelled run, Run from here…. A chosen
// action asks first, in a line under the record's head: which way out (Mark complete with more than one), or are you
// sure. This is the page's own inline question (as the toolbar's Delete… asks), so it works the same on the web client.
// Mark complete with one way out is sent at once. A refusal shows under the record until dismissed (or the record's actions
// change). A question goes once the run moves on and no longer offers its action. After a send, the menu stays disabled
// until the window's copy of the run catches up with the one the server returned, so the old menu is never live
// (at most 10 s from the server's answer). The focus then goes back to the ⋯, or, once the record offers nothing, to the run's
// Pause button or the run view, unless it was moved elsewhere meanwhile. A refusal leaves the question open, so the focus
// stays in it (on its Back), with its error, its buttons and Escape as Back.
import { useEffect, useRef, useState } from 'react'
import type { WorkflowRun } from '../../../../shared/model/workflows'
import { getBackend } from '../../backend'
import { STEP_ASK_WORDS, completePorts, holdLeft, sendHold, stepActions, stepAskOffered, stepAskText, type SendHold, type StepActions, type StepAsk } from '../../workflowRuns'
import { refocusTarget } from '../../stepFocus'
import { useDismiss } from './useDismiss'

export interface StepHandling {
  /** What the record offers now */
  actions: StepActions
  /** The question under the record's head, or null (a question its action is no longer offered for is null) */
  asking: StepAsk | null
  ask(what: StepAsk): void
  back(): void
  /** An action is on its way, or sent and the window's run not caught up yet: the menu and the question are held */
  sending: boolean
  /** The server's refusal of the last action, as the window says it */
  error: string | null
  dismiss(): void
  send(what: StepAsk, port?: string): Promise<void>
  /** The ⋯ button: the focus goes back to it when a question closes or an action is sent */
  more: React.RefObject<HTMLButtonElement | null>
  /** The open question's Back button: the focus comes back to it after a refusal, as the question stays open */
  backButton: React.RefObject<HTMLButtonElement | null>
}

/** One record's hand actions: what it asks, what it sends (`step` is the record's index in the run's steps) */
export function useStepHandling(run: WorkflowRun, step: number, onChanged: () => void): StepHandling {
  const [asked, setAsked] = useState<StepAsk | null>(null)
  const [inFlight, setInFlight] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The server's run after a send: held until the window's copy is as new (updatedAt), and never past its deadline */
  const [hold, setHold] = useState<SendHold | null>(null)
  /** Hand the focus back to ⋯ once it can take it */
  const [refocus, setRefocus] = useState(false)
  const more = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  /** Set on the click itself, so a double click sends once (state lags a render) */
  const sent = useRef(false)
  /** What had the focus when the action was sent (or Back / Dismiss pressed): the focus comes back only if it is still there or lost */
  const sentFrom = useRef<HTMLElement | null>(null)
  /** The run view this record is in, found while the record's buttons are still there */
  const view = useRef<HTMLElement | null>(null)
  const markRefocus = (): void => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    sentFrom.current = active
    view.current = (more.current ?? active)?.closest<HTMLElement>('.workflow-run-view') ?? view.current
    setRefocus(true)
  }
  const actions = stepActions(run, step)
  const actionsKey = `${actions.current}:${actions.runFrom}`
  const caughtUp = hold === null || run.updatedAt >= hold.until
  useEffect(() => {
    if (hold === null) return
    if (run.updatedAt >= hold.until) {
      setHold(null)
      return
    }
    // A fixed deadline: a refetch that moves updatedAt but not far enough doesn't extend it
    const timer = setTimeout(() => setHold(null), holdLeft(hold, Date.now()))
    return () => clearTimeout(timer)
  }, [hold, run.updatedAt])
  // The record's actions changed (the run moved on): an old refusal no longer applies
  const firstKey = useRef(actionsKey)
  useEffect(() => {
    if (firstKey.current === actionsKey) return
    firstKey.current = actionsKey
    setError(null)
  }, [actionsKey])
  const asking = asked !== null && stepAskOffered(actions, asked) ? asked : null
  // A question whose action is no longer offered goes (rendered as gone at once; reset here)
  useEffect(() => {
    if (asked !== null && asking === null) setAsked(null)
  }, [asked, asking])
  const sending = inFlight || !caughtUp
  useEffect(() => {
    if (!refocus || sending) return
    setRefocus(false)
    const runView = view.current
    const target = refocusTarget<HTMLElement & { disabled?: boolean }>({
      active: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      body: document.body,
      sentFrom: sentFrom.current,
      // A question still open (a refusal) keeps the focus inside it: its Back first
      candidates: [asking !== null ? backButton.current : null, more.current, runView?.querySelector<HTMLButtonElement>('.workflow-pause') ?? null, runView]
    })
    target?.focus()
  }, [refocus, sending, asking])
  const send = async (what: StepAsk, port?: string): Promise<void> => {
    if (sent.current) return
    sent.current = true
    // Before the request: what sent it still has the focus. A refusal hands the focus back too, once sending ends: to the
    // question's Back while the question is still open, else the ⋯
    markRefocus()
    setInFlight(true)
    setError(null)
    const runs = getBackend().workflows.runs
    try {
      const answer =
        what === 'complete'
          ? await runs.completeStep(run.id, step, port)
          : what === 'fail'
            ? await runs.failStep(run.id, step)
            : what === 'retry'
              ? await runs.retryStep(run.id, step)
              : await runs.runFrom(run.id, step)
      setHold(sendHold(answer, Date.now()))
      setAsked(null)
      onChanged()
    } catch (err) {
      setError(getBackend().errors.inline(err))
    } finally {
      sent.current = false
      setInFlight(false)
    }
  }
  return {
    actions,
    asking,
    ask: (what) => {
      setError(null)
      setAsked(what)
    },
    back: () => {
      setError(null)
      setAsked(null)
      markRefocus()
    },
    sending,
    error,
    dismiss: () => {
      setError(null)
      markRefocus()
    },
    send,
    more,
    backButton
  }
}

/** The record's ⋯ menu, in its head; nothing when the record offers no action */
export function StepMenu({ run, index, label, offline, handling }: { run: WorkflowRun; index: number; label: string; offline: boolean; handling: StepHandling }): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const { more, actions } = handling
  useDismiss(open, root, more, () => setOpen(false))
  if (!actions.current && !actions.runFrom) return null
  const ports = actions.current ? completePorts(run, index) : []
  const pick = (what: StepAsk): void => {
    setOpen(false)
    // One way out: nothing to choose, so it is sent at once
    if (what === 'complete' && ports.length === 1) void handling.send('complete', ports[0].port)
    else handling.ask(what)
  }
  // Inside the record's <summary>: a click here neither folds the record nor picks its card
  const keep = (e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <span className="wf-menu-wrap wf-step-menu" ref={root} onClick={keep}>
      <button
        type="button"
        ref={more}
        className="wf-quiet wf-step-more"
        aria-label={`Actions for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={offline || handling.sending}
        onClick={() => setOpen((o) => !o)}
      >
        ⋯
      </button>
      {open && (
        <div className="wf-menu" role="menu">
          {actions.current && ports.length > 0 && (
            <button type="button" role="menuitem" data-action="complete" onClick={() => pick('complete')}>
              {ports.length > 1 ? 'Mark complete…' : 'Mark complete'}
            </button>
          )}
          {actions.current && (
            <button type="button" role="menuitem" data-action="retry" onClick={() => pick('retry')}>
              Retry step…
            </button>
          )}
          {actions.current && (
            <button type="button" role="menuitem" data-action="fail" className="danger" onClick={() => pick('fail')}>
              Fail step…
            </button>
          )}
          {actions.runFrom && (
            <button type="button" role="menuitem" data-action="runFrom" onClick={() => pick('runFrom')}>
              Run from here…
            </button>
          )}
        </div>
      )}
    </span>
  )
}

/**
 * Under the record's head: the question an action asks (Mark complete's ways out by their labels; Retry, Fail and Run
 * from here's are-you-sure, Run from here naming the saved version), and the last refusal (with Dismiss). Nothing
 * otherwise. Escape in the question acts as Back
 */
export function StepAskPanel(p: { run: WorkflowRun; index: number; label: string; currentVersion: number; offline: boolean; handling: StepHandling }): React.JSX.Element | null {
  const { asking, error, sending } = p.handling
  const backRef = p.handling.backButton
  // The question takes the focus, on its way back (Back): as the toolbar's Delete question does with Keep
  useEffect(() => {
    if (asking !== null) backRef.current?.focus()
  }, [asking])
  const alert = error && (
    <div className="error-text" role="alert">
      {error}
    </div>
  )
  if (asking === null) {
    if (!alert) return null
    return (
      <div className="wf-step-ask">
        {alert}
        <button type="button" className="wf-step-dismiss" onClick={p.handling.dismiss}>
          Dismiss
        </button>
      </div>
    )
  }
  const disabled = p.offline || sending
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'Escape') return
    // Never on to the page (its own Escape), even while the action is on its way
    e.stopPropagation()
    if (!sending) p.handling.back()
  }
  return (
    <div className="wf-step-ask" role="group" aria-label={`${p.label}: ${STEP_ASK_WORDS[asking]}`} onKeyDown={onKeyDown}>
      <span className="wf-confirm">{stepAskText(asking, p.label, p.currentVersion)}</span>
      {asking === 'complete' ? (
        completePorts(p.run, p.index).map((o) => (
          <button key={o.port} type="button" className="wf-step-go" data-port={o.port} title={o.port} disabled={disabled} onClick={() => void p.handling.send('complete', o.port)}>
            {o.label}
          </button>
        ))
      ) : (
        <button type="button" className={`wf-step-go${asking === 'fail' ? ' danger' : ''}`} data-confirm={asking} disabled={disabled} onClick={() => void p.handling.send(asking)}>
          {sending ? 'Sending…' : STEP_ASK_WORDS[asking]}
        </button>
      )}
      <button type="button" ref={backRef} className="wf-step-back" disabled={sending} onClick={p.handling.back}>
        Back
      </button>
      {alert}
    </div>
  )
}
