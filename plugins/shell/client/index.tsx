// The shell plugin's client half: "Terminal" in the + ▾ menus, its tabs and panes, and Settings → Terminals.
import { defineClientPlugin } from '../../../src/shared/plugins/client.ts'
import { SHELL_MANIFEST } from '../manifest.ts'
import './shell.css'
import { ShellPane } from './ShellPane.tsx'
import { ShellSettings } from './ShellSettings.tsx'
import { shellStore } from './store.ts'

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const shellClientPlugin = defineClientPlugin({
  manifest: SHELL_MANIFEST,
  slots: {
    sessionTabs: {
      menuItem: { label: 'Terminal', description: "A shell on the server, in this folder. Agents can't see it." },
      open: (host, worktreeId) => shellStore(host).open(worktreeId),
      tabs: (host, worktreeId) => shellStore(host).tabs(worktreeId),
      subscribe: (host, listener) => shellStore(host).subscribe(listener),
      rename: (host, key, title) => {
        shellStore(host)
          .rename(key, title)
          .catch((err: unknown) => void host.showError('Could not rename the terminal', message(err)))
      },
      close: (host, key) => {
        shellStore(host)
          .close(key)
          .catch((err: unknown) => void host.showError('Could not close the terminal', message(err)))
      },
      Pane: ShellPane
    },
    settings: ShellSettings
  }
})
