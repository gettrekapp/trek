// src/renderer/src/components/workflows/StepActions.tsx
// Run handling on one step's record (feature workflowRunHandling). Its ⋯ menu offers, on the step an active run is on,
// Mark complete…, Retry step… and Fail step…, and on a record of a failed or cancelled run, Run from here…. A chosen
// action asks first, in a line under the record's head: which way out (Mark complete with more than one), or are you
// sure. This is the page's own inline question (as the toolbar's Delete… asks), so it works the same on the web client.
// Mark complete with one way out is sent at once. A refusal shows under the record.
import { useEffect, useRef, useState } from 'react'
import type { WorkflowRun } from '../../../../shared/model/workflows'
import { getBackend } from '../../backend'
import { completePorts, stepActions, stepAskText, type StepAsk } from '../../workflowRuns'
import { useDismiss } from './useDismiss'

export interface StepHandling {
  /** The question under the record's head, or null */
  asking: StepAsk | null
  ask(what: StepAsk): void
  back(): void
  /** An action is on its way */
  sending: boolean
  /** The server's refusal of the last action, as the window says it */
  error: string | null
  send(what: StepAsk, port?: string): Promise<void>
}

/** One record's hand actions: what it asks, what it sends (`step` is the record's index in the run's steps) */
export function useStepHandling(runId: string, step: number, onChanged: () => void): StepHandling {
  const [asking, setAsking] = useState<StepAsk | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Set on the click itself, so a double click sends once (state lags a render) */
  const sent = useRef(false)
  const send = async (what: StepAsk, port?: string): Promise<void> => {
    if (sent.current) return
    sent.current = true
    setSending(true)
    setError(null)
    const runs = getBackend().workflows.runs
    try {
      if (what === 'complete') await runs.completeStep(runId, step, port)
      else if (what === 'fail') await runs.failStep(runId, step)
      else if (what === 'retry') await runs.retryStep(runId, step)
      else await runs.runFrom(runId, step)
      setAsking(null)
      onChanged()
    } catch (err) {
      setError(getBackend().errors.inline(err))
    } finally {
      sent.current = false
      setSending(false)
    }
  }
  return {
    asking,
    ask: (what) => {
      setError(null)
      setAsking(what)
    },
    back: () => {
      setError(null)
      setAsking(null)
    },
    sending,
    error,
    send
  }
}

/** The record's ⋯ menu, in its head; nothing when the record offers no action */
export function StepMenu({ run, index, offline, handling }: { run: WorkflowRun; index: number; offline: boolean; handling: StepHandling }): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  useDismiss(open, root, more, () => setOpen(false))
  const actions = stepActions(run, index)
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
        aria-label="Step actions"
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

const CONFIRM_WORDS: Record<Exclude<StepAsk, 'complete'>, string> = { retry: 'Retry step', fail: 'Fail step', runFrom: 'Run from here' }

/**
 * Under the record's head: the question an action asks (Mark complete's ways out by their labels; Retry, Fail and Run
 * from here's are-you-sure, Run from here naming the saved version), and the last refusal. Nothing otherwise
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
  if (asking === null) return alert ? <div className="wf-step-ask">{alert}</div> : null
  const disabled = p.offline || sending
  return (
    <div className="wf-step-ask" role="group" aria-label="Step action">
      <span className="wf-confirm">{stepAskText(asking, p.label, p.currentVersion)}</span>
      {asking === 'complete' ? (
        completePorts(p.run, p.index).map((o) => (
          <button key={o.port} type="button" className="wf-step-go" data-port={o.port} title={o.port} disabled={disabled} onClick={() => void p.handling.send('complete', o.port)}>
            {o.label}
          </button>
        ))
      ) : (
        <button type="button" className={`wf-step-go${asking === 'fail' ? ' danger' : ''}`} data-confirm={asking} disabled={disabled} onClick={() => void p.handling.send(asking)}>
          {sending ? 'Sending…' : CONFIRM_WORDS[asking]}
        </button>
      )}
      <button type="button" ref={backRef} className="wf-step-back" disabled={sending} onClick={p.handling.back}>
        Back
      </button>
      {alert}
    </div>
  )
}
