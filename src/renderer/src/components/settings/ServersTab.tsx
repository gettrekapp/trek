import { useState } from 'react'
import { useAppStore } from '../../store'
import { getBackend } from '../../backend'
import { errorText } from '../../v2/errors'
import { canAttachWorkers, loadLabel, workerStateText } from '../../v2/workers'
import { useAppServerLinks } from '../../useAppServerLinks'
import { ServerLabelsEditor } from './ServerLabelsEditor'
import { useHomeLabels } from './useHomeLabels'
import { useFeatures } from '../../useFeatures'
import { AddWorkerModal, type AddWorkerMode } from '../AddWorkerModal'
import type { WorkerEntry, WorkerStatus } from '../../../../shared/model/types.ts'

const NO_WORKERS: WorkerEntry[] = []
const NO_STATUS: Record<string, WorkerStatus> = {}

/**
 * Settings → Servers (worker servers 1b): the project's home server and its workers, with Accepting,
 * Re-attach and Detach on each worker. Attach and re-attach go through main, which holds the tokens.
 */
export function ServersTab(): React.JSX.Element {
  // Defaults applied outside the selectors — `?? []` inside one would return a
  // fresh array every snapshot and loop React's store re-render (error #185).
  const workers = useAppStore((s) => s.project?.workers) ?? NO_WORKERS
  const workerStatus = useAppStore((s) => s.project?.workerStatus) ?? NO_STATUS
  const homeLoad = useAppStore((s) => s.project?.homeLoad)
  const repositories = useAppStore((s) => s.project?.repositories) ?? []
  const ownEntry = useAppStore((s) => s.serverWindow?.serverEntryId ?? '')
  const home = useHomeLabels()
  // An older server has no server.labels: no labels editors.
  const labelsOn = useFeatures().serverLabels
  const appServers = useAppServerLinks()
  const ownLink = appServers.servers?.find((s) => s.id === ownEntry)
  const homeName = ownLink?.serverName || ownLink?.name || 'This server'

  const [modal, setModal] = useState<AddWorkerMode | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<Record<string, boolean>>({})

  const run = async (workerId: string, call: () => Promise<void>): Promise<void> => {
    setBusy((b) => ({ ...b, [workerId]: true }))
    setErrors(({ [workerId]: _dropped, ...rest }) => rest)
    try {
      await call()
    } catch (err) {
      setErrors((e) => ({ ...e, [workerId]: errorText(err) }))
    } finally {
      setBusy(({ [workerId]: _done, ...rest }) => rest)
    }
  }

  const detach = async (w: WorkerEntry): Promise<void> => {
    const ok = await window.api.confirm({
      title: 'Detach worker server',
      message: `Detach ${w.name}?`,
      detail:
        `Its worktrees stay on ${w.name} and come back if you attach it again. ` +
        `Its token stays valid on ${w.name}: "trek-server token list" there shows it as worker-…, ` +
        'and "trek-server token revoke <name>" removes it.',
      confirmLabel: 'Detach'
    })
    if (!ok) return
    await run(w.id, () => getBackend().workers.detach(w.id))
  }

  const homeLoadText = loadLabel(homeLoad)
  // The web client: no attaching (Detach and Accepting still work, through home).
  const attaching = canAttachWorkers(ownEntry)

  return (
    <>
      <h3>Worker servers</h3>
      <p className="settings-desc">
        Worker servers run this project&apos;s worktrees on other machines. Each needs its own clone of the repositories;
        this window keeps one connection, to {homeName}.
        {labelsOn && ' Labels say what each server has; Add worktree can ask for a server with given labels.'}
      </p>
      <div className="worker-row">
        <div className="settings-label">
          <span className="settings-name">{homeName} (home)</span>
          {homeLoadText && <span className="settings-desc">{homeLoadText}</span>}
          {labelsOn && (
            <ServerLabelsEditor
              labels={home.labels}
              editable
              setTags={(tags) => getBackend().servers.setTags('home', tags)}
              detect={() => getBackend().servers.detect('home')}
              onChanged={(l) => home.refresh(l)}
            />
          )}
        </div>
      </div>
      {workers.length === 0 && <p className="settings-desc">No worker servers yet.</p>}
      {workers.map((w) => {
        const status = workerStatus[w.id]
        const load = loadLabel(status?.load)
        const unmatched = (status?.unmatchedRepoIds ?? []).map((id) => repositories.find((r) => r.id === id)?.name ?? id)
        const rowBusy = busy[w.id] === true
        return (
          <div key={w.id} className="worker-row">
            <div className="settings-label">
              <span className="settings-name">{w.name}</span>
              <span className="settings-desc worker-url">{w.url}</span>
              <span className={`settings-desc${status?.state === 'connected' ? '' : ' settings-warn'}`}>
                {[workerStateText(status), load].filter((s) => s !== '').join(' · ')}
              </span>
              {unmatched.length > 0 && <span className="settings-desc settings-warn">No clone of: {unmatched.join(', ')}</span>}
              {labelsOn && (
                <ServerLabelsEditor
                  labels={status?.labels}
                  editable={status?.state === 'connected' && status.labelsReadOnly !== true}
                  note={status?.labelsReadOnly ? `Update ${w.name} to edit its tags` : `Tags belong to ${w.name} and show in every project it works for`}
                  setTags={(tags) => getBackend().servers.setTags(w.id, tags)}
                  detect={() => getBackend().servers.detect(w.id)}
                />
              )}
              <label className="worker-accepting">
                <input
                  type="checkbox"
                  checked={w.accepting}
                  disabled={rowBusy}
                  onChange={(e) => {
                    const checked = e.target.checked
                    void run(w.id, () => getBackend().workers.setAccepting(w.id, checked))
                  }}
                />
                Accepting new worktrees
              </label>
              {errors[w.id] && <div className="error">{errors[w.id]}</div>}
            </div>
            <div className="worker-actions">
              {attaching && status?.state === 'needs-auth' && (
                <button type="button" className="btn btn-ghost" disabled={rowBusy} onClick={() => setModal({ kind: 'reattach', worker: w })}>
                  Re-attach…
                </button>
              )}
              <button type="button" className="btn btn-ghost" disabled={rowBusy} onClick={() => void detach(w)}>
                Detach…
              </button>
            </div>
          </div>
        )
      })}
      {attaching ? (
        <div>
          <button type="button" className="btn btn-ghost" onClick={() => setModal({ kind: 'add' })}>
            Add worker server…
          </button>
        </div>
      ) : (
        <p className="settings-desc">Attach worker servers from the Trek app.</p>
      )}
      {modal && <AddWorkerModal mode={modal} onClose={() => setModal(null)} />}
    </>
  )
}
