// The Run menu's Preview entry (hosted previews P3): for any worktree on a branch while the plugin
// is on (a first deploy starts here), with a dot once the window knows the branch's state. Read
// while the window renders (no hooks); the slot's `subscribe` is the store's.
import type { ClientPluginHost, PluginPanelEntry, PluginWorktree } from '../../../src/shared/plugins/client.ts'
import { branchKey, panelDot } from './model.ts'
import { usePreviewStore } from './store.ts'

export function previewPanelEntry(_host: Pick<ClientPluginHost, 'repos'>, worktree: PluginWorktree): PluginPanelEntry | null {
  if (!worktree.branch) return null
  const dot = panelDot(usePreviewStore.getState().statuses[branchKey(worktree.repoId, worktree.branch)]?.status)
  return { label: 'Preview', title: 'Deploy this branch to Trek Cloud for a public URL', ...(dot ? { dot } : {}) }
}
