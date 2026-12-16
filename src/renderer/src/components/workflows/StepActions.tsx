// src/renderer/src/components/workflows/StepActions.tsx
// Run handling on one step's record (feature workflowRunHandling). Its ⋯ menu offers, on the step an active run is on,
// Mark complete…, Retry step… and Fail step…, and on a record of a failed or cancelled run, Run from here…. A chosen
// action asks first, in a line under the record's head: which way out (Mark complete with more than one), or are you
// sure. This is the page's own inline question (as the toolbar's Delete… asks), so it works the same on the web client.
// Mark complete with one way out is sent at once. A refusal shows under the record until dismissed (or the record's actions
// change). A question goes once the run moves on and no longer offers its action. After a send, the menu stays disabled
// until the window's copy of the run catches up with the one the server returned, so the old menu is never live.
import { useEffect, useRef, useState } from 'react'
import type { WorkflowRun } from '../../../../shared/model/workflows'
import { getBackend } from '../../backend'
import { STEP_ASK_WORDS, completePorts, stepActions, stepAskOffered, stepAskText, type StepActions, type StepAsk } from '../../workflowRuns'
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
}

/** How long a sent action holds the menu at most when the window's run never catches up (its refetch failed) */
const HOLD_MS = 10_000

/** One record's hand actions: what it asks, what it sends (`step` is the record's index in the run's steps) */
export function useStepHandling(run: WorkflowRun, step: number, onChanged: () => void): StepHandling {
  const [asked, setAsked] = useState<StepAsk | null>(null)
  const [inFlight, setInFlight] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The server's run after a send: held until the window's copy is as new (updatedAt) */
  const [until, setUntil] = useState<number | null>(null)
  /** Hand the focus back to ⋯ once it can take it */
  const [refocus, setRefocus] = useState(false)
  const more = useRef<HTMLButtonElement>(null)
  /** Set on the click itself, so a double click sends once (state lags a render) */
  const sent = useRef(false)
  const actions = stepActions(run, step)
  const actionsKey = `${actions.current}:${actions.runFrom}`
  const caughtUp = until === null || run.updatedAt >= until
  useEffect(() => {
    if (until === null) return
    if (run.updatedAt >= until) {
      setUntil(null)
      return
    }
    const timer = setTimeout(() => setUntil(null), HOLD_MS)
    return () => clearTimeout(timer)
  }, [until, run.updatedAt])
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
    if (more.current?.isConnected && !more.current.disabled) more.current.focus()
  }, [refocus, sending])
  const send = async (what: StepAsk, port?: string): Promise<void> => {
    if (sent.current) return
    sent.current = true
    setInFlight(true)
    setError(null)
    const runs = getBackend().workflows.runs
    try {
      const now =
        what === 'complete'
          ? await runs.completeStep(run.id, step, port)
          : what === 'fail'
            ? await runs.failStep(run.id, step)
            : what === 'retry'
              ? await runs.retryStep(run.id, step)
              : await runs.runFrom(run.id, step)
      setUntil(now.updatedAt)
      setAsked(null)
      setRefocus(true)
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
      setRefocus(true)
    },
    sending,
    error,
    dismiss: () => {
      setError(null)
      setRefocus(true)
    },
    send,
    more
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
  const backRef = useRef<HTMLButtonElement>(null)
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
    if (e.key !== 'Escape' || sending) return
    e.stopPropagation()
    p.handling.back()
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
