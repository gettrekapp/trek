import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Automation } from '../../../shared/model/types'
import type { Workflow } from '../../../shared/model/workflows'
import { useAppStore } from '../store'
import { getBackend } from '../backend'
import { useFeatures } from '../useFeatures'
import { missedEntries, missedEntriesKey, missedEntryId, missedLabel, resolveMissedError } from '../automations'

const NONE: Automation[] = []
const NO_WORKFLOWS: Workflow[] = []

/**
 * Shown while any automation, or any scheduled workflow (W3a, with `workflowTriggers`), has missed runs (the
 * server was asleep or down at their time). Run all, Run selected (unchecked ones dismissed) or Dismiss all;
 * whichever window answers first wins, and this one closes when the patch clears them. Escape hides it until a
 * new miss arrives. The dialog takes focus when it opens (not a button: Enter must not run everything).
 */
export function MissedRunsModal(): React.JSX.Element | null {
  const features = useFeatures()
  const automations = useAppStore((s) => s.project?.automations ?? NONE)
  const workflows = useAppStore((s) => s.project?.workflows ?? NO_WORKFLOWS)
  const dismissedKey = useAppStore((s) => s.missedDismissedKey)
  const offline = useAppStore((s) => s.serverOffline)
  const rows = missedEntries(features.automations ? automations : NONE, features.workflowTriggers ? workflows : NO_WORKFLOWS)
  const key = missedEntriesKey(rows)
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const dialogRef = useRef<HTMLDivElement>(null)
  const visible = errors.length > 0 || (rows.length > 0 && key !== dismissedKey)

  // A new set of misses: everything checked again, old errors gone.
  useEffect(() => {
    setUnchecked(new Set())
    if (key) setErrors([])
    else useAppStore.getState().setMissedDismissedKey(null)
  }, [key])

  // Take focus from the terminal behind when the dialog (or its errors view) appears.
  useEffect(() => {
    if (visible) dialogRef.current?.focus()
  }, [visible, errors.length > 0])

  const hide = (): void => useAppStore.getState().setMissedDismissedKey(key)
  const onKeyDown = (close: () => void) => (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      close()
    }
  }

  if (errors.length > 0) {
    return createPortal(
      <div className="modal-backdrop">
        <div className="modal missed-runs-modal" role="dialog" tabIndex={-1} ref={dialogRef} aria-labelledby="missed-runs-errors-title" onKeyDown={onKeyDown(() => setErrors([]))}>
          <h2 id="missed-runs-errors-title">Some missed runs did not start</h2>
          <ul className="missed-runs-list">{errors.map((e, i) => <li key={i} className="error">{e}</li>)}</ul>
          <div className="modal-footer automation-footer">
            <button className="primary" onClick={() => setErrors([])}>OK</button>
          </div>
        </div>
      </div>,
      document.body
    )
  }
  if (rows.length === 0 || key === dismissedKey) return null

  /** `run`: the rows (missedEntryId) to run once; the rest are dismissed (an automation's) or skipped (a workflow's) */
  const answer = async (run: string[]): Promise<void> => {
    setBusy(true)
    const backend = getBackend()
    const found: string[] = []
    const autos = rows.filter((r) => r.kind === 'automation')
    const flows = rows.filter((r) => r.kind === 'workflow')
    try {
      if (autos.length > 0) {
        try {
          const started = await backend.automations.resolveMissed(
            autos.filter((r) => run.includes(missedEntryId(r))).map((r) => r.id),
            autos.filter((r) => !run.includes(missedEntryId(r))).map((r) => r.id)
          )
          const names = new Map(autos.map((r) => [r.id, r.name]))
          for (const s of started) if (s.error) found.push(resolveMissedError(names.get(s.automationId) ?? s.automationId, s.error))
        } catch (err) {
          const message = backend.errors.inline(err)
          if (message) found.push(message)
        }
      }
      // A workflow whose run once is refused records it as its last trigger problem (its page shows it); here only a failed answer shows
      const answered = await Promise.allSettled(flows.map((r) => backend.workflows.resolveMissed(r.id, run.includes(missedEntryId(r)) ? 'runOnce' : 'skip')))
      answered.forEach((result, i) => {
        if (result.status !== 'rejected') return
        const message = backend.errors.inline(result.reason)
        if (message) found.push(`${flows[i].name}: ${message}`)
      })
      setErrors(found)
    } finally {
      setBusy(false)
    }
  }
  const all = rows.map(missedEntryId)
  const selected = all.filter((id) => !unchecked.has(id))
  const onlyAutomations = rows.every((r) => r.kind === 'automation')

  return createPortal(
    <div className="modal-backdrop">
      <div className="modal missed-runs-modal" role="dialog" tabIndex={-1} ref={dialogRef} aria-labelledby="missed-runs-title" onKeyDown={onKeyDown(hide)}>
        <h2 id="missed-runs-title">{onlyAutomations ? 'Missed automations' : 'Missed runs'}</h2>
        <p className="muted">The server could not run these at their scheduled time. Run them now?</p>
        <ul className="missed-runs-list">
          {rows.map((r) => {
            const id = missedEntryId(r)
            return (
              <li key={id} className="missed-run" {...(r.kind === 'workflow' ? { 'data-workflow': r.id } : { 'data-automation': r.id })}>
                <label>
                  <input
                    type="checkbox"
                    checked={!unchecked.has(id)}
                    onChange={(e) => {
                      const next = new Set(unchecked)
                      if (e.target.checked) next.delete(id)
                      else next.add(id)
                      setUnchecked(next)
                    }}
                  />
                  <span className="automation-name">{r.name}</span>
                  <span className="muted">
                    — {r.kind === 'workflow' ? 'workflow, ' : ''}
                    {missedLabel(r.missed, r.tz)}
                  </span>
                </label>
              </li>
            )
          })}
        </ul>
        <div className="modal-footer automation-footer">
          <button disabled={busy || offline} onClick={() => void answer([])}>Dismiss all</button>
          <span className="spacer" />
          <button disabled={busy || offline || selected.length === 0} onClick={() => void answer(selected)}>Run selected</button>
          <button className="primary" disabled={busy || offline} onClick={() => void answer(all)}>Run all</button>
        </div>
      </div>
    </div>,
    document.body
  )
}
