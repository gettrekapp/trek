// Settings → Terminals: the shell this project's terminals run (the shellPath project setting).
import { usePluginHost, useProjectSettings } from '../../../src/shared/plugins/client.ts'

export function ShellSettings(): React.JSX.Element {
  const host = usePluginHost()
  const values = useProjectSettings()
  const SettingText = host.components.SettingText
  return (
    <>
      <h3>Terminals</h3>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Shell for this project</span>
          <span className="settings-desc">
            The program a new terminal runs on the server, as a path. Empty: the server user&apos;s default ($SHELL;
            PowerShell on Windows). A new shell uses the change; open ones keep theirs. Agents can&apos;t see or use
            these terminals.
          </span>
        </span>
        <SettingText
          className="settings-select"
          value={values.shellPath ?? ''}
          placeholder="Server user's default"
          spellCheck={false}
          onCommit={(value) => host.setProjectSetting('shellPath', value.trim(), 'Terminal shell')}
        />
      </div>
    </>
  )
}
