import { useEffect, useState } from 'react'
import { GLOBAL_WORKTREE_ID, mergedWorktrees, selectedWorktreeInfo, useAppStore } from './store'
import { focusInGlobalPanel } from './terminals'
import { getBackend } from './backend'
import { StartScreen, type StartView } from './components/StartScreen'
import { ServerProjectWindow } from './v2/ServerProjectWindow'
import { requestSessionSelect, watchAttention } from './attentionSelect'
import { runningMoveDetail } from './v2/moveFlow'
import { PluginRuntimes, PluginSlot } from './plugins/PluginHost'
import { closePluginTab } from './plugins/pluginTabs'
import { rowPluginTabs } from './plugins/pluginTabIds.ts'
import { ThemeHost } from './plugins/ThemeHost'
import { InstalledFeaturesHost } from './plugins/InstalledFeaturesHost'
import { titleBarForeground } from '../../shared/appearance'
import { isDrawerTab } from './globalTabs'
import { consoleTab } from './automationConsole'
import { toggleSidebar } from './sidebarToggle'
import { UpdateIndicator } from './components/UpdateIndicator'

export default function App(): React.JSX.Element {
  const serverWindow = useAppStore((s) => s.serverWindow)
  /** The server project's name, reported by ServerProjectWindow. */
  const [serverTitle, setServerTitle] = useState<string | null>(null)
  /** False until main says what this window shows, so the start screen never flashes first. */
  const [booted, setBooted] = useState(false)
  /** The start screen's view, asked for by the menu (File → New Project…, Open on Server…) */
  const [startRequest, setStartRequest] = useState<{ view: StartView; n: number } | undefined>(undefined)
  const showStart = (view: StartView): void => setStartRequest((r) => ({ view, n: (r?.n ?? 0) + 1 }))
  // One-shot: once the window has a project, a later start screen (Pick another project) starts fresh.
  useEffect(() => {
    if (serverWindow) setStartRequest(undefined)
  }, [serverWindow])

  useEffect(() => {
    const unsubscribes = [
      // Sent only to an empty window: main opens a new one otherwise.
      window.api.onMenu('new-project', () => showStart('new')),
      window.api.onMenu('open-on-server', () => showStart('connect')),
      window.api.onMenu('toggle-sidebar', toggleSidebar),
      window.api.onMenu('new-terminal', () => {
        const state = useAppStore.getState()
        // A server window offline: its commands wait for the connection. A missing worktree runs nothing,
        // nor one on a worker server that is offline.
        if (!state.project || !state.selected || state.serverOffline) return
        const worktrees = mergedWorktrees(state.project, state.hostWorktrees)
        const selected = selectedWorktreeInfo(state.project, worktrees, state.selected, state.activeWorktreeId)
        if (!selected || selected.prunable || selected.workerOffline) return
        // By the row's id: a worker's row can share home's path
        void getBackend().sessions.start({ worktreeId: selected.worktreeId })
      }),
      window.api.onMenu('close-tab', () => {
        const state = useAppStore.getState()
        if (state.serverOffline) return
        if (focusInGlobalPanel()) {
          // A plugin's tab (a shell) shown over the sessions: it closes, never the session under it.
          const plugin = state.globalView !== 'bot' ? rowPluginTabs(GLOBAL_WORKTREE_ID).shown : null
          if (plugin && closePluginTab(plugin, GLOBAL_WORKTREE_ID)) return
          // On the Bot tab the active session is hidden, so there is no tab here to close;
          // nor when the active tab is a run tab (the drawer doesn't show those).
          const id = state.globalView !== 'bot' ? state.activeTerminal[GLOBAL_WORKTREE_ID] : undefined
          if (isDrawerTab(id, state.terminals)) void getBackend().sessions.close(id)
        } else if (document.activeElement?.closest('.automation-console')) {
          // The Automations page's run console: its run tab closes (the next run opens a new one).
          const id = consoleTab(state)
          if (id) void getBackend().sessions.close(id)
        } else if (state.activeWorktreeId) {
          const plugin = rowPluginTabs(state.activeWorktreeId).shown
          if (plugin && closePluginTab(plugin, state.activeWorktreeId)) return
          const id = state.activeTerminal[state.activeWorktreeId]
          // Not while the session's worker server is offline: home can't reach it to close it.
          if (id && state.terminals[id]?.workerOffline === undefined) void getBackend().sessions.close(id)
        }
      }),
      window.api.onMenu('toggle-global-panel', () => {
        const state = useAppStore.getState()
        if (state.project) state.setGlobalPanelOpen(!state.globalPanelOpen)
      }),
      // An import main opened here: only ever sent to an empty window.
      window.api.onShowServer((server) => {
        const state = useAppStore.getState()
        if (!state.project && !state.serverWindow) state.setServerWindow(server)
      }),
      // A server window has nothing to save, and its sessions run on the server: it closes at once,
      // unless it is relaying a worktree move (5d), which main asks the user about first.
      window.api.onWindowCloseRequest(() => {
        const move = runningMoveDetail()
        if (move) window.api.windowCloseBusy(move)
        else window.api.windowCloseReady()
      }),
      // Before takeInitialWindowState: main sends selects once the window is listening.
      watchAttention()
    ]
    return () => unsubscribes.forEach((u) => u())
  }, [])

  // After the listeners above: this also tells main the window can answer a close request.
  useEffect(() => {
    window.api
      .takeInitialWindowState()
      .then(async ({ menu, server, select, sidebarHidden }) => {
        // Main's record, not a toggle: nothing to send back.
        useAppStore.getState().setSidebarHidden(sidebarHidden)
        if (server) {
          useAppStore.getState().setServerWindow(server)
          // Asked for while this window was loading: shown once the project is in.
          if (select) requestSessionSelect(select)
          setBooted(true)
          return
        }
        if (menu === 'new-project') showStart('new')
        if (menu === 'open-on-server') showStart('connect')
        setBooted(true)
      })
      .catch(async (err) => {
        setBooted(true)
        await window.api.showError('Could not open project', String(err))
      })
  }, [])

  // The server project's appearance setting, once projected.
  const titleBarColor = useAppStore((s) => (s.serverWindow ? s.project?.titleBarColor : undefined))

  return (
    <div className="app">
      <header
        className={`title-bar ${titleBarColor ? `title-bar-${titleBarForeground(titleBarColor)}` : ''}`}
        style={titleBarColor ? { background: titleBarColor } : undefined}
      >
        <div className="title-side" />
        <span className="title-text">
          {serverWindow ? (serverTitle ?? 'Trek Dev') : 'Trek Dev'}
        </span>
        <div className="title-side title-side-end">
          <UpdateIndicator />
        </div>
      </header>
      {serverWindow ? (
        <ServerProjectWindow
          key={`${serverWindow.serverEntryId}:${serverWindow.projectId}`}
          serverEntryId={serverWindow.serverEntryId}
          projectId={serverWindow.projectId}
          onTitle={setServerTitle}
        />
      ) : booted ? (
        <StartScreen request={startRequest} />
      ) : null}
      <PluginRuntimes />
      <PluginSlot name="overlay" />
      <ThemeHost />
      <InstalledFeaturesHost />
    </div>
  )
}
