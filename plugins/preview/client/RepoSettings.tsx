// Settings → Preview (hosted previews P3): the repository's preview settings. Core shows the tab,
// its heading and the repository picker where the plugin is on; this is the rest.
import { useEffect, useState } from 'react'
import { usePluginHost, type PluginRepo } from '../../../src/shared/plugins/client.ts'
import type { PluginFieldValue } from '../../../src/shared/plugins/manifest.ts'
import { DEFAULT_SIZE, PREVIEW_SIZES } from '../shared/types.ts'
import { patched } from './model.ts'

const blankToUndefined = (v: string): string | undefined => (v.trim() === '' ? undefined : v.trim())

export function RepoSettings({ repo }: { repo: PluginRepo }): React.JSX.Element {
  const host = usePluginHost()
  const { SettingText } = host.components
  const s = repo.settings
  const text = (k: string): string => (typeof s[k] === 'string' ? (s[k] as string) : '')
  /** Why the last port entry wasn't saved */
  const [portError, setPortError] = useState<string | null>(null)
  useEffect(() => setPortError(null), [repo.id])
  const size = text('size') || DEFAULT_SIZE
  const sizes: readonly string[] = PREVIEW_SIZES
  // Built on what the window shows now (a pending edit included), so a second edit keeps the first.
  const update = (patch: Readonly<Record<string, PluginFieldValue | undefined>>): void => {
    const shown = host.repos().find((r) => r.id === repo.id) ?? repo
    host.setRepoSettings(repo.id, patched(shown.settings, patch))
  }
  return (
    <>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Compose files</span>
          <span className="settings-desc">
            Comma separated, relative to the worktree. Empty: docker-compose.yml, docker-compose.yaml, compose.yaml or compose.yml, the first that exists.
          </span>
        </span>
        <SettingText key={repo.id} className="settings-select" value={text('composeFiles')} placeholder="docker-compose.yml" onCommit={(v) => update({ composeFiles: blankToUndefined(v) })} />
      </div>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Public service</span>
          <span className="settings-desc">The compose service the preview URL reaches.</span>
        </span>
        <SettingText key={repo.id} className="settings-select" value={text('service')} placeholder="web" onCommit={(v) => update({ service: blankToUndefined(v) })} />
      </div>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Port</span>
          <span className="settings-desc">The port that service listens on inside its container (1–65535). Empty: not set.</span>
          {portError && <span className="settings-desc settings-warn">{portError}</span>}
        </span>
        <SettingText
          key={repo.id}
          className="settings-select"
          value={typeof s.port === 'number' ? String(s.port) : ''}
          placeholder="8080"
          onCommit={(raw) => {
            // Blank (or 0) unsets the port; anything no port can be is left as it was, and says so
            const t = raw.trim()
            const v = t === '' ? 0 : Number(t)
            if (v === 0) {
              setPortError(null)
              update({ port: undefined })
            } else if (Number.isInteger(v) && v >= 1 && v <= 65535) {
              setPortError(null)
              update({ port: v })
            } else setPortError(`${t} isn't a port: use a whole number from 1 to 65535.`)
          }}
        />
      </div>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Machine size</span>
          <span className="settings-desc">For new preview environments; an existing one keeps its size until deleted.</span>
        </span>
        <select
          className="settings-select"
          value={size}
          onChange={(e) => update({ size: e.target.value === DEFAULT_SIZE ? undefined : e.target.value })}
        >
          {/* A stored size this version doesn't know still shows as the choice */}
          {(sizes.includes(size) ? sizes : [...sizes, size]).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>
      <div className="settings-row preview-env-row">
        <span className="settings-label">
          <span className="settings-name">Environment</span>
          <span className="settings-desc">
            KEY=value lines for every branch (a branch&apos;s own lines, in its Preview panel, win). Sent to Trek Cloud as secrets; never in the snapshot.
          </span>
        </span>
        <SettingText
          key={repo.id}
          className="env-vars-editor preview-env-editor"
          value={text('env')}
          rows={6}
          spellCheck={false}
          placeholder="DATABASE_URL=postgres://…"
          onCommit={(v) => update({ env: v === '' ? undefined : v })}
        />
      </div>
    </>
  )
}
