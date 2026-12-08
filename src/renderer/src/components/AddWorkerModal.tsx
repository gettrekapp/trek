import { useEffect, useState } from 'react'
import { useAppStore } from '../store'
import { useAppServerLinks } from '../useAppServerLinks'
import { errorText } from '../v2/errors'
import { workerCandidates } from '../v2/workers'
import type { WorkerEntry } from '../../../shared/model/types.ts'

export type AddWorkerMode = { kind: 'add' } | { kind: 'reattach'; worker: WorkerEntry }

interface Props {
  mode: AddWorkerMode
  onClose: () => void
}

/**
 * Attach one of the app's servers to this window's project as a worker, or give a worker whose
 * token was refused a new one. Main mints the token on the worker and hands it to home: it never
 * reaches this window. The worker then shows up through the project topic.
 */
export function AddWorkerModal({ mode, onClose }: Props): React.JSX.Element {
  const serverWindow = useAppStore((s) => s.serverWindow)
  const appServers = useAppServerLinks()
  const ownEntry = serverWindow?.serverEntryId ?? ''
  const candidates = workerCandidates(
    appServers.servers,
    ownEntry,
    mode.kind === 'add' ? { kind: 'add' } : { kind: 'reattach', workerUrl: mode.worker.url }
  )
  const [picked, setPicked] = useState<string | null>(null)
  // Re-attach: the entry at the worker's saved address, once the server list has arrived.
  const preselect = mode.kind === 'reattach' ? (candidates.find((c) => !c.disabled)?.id ?? null) : null
  const chosen = picked ?? preselect
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const canAttach = !busy && !!serverWindow && candidates.some((c) => c.id === chosen && !c.disabled)

  const attach = async (): Promise<void> => {
    if (!canAttach || !serverWindow || !chosen) return
    setBusy(true)
    setError(null)
    try {
      if (mode.kind === 'add') await window.api.appServers.attachWorker(ownEntry, serverWindow.projectId, chosen)
      else await window.api.appServers.reattachWorker(ownEntry, serverWindow.projectId, mode.worker.id, chosen, mode.worker.url)
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal add-worker-modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{mode.kind === 'add' ? 'Add worker server' : `Re-attach ${mode.worker.name}`}</h2>
        {error && <div className="error">{error}</div>}
        <p className="muted">
          {mode.kind === 'add'
            ? 'Pick one of the servers this app is connected to. It gets a token for this project’s home server.'
            : `Pick the server at ${mode.worker.url}; it issues a new token for this project’s home server.`}
        </p>
        {appServers.servers === null ? (
          <p className="muted">Loading servers…</p>
        ) : candidates.length === 0 ? (
          <p className="muted">No other servers are set up in this app yet. Connect to the worker server first, then attach it here.</p>
        ) : (
          <div className="worker-candidates" role="radiogroup" aria-label="Server">
            {candidates.map((c) => (
              <label key={c.id} className={`worker-candidate${c.disabled ? ' disabled' : ''}`}>
                <input
                  type="radio"
                  name="worker-candidate"
                  value={c.id}
                  checked={chosen === c.id}
                  disabled={c.disabled || busy}
                  onChange={() => setPicked(c.id)}
                />
                <span className="settings-label">
                  <span className="settings-name">{c.name}</span>
                  <span className="settings-desc">
                    {c.url}
                    {c.reason && ` · ${c.reason}`}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}
        <div className="modal-footer worker-modal-footer">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!canAttach} onClick={() => void attach()}>
            {busy ? 'Attaching…' : mode.kind === 'add' ? 'Attach' : 'Re-attach'}
          </button>
        </div>
      </div>
    </div>
  )
}
