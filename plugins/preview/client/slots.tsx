// The preview plugin's worktree slots (hosted previews P3): the header chip, the sidebar badge and
// the hover card's row, from the store the Runtime fills. The Run menu's entry is panelEntry.ts's.
import type { PluginWorktree, WorktreeSlotProps } from '../../../src/shared/plugins/client.ts'
import { branchKey, chipView, hostOf, type ChipView } from './model.ts'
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
  const url = status?.url ?? record.url
  // Before the first status: Sleeping with the record's URL (a click opens it, which wakes it).
  const view: ChipView | null =
    busy === 'deploy'
      ? chipView({ state: 'building' })
      : busy === 'delete'
        ? { label: 'Preview · Deleting…', tone: 'busy', click: 'panel' }
        : chipView({ state: status?.state ?? 'sleeping', url })
  if (!view) return null
  const title = view.click === 'open' ? `Open ${hostOf(url)}` : 'Open the Preview panel'
  return (
    <span className={`chip chip-preview ${view.tone}`} title={title} onClick={() => (view.click === 'open' ? window.open(url) : openPanel())}>
      {view.label}
    </span>
  )
}

/** The sidebar row's badge, while the branch has a record: a word whose colour is its state. */
export function PreviewBadge({ worktree }: WorktreeSlotProps): React.JSX.Element | null {
  const { record, status, busy } = useBranch(worktree)
  if (!record) return null
  const state = busy ? 'building' : (status?.state ?? '')
  return (
    <span className={`mini-chip preview ${state}`} title={`Preview${state ? ` ${state}` : ''} — ${hostOf(record.url)}`}>
      preview
    </span>
  )
}

/** The hover card's Preview row: "live — x-abc.preview.dev". */
export function PreviewHoverRow({ worktree }: WorktreeSlotProps): React.JSX.Element | null {
  const { record, status } = useBranch(worktree)
  if (!record) return null
  return (
    <>
      <dt>Preview</dt>
      <dd>{`${status?.state ?? 'unknown'} — ${hostOf(record.url)}`}</dd>
    </>
  )
}
