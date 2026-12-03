import { useEffect, useState } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'

/** The TypeSafe API key for Jev (W2a) — the window's server's, shared by every project on it. */
export function TypeSafeSettings(): React.JSX.Element {
  const host = usePluginHost()
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const check = (): void => {
      host
        .request<{ hasKey: boolean }>('status')
        .then((r) => {
          if (!host.isCurrent()) return
          setHasKey(r.hasKey)
          setError(null)
        })
        .catch((err) => {
          if (!host.isCurrent()) return
          setHasKey(null)
          setError(`Couldn't check the TypeSafe key: ${err instanceof Error ? err.message : String(err)}`)
        })
    }
    check()
    return host.onChanged(check)
  }, [host])

  const save = async (): Promise<void> => {
    if (busy || !apiKey.trim()) return
    setBusy(true)
    setError(null)
    try {
      await host.request('setKey', { apiKey })
      if (!host.isCurrent()) return
      setApiKey('')
      setHasKey(true)
    } catch (err) {
      if (host.isCurrent()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (host.isCurrent()) setBusy(false)
    }
  }

  const clear = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await host.request('clearKey')
      if (host.isCurrent()) setHasKey(false)
    } catch (err) {
      if (host.isCurrent()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (host.isCurrent()) setBusy(false)
    }
  }

  return (
    <>
      <h3>TypeSafe</h3>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">API key</span>
          <span className="settings-desc">
            Lets workflows&apos; Decide steps ask Jev, TypeSafe&apos;s decision model. Without a key,
            Decide steps set to Auto ask the project&apos;s agent instead. Create a key at console.typesafe.ai. Stored on
            this project&apos;s server (owner-only, never sent back), not in the project, and used by
            every project on it.
          </span>
          {hasKey && <span className="settings-desc">A key is set</span>}
          {error && <span className="settings-desc settings-warn">{error}</span>}
        </span>
        {hasKey ? (
          <button className="btn btn-ghost" disabled={busy} onClick={() => void clear()}>
            {busy ? 'Removing…' : 'Remove key'}
          </button>
        ) : (
          <span className="linear-key-input">
            <input
              className="settings-select"
              type="password"
              placeholder="TypeSafe API key"
              aria-label="TypeSafe API key"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save()
              }}
            />
            <button className="btn btn-ghost" disabled={busy || !apiKey.trim()} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </span>
        )}
      </div>
    </>
  )
}
