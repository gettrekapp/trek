// The example feature plugin's client half: a worktree chip with the project's greeting and the
// server half's answer, and a settings page for the greeting and the secret.
import { useEffect, useState } from 'react'
import { defineClientPlugin, usePluginHost, useProjectSettings } from '@gettrek/plugin-sdk/client'
import { manifest } from '../manifest.ts'
import { requestGreet, type Greet } from './greet.ts'

const DEFAULT_GREETING = 'Hello from the example feature'

/** greet's answer (null while asking): asked again when the plugin's state changes on the server (host.changed()). */
function useGreet(): Greet | null | 'failed' {
  const host = usePluginHost()
  const [answer, setAnswer] = useState<Greet | null | 'failed'>(null)
  useEffect(() => {
    let live = true
    const ask = (): void => {
      requestGreet(host).then(
        (r) => live && setAnswer(r),
        () => live && setAnswer('failed')
      )
    }
    ask()
    const off = host.onChanged(ask)
    return () => {
      live = false
      off()
    }
  }, [host])
  return answer
}

/**
 * The greeting comes from the window's project settings, so an edit shows at once (the server's
 * copy lags while the save is pending); the server's answer shows as the chip's state.
 */
function Chip(): React.JSX.Element {
  const settings = useProjectSettings()
  const answer = useGreet()
  const state = answer === null ? 'asking' : answer === 'failed' ? 'failed' : 'answered'
  return (
    <span className="example-feature-chip" data-server={state} title={`Example feature (server: ${state})`}>
      {settings.exampleFeatureGreeting || DEFAULT_GREETING}
      {state === 'failed' ? ' (no answer)' : ''}
    </span>
  )
}

function Settings(): React.JSX.Element {
  const host = usePluginHost()
  const settings = useProjectSettings()
  const answer = useGreet()
  const { SettingText } = host.components
  // The secret is typed here and sent on Save only; it is never shown back.
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const send = async (method: 'setSecret' | 'clearSecret', params?: Record<string, unknown>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await host.request(method, params)
      setDraft('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  // 'failed': greet failed; secretSet null: the server couldn't read its secrets
  const secretSet = answer === null || answer === 'failed' ? null : answer.secretSet
  const secretLabel = answer === null ? '…' : secretSet === null ? 'unknown' : secretSet ? 'set' : 'not set'
  return (
    <div className="example-feature-settings">
      <label>
        Greeting for this project
        <SettingText
          value={settings.exampleFeatureGreeting ?? ''}
          onCommit={(v) => host.setProjectSetting('exampleFeatureGreeting', v.trim(), 'Greeting')}
          placeholder={DEFAULT_GREETING}
        />
      </label>
      <p>Secret: {secretLabel}</p>
      <input type="password" value={draft} placeholder="A value kept on the server" onChange={(e) => setDraft(e.target.value)} />
      <button type="button" disabled={busy || !draft.trim()} onClick={() => void send('setSecret', { value: draft })}>
        Save secret
      </button>
      {secretSet && (
        <button type="button" disabled={busy} onClick={() => void send('clearSecret')}>
          Clear secret
        </button>
      )}
      {error && <p className="example-feature-error">{error}</p>}
    </div>
  )
}

export default defineClientPlugin({ manifest, slots: { worktreeChip: Chip, settings: Settings } })
