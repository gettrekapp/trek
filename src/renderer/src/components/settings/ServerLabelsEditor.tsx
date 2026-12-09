// One server's labels in Settings → Servers (server labels L): detected chips (muted), custom tags
// (× removes), + Tag (inline input), Re-detect.
import { useState } from 'react'
import { errorText } from '../../v2/errors'
import { labelChips, tagInputProblem } from '../../v2/serverLabelsUi'
import type { ServerLabels } from '../../../../shared/serverLabels.ts'

export interface ServerLabelsEditorProps {
  labels: ServerLabels | undefined
  /** Offline or read-only: chips only */
  editable: boolean
  /** Shown under the chips (read-only reason, or that tags are server-wide) */
  note?: string
  setTags: (tags: string[]) => Promise<ServerLabels>
  detect: () => Promise<ServerLabels>
  /** After a change this window made (home without workers re-reads) */
  onChanged?: (labels: ServerLabels) => void
}

export function ServerLabelsEditor({ labels, editable, note, setTags, detect, onChanged }: ServerLabelsEditorProps): React.JSX.Element {
  const [adding, setAdding] = useState(false)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState<'tags' | 'detect' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const custom = labels?.custom ?? []
  const problem = input.trim() === '' ? null : tagInputProblem(input, custom)

  const run = async (kind: 'tags' | 'detect', call: () => Promise<ServerLabels>): Promise<void> => {
    setBusy(kind)
    setError(null)
    try {
      // Not `onChanged?.(await call())`: without onChanged (a worker's row) that would skip the call itself.
      const next = await call()
      onChanged?.(next)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(null)
    }
  }
  const add = (): void => {
    if (problem || input.trim() === '') return
    const tag = input.trim().toLowerCase()
    setInput('')
    setAdding(false)
    void run('tags', () => setTags([...custom, tag]))
  }

  return (
    <div className="server-labels">
      <div className="server-label-chips" aria-label="Labels">
        {labelChips(labels).map((c) => (
          <span key={c.text} className={`server-label-chip ${c.kind}`}>
            {c.text}
            {c.kind === 'custom' && editable && (
              <button type="button" aria-label={`Remove ${c.text}`} disabled={busy !== null} onClick={() => void run('tags', () => setTags(custom.filter((t) => t !== c.text)))}>
                ×
              </button>
            )}
          </span>
        ))}
        {labels && labels.detected.length === 0 && custom.length === 0 && <span className="settings-desc">No labels yet</span>}
        {editable &&
          (adding ? (
            <input
              className="server-label-input"
              autoFocus
              value={input}
              placeholder="tag or name:version"
              aria-label="New tag"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') add()
                if (e.key === 'Escape') {
                  setAdding(false)
                  setInput('')
                }
              }}
              onBlur={() => input.trim() === '' && setAdding(false)}
            />
          ) : (
            <button type="button" className="server-label-chip add" disabled={busy !== null} onClick={() => setAdding(true)}>
              + Tag
            </button>
          ))}
        {editable && (
          <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => void run('detect', detect)}>
            {busy === 'detect' ? 'Detecting…' : 'Re-detect'}
          </button>
        )}
      </div>
      {problem && <div className="settings-desc settings-warn">{problem}</div>}
      {error && <div className="error">{error}</div>}
      {note && <div className="settings-desc">{note}</div>}
    </div>
  )
}
