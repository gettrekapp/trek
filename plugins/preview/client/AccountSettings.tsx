// The Trek Cloud account (hosted previews P3): the window's server's, shared by every project on it,
// in Settings → Plugins → Preview environments. The key is write-only: Save sends it, the page never
// reads it back. Save sends the URL with the key (the server takes them together).
import { useCallback, useEffect, useMemo, useState } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import { DEFAULT_CLOUD_URL, type PreviewAccount } from '../shared/types.ts'
import { previewApi } from './api.ts'
import { errorText } from './model.ts'
import { usePreviewStore } from './store.ts'

export function AccountSettings(): React.JSX.Element {
  const host = usePluginHost()
  const api = useMemo(() => previewApi(host), [host])
  const [account, setAccount] = useState<PreviewAccount | null>(null)
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null)

  /** Reads the account; `withUrl` also sets the URL field (the first load, and after this page's Save or
   *  Remove), so a change heard from elsewhere doesn't overwrite a URL being typed */
  const load = useCallback((withUrl: boolean): void => {
    api
      .account()
      .then((a) => {
        if (!host.isCurrent()) return
        setAccount(a)
        usePreviewStore.getState().setAccount(a)
        if (withUrl) setUrl(a.url === DEFAULT_CLOUD_URL ? '' : a.url)
      })
      .catch((err: unknown) => {
        if (host.isCurrent()) setMessage({ text: errorText(err), bad: true })
      })
  }, [api, host])
  useEffect(() => {
    load(true)
    return host.onChanged(() => load(false))
  }, [host, load])

  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setMessage(null)
    try {
      await fn()
    } catch (err) {
      if (host.isCurrent()) setMessage({ text: errorText(err), bad: true })
    } finally {
      if (host.isCurrent()) setBusy(false)
    }
  }

  const save = (): Promise<void> =>
    run(async () => {
      await api.setAccount(url.trim(), key)
      if (!host.isCurrent()) return
      setKey('')
      load(true)
      setMessage({ text: 'Saved.', bad: false })
    })
  const clear = (): Promise<void> =>
    run(async () => {
      const ok = await host.confirm({
        title: 'Remove Trek Cloud key',
        message: 'Remove the Trek Cloud API key from this server?',
        detail: 'Existing preview environments keep running until deleted or unused for 7 days.',
        confirmLabel: 'Remove'
      })
      if (!ok) return
      await api.clearAccount()
      if (host.isCurrent()) load(true)
    })
  const test = (): Promise<void> =>
    run(async () => {
      const r = await api.test()
      if (!host.isCurrent()) return
      setMessage(r.ok ? { text: `Connected — ${r.environments} environment${r.environments === 1 ? '' : 's'}.`, bad: false } : { text: r.message, bad: true })
    })

  return (
    <>
      <h3>Trek Cloud</h3>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Service URL</span>
          <span className="settings-desc">Empty: {DEFAULT_CLOUD_URL}. Saved with the key.</span>
        </span>
        <input className="settings-select" autoComplete="off" placeholder={DEFAULT_CLOUD_URL} aria-label="Trek Cloud service URL" value={url} onChange={(e) => setUrl(e.target.value)} />
      </div>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">API key</span>
          <span className="settings-desc">
            Lets this server deploy preview environments. Stored on the server (owner-only, never sent back) and used by every project on it.
          </span>
          {account?.configured && <span className="settings-desc">A key is set</span>}
          {message && <span className={`settings-desc${message.bad ? ' settings-warn' : ''}`}>{message.text}</span>}
        </span>
        <span className="linear-key-input">
          <input
            className="settings-select"
            type="password"
            autoComplete="new-password"
            placeholder={account?.configured ? 'Replace the key' : 'Trek Cloud API key'}
            aria-label="Trek Cloud API key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && key.trim()) void save()
            }}
          />
          <button className="btn btn-ghost" disabled={busy || !key.trim()} onClick={() => void save()}>
            Save
          </button>
          <button className="btn btn-ghost" disabled={busy || !account?.configured} onClick={() => void test()}>
            Test
          </button>
          <button className="btn btn-ghost" disabled={busy || !account?.configured} onClick={() => void clear()}>
            Remove
          </button>
        </span>
      </div>
    </>
  )
}
