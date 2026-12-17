// The preview plugin's client half (hosted previews P3): the Preview panel in a worktree's Run menu,
// its header chip, sidebar badge and hover row, Settings → Preview for the repository, the Trek
// Cloud account section, and the Runtime that keeps them current.
import { defineClientPlugin } from '../../../src/shared/plugins/client.ts'
import { PREVIEW_MANIFEST } from '../manifest.ts'
import { AccountSettings } from './AccountSettings.tsx'
import { previewPanelEntry } from './panelEntry.ts'
import { PreviewPanel } from './PreviewPanel.tsx'
import { RepoSettings } from './RepoSettings.tsx'
import { PreviewRuntime } from './Runtime.tsx'
import { PreviewBadge, PreviewChip, PreviewHoverRow } from './slots.tsx'
import { usePreviewStore } from './store.ts'
import './preview.css'

export const previewClientPlugin = defineClientPlugin({
  manifest: PREVIEW_MANIFEST,
  Runtime: PreviewRuntime,
  slots: {
    worktreePanel: {
      entry: previewPanelEntry,
      subscribe: (listener) => usePreviewStore.subscribe(() => listener()),
      Component: PreviewPanel
    },
    worktreeChip: PreviewChip,
    sidebarBadge: PreviewBadge,
    hoverRow: PreviewHoverRow,
    repoSettings: { title: 'Preview', Component: RepoSettings },
    settings: AccountSettings
  }
})
