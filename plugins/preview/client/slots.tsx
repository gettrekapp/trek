// The preview plugin's worktree slots (hosted previews P3): the header chip, the sidebar badge and
// the hover card's row, from the store the Runtime fills. The Run menu's entry is panelEntry.ts's.
import type { PluginWorktree, WorktreeSlotProps } from '../../../src/shared/plugins/client.ts'
import { branchKey, chipView, hostOf, openUrl, safeUrl, type ChipView } from './model.ts'
import { usePreviewStore } from './store.ts'

function useBranch(worktree: PluginWorktree) {
  const key = worktree.branch ? branchKey(worktree.repoId, worktree.branch) : ''
  const record = usePreviewStore((s) => (key ? s.records[key] : undefined))
  const status = usePreviewStore((s) => (key ? s.statuses[key]?.status : undefined))
  const busy = usePreviewStore((s) => (key ? s.busy[key] : undefined))
  return { record, status, busy }
}

/** The header's chip, while the branch has a record: Live/Sleeping open the URL, the rest the panel. */
export function PreviewChip({ worktree, openPanel }: WorktreeSlotProps & { openPanel(): void }): React.JSX.Element | null {
  const { record, status, busy } = useBranch(worktree)
  if (!record) return null
  // Only an http(s) URL is opened; any other makes the click open the panel.
  const url = safeUrl(status?.url ?? record.url)
  // Before the first status: Sleeping with the record's URL (a click opens it, which wakes it).
  const view: ChipView | null =
    busy === 'deploy'
      ? chipView({ state: 'building' })
      : busy === 'delete'
        ? { label: 'Preview · Deleting…', tone: 'busy', click: 'panel' }
        : chipView({ state: status?.state ?? 'sleeping', url: url ?? undefined })
  if (!view) return null
  const title = view.click === 'open' && url ? `Open ${hostOf(url)}` : 'Open the Preview panel'
  const click = (): void => (view.click === 'open' && url ? openUrl(url) : openPanel())
  return (
    <span
      className={`chip chip-preview ${view.tone}`}
      title={title}
      role="button"
      tabIndex={0}
      onClick={click}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          click()
        }
      }}
    >
      {view.label}
    </span>
  )
}

/** The sidebar row's badge, while the branch has a record: a word whose colour is its state. */
export function PreviewBadge({ worktree }: WorktreeSlotProps): React.JSX.Element | null {
  const { record, status, busy } = useBranch(worktree)
  if (!record) return null
  const state = busy === 'delete' ? 'deleting' : busy ? 'building' : (status?.state ?? '')
  return (
    <span className={`mini-chip preview ${state}`} title={`Preview${state ? ` ${state}` : ''} — ${hostOf(record.url)}`}>
      preview
    </span>
  )
}

/** The hover card's Preview row: "live — x-abc.preview.dev". */
export function PreviewHoverRow({ worktree }: WorktreeSlotProps): React.JSX.Element | null {
  const { record, status, busy } = useBranch(worktree)
  if (!record) return null
  // Like the badge: this window's running action over the last status
  const state = busy === 'delete' ? 'deleting' : busy ? 'building' : (status?.state ?? 'unknown')
  return (
    <>
      <dt>Preview</dt>
      <dd>{`${state} — ${hostOf(record.url)}`}</dd>
    </>
  )
}
