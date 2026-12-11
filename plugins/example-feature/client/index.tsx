// The example feature plugin's client half: a worktree chip that asks the server half for the
// project's greeting, and a settings page that edits the greeting and the secret.
import { useEffect, useState } from 'react'
import { defineClientPlugin, usePluginHost, useProjectSettings } from '@gettrek/plugin-sdk/client'
import { manifest } from '../manifest.ts'

interface Greet {
  greeting: string
  secretSet: boolean
}

/** Asks `example-feature.greet` for the window's project, again whenever its greeting changes. */
function useGreet(): Greet | null | 'failed' {
  const host = usePluginHost()
  const settings = useProjectSettings()
  const [answer, setAnswer] = useState<Greet | null | 'failed'>(null)
  useEffect(() => {
    let live = true
    host.request<Greet>('greet', { projectId: host.projectId }).then(
      (r) => live && setAnswer(r),
      () => live && setAnswer('failed')
    )
    return () => {
      live = false
    }
  }, [host, settings.exampleFeatureGreeting])
  return answer
}

function Chip(): React.JSX.Element {
  const answer = useGreet()
  const text = answer === null ? '…' : answer === 'failed' ? '(no answer)' : answer.greeting
  return (
    <span className="example-feature-chip" title="Example feature">
      {text}
    </span>
  )
}

function Settings(): React.JSX.Element {
  const host = usePluginHost()
  const settings = useProjectSettings()
  const answer = useGreet()
  const [secretSet, setSecretSet] = useState<boolean | null>(null)
  useEffect(() => {
    if (answer && answer !== 'failed') setSecretSet(answer.secretSet)
  }, [answer])
  const { SettingText } = host.components
  const saveSecret = (value: string): void => {
    host.request<{ secretSet: boolean }>('setSecret', { value }).then(
      (r) => setSecretSet(r.secretSet),
      (err: unknown) => void host.showError('Example feature', err instanceof Error ? err.message : String(err))
    )
  }
  return (
    <div className="example-feature-settings">
      <label>
        Greeting for this project
        <SettingText
          value={settings.exampleFeatureGreeting ?? ''}
          onCommit={(v) => host.setProjectSetting('exampleFeatureGreeting', v.trim(), 'Greeting')}
          placeholder="Hello from the example feature"
        />
      </label>
      <label>
        Secret: {secretSet === null ? '…' : secretSet ? 'set' : 'not set'}
        {/* Never shown back: the field empties once the value is sent */}
        <SettingText value="" onCommit={saveSecret} placeholder="A value kept on the server" />
      </label>
      {secretSet && (
        <button type="button" onClick={() => saveSecret('')}>
          Clear secret
        </button>
      )}
    </div>
  )
}

export default defineClientPlugin({ manifest, slots: { worktreeChip: Chip, settings: Settings } })
