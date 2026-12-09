// One shell terminal's pane: core's terminal on its pty. A stopped one (after a server restart, an unload or the
// plugin being off) starts a fresh shell when shown; an exited one offers Restart and Close; a failed start says why.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import { shellStore } from './store.ts'

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function ShellPane({ tabKey, visible }: { tabKey: string; visible: boolean }): React.JSX.Element | null {
  const host = usePluginHost()
  const store = shellStore(host)
  const terminal = useSyncExternalStore(store.subscribe, () => store.get(tabKey))
  const [error, setError] = useState<string | null>(null)
  const starting = useRef(false)
  const status = terminal?.status

  const start = (): void => {
    if (starting.current) return
    starting.current = true
    setError(null)
    store
      .start(tabKey)
      .catch((err: unknown) => setError(message(err)))
      .finally(() => {
        starting.current = false
      })
  }

  // Shown while stopped: a fresh shell. A failed start waits for Restart (or the next show).
  useEffect(() => {
    if (visible && status === 'stopped') start()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, status, tabKey, store])

  // Running again (here or from another window): the old error no longer applies
  useEffect(() => {
    if (status === 'running') setError(null)
  }, [status])

  if (!terminal) return null
  const Terminal = host.components.Terminal
  const ended = terminal.status === 'exited' || error !== null
  return (
    <div className="shell-pane" style={{ display: visible ? 'flex' : 'none' }}>
      <Terminal id={terminal.id} ptyId={terminal.status === 'running' ? (terminal.ptyId ?? null) : null} visible={visible} />
      {ended && (
        <div className="shell-ended" role="status">
          <span className="shell-ended-text">
            {error !== null ? `Couldn't start the shell: ${error}` : `Shell exited (code ${terminal.exitCode ?? '?'})`}
          </span>
          <button className="btn btn-accent" onClick={start}>
            Restart
          </button>
          <button
            className="btn"
            onClick={() => {
              store.close(tabKey).catch((err: unknown) => void host.showError('Could not close the terminal', message(err)))
            }}
          >
            Close
          </button>
        </div>
      )}
    </div>
  )
}
