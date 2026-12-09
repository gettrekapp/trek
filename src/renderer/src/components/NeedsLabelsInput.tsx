// Needs labels (server labels L): a chip input of label requirements with every server's labels as suggestions.
// Add worktree and the workflow editor's Create worktree use it.
import { useState } from 'react'
import { requirementsProblem, suggestLabels } from '../v2/serverLabelsUi'
import type { ServerLabels } from '../../../shared/serverLabels'

export function NeedsLabelsInput({ value, onChange, servers, disabled = false, listId }: {
  value: readonly string[]
  onChange(next: string[]): void
  /** Every server's labels (home's and each worker's), for the suggestions */
  servers: readonly (ServerLabels | undefined)[]
  disabled?: boolean
  /** The datalist's id: unique on the page */
  listId: string
}): React.JSX.Element {
  const [typed, setTyped] = useState('')
  const problem = typed.trim() !== '' ? requirementsProblem([typed.trim()]) : null
  return (
    <div className="create-requires">
      <span className="settings-desc">Needs labels</span>
      {value.map((r) => (
        <span key={r} className="server-label-chip custom">
          {r}
          <button type="button" aria-label={`Remove ${r}`} disabled={disabled} onClick={() => onChange(value.filter((x) => x !== r))}>
            ×
          </button>
        </span>
      ))}
      <input
        className="server-label-input"
        list={listId}
        value={typed}
        disabled={disabled}
        placeholder="e.g. macos, xcode>=27"
        aria-label="Needs labels"
        onChange={(e) => setTyped(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || typed.trim() === '') return
          e.preventDefault()
          const next = [...value, typed.trim().toLowerCase()]
          if (requirementsProblem(next) === null) {
            onChange([...new Set(next)])
            setTyped('')
          }
        }}
      />
      <datalist id={listId}>
        {suggestLabels(servers, value).map((sg) => (
          <option key={sg} value={sg} />
        ))}
      </datalist>
      {problem && <span className="settings-desc settings-warn">{problem}</span>}
    </div>
  )
}
