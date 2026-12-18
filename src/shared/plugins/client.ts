// The client half of a Trek plugin (plugin system phase 1): React components for named slots in a
// project window (the desktop's and the web client's), and the host API they reach the window's
// server and this app through. A plugin's client code imports only this contract and its own
// folder; never src/renderer (scripts/pluginBoundaries.test.mjs).
//
// This module is one shared instance at run time, like React: `PluginHostContext` works only if a
// plugin and the window import the same copy. An installed plugin gets it, and React, from the
// window (globalThis.__trekPlugin, set by the renderer's pluginGlobals.ts); it must never bundle
// its own.
import { createContext, useContext, useSyncExternalStore, type FC } from 'react'
import type { AgentModel } from './agents.ts'
import type { PluginHostCore, PluginRepo, PluginStream, PluginStreamClose, PluginWorktree } from './clientCore.ts'
import type { PluginManifest, PluginPrefValue, PluginSettingValues } from './manifest.ts'
import type { PrProvider } from './pullRequests.ts'
import type { TicketInfo, TicketProvider } from './tickets.ts'

export type { PluginPrefValue }
export type { PluginHostCore, PluginRepo, PluginStream, PluginStreamClose, PluginWorktree }

/** A Run-menu entry's dot (plugins E3): something runs, is stopped, or is busy */
export type PluginRunDot = 'running' | 'exited' | 'attention'

/** What a worktree's Run menu shows for a plugin's panel (plugins E3) */
export interface PluginPanelEntry {
  label: string
  title?: string
  /** No dot without one */
  dot?: PluginRunDot
}

/** Core's confirm dialog's question (plugins E3) */
export interface PluginConfirmPrompt {
  title: string
  message: string
  detail?: string
  confirmLabel: string
}

/** Core's Settings text field (plugins E3): a draft committed on blur (Enter for one line), a stale draft asked about */
export interface PluginSettingTextProps {
  value: string
  onCommit(value: string): void
  /** A textarea of this many rows; one line without it */
  rows?: number
  className?: string
  placeholder?: string
  title?: string
  spellCheck?: boolean
}

/** Core's Settings number field (plugins E3): committed on blur or Enter; a blank or non-positive entry commits `fallback` */
export interface PluginSettingNumberProps {
  value: number
  onCommit(value: number): void
  min?: number
  fallback: number
}

/** A session's status, as the window tracks it */
export type PluginSessionStatus = 'starting' | 'working' | 'attention' | 'done' | 'complete' | 'idle' | 'exited'

/** One of the window's project's sessions, as a plugin sees it (read-only) */
export interface PluginSession {
  terminalId: string
  /** The tab's title ("Review 2") */
  label: string
  /** The agent's id, one the server's plugins offer */
  provider: string
  status: PluginSessionStatus
  /** It asked the user to make a call (request_decision) and is waiting */
  decision: boolean
  /** null: a Global session */
  worktreeId: string | null
  worktreeName: string | null
  branch: string | null
  /** An automation's run tab (a Global session that runs the automation unattended; it shows on the Automations page) */
  automation: boolean
}

/** Core's terminal (shell terminals): an xterm attached to a pty the plugin's server half owns */
export interface PluginTerminalProps {
  /** Unique among this plugin's terminals in the window; core namespaces it */
  id: string
  /** The pty to show; null shows the last output and takes no keys */
  ptyId: string | null
  /** Shown now: fitted, sized and focused */
  visible: boolean
}

/** The window pages a plugin may open: its own settings (Settings → Plugins → it), or a project page */
export type PluginPage = 'pluginSettings' | 'automations' | 'workflows' | 'tasks'
export const PLUGIN_PAGES: readonly PluginPage[] = ['pluginSettings', 'automations', 'workflows', 'tasks']

/** The host API (the members without React are PluginHostCore's, clientCore.ts) */
export interface ClientPluginHost extends PluginHostCore {
  readonly id: string
  /**
   * `<id>.<event>` from the window's server; an event whose payload names another `projectId` is
   * not delivered. Returns the unsubscribe.
   */
  onEvent<T = unknown>(event: string, listener: (data: T) => void): () => void
  /**
   * The plugin's server-wide state changed (`plugins.changed`, or `integrations.changed` from an
   * older server), or may have while the window was offline (its connection came back up); returns
   * the unsubscribe
   */
  onChanged(listener: () => void): () => void
  /** Whether this host still serves the window (false once it moved to another server or project) */
  isCurrent(): boolean
  /** This app's preferences for the plugin, shared by its windows */
  readonly prefs: {
    load(): Promise<Record<string, PluginPrefValue>>
    /** Resolves the plugin's preferences after the change */
    set(key: string, value: PluginPrefValue | null): Promise<Record<string, PluginPrefValue>>
    /** A change made in any window; returns the unsubscribe */
    onChange(listener: (prefs: Record<string, PluginPrefValue>) => void): () => void
  }
  /** A session's label as the window shows it ("Claude 2", the worktree's name) */
  terminalLabel(terminalId: string): string
  /**
   * This plugin's looked-up tickets (phase 2), by ticket id: replaces what it published before. The
   * window's ticket chips show their status and title.
   */
  setTicketInfo(info: Readonly<Record<string, TicketInfo>>): void
  /** The ticket ids the window's project's branches link to, once each (phase 2) */
  ticketIds(): string[]
  /** Called when that set changes; returns the unsubscribe */
  onTicketIdsChanged(listener: () => void): () => void
  /** The project's sessions in the project's worktree order (worktrees, then Global); the same array until something changes */
  sessions(): readonly PluginSession[]
  /** Called when that list, a session's status or decision, or the selected session changes; returns the unsubscribe */
  onSessionsChanged(listener: () => void): () => void
  /** The session the window shows (the Global panel's while it is open), or null */
  selectedTerminalId(): string | null
  /** Shows that session: selects its worktree (or opens the Global panel) and its tab. Unknown ids do nothing. */
  focusSession(terminalId: string): void
  /** Opens a window page: this plugin's settings, or the project's Automations, Workflows or Tasks page. Unknown pages do nothing. */
  openPage(page: PluginPage): void
  /**
   * This plugin's settings for a repository (plugins E3): `values` replaces them ({} clears). Saved on
   * the server as a compare-and-set; repos() shows it at once, while it is pending.
   */
  setRepoSettings(repoId: string, values: PluginSettingValues): void
  /** This plugin's settings for a branch (plugins E3), as setRepoSettings */
  setBranchSettings(repoId: string, branch: string, values: PluginSettingValues): void
  /** Core's confirm dialog (plugins E3) */
  confirm(prompt: PluginConfirmPrompt): Promise<boolean>
  /** Core's error dialog (plugins E3) */
  showError(title: string, message: string): Promise<void>
  /** Core's Settings fields (plugins E3), and its terminal for a pty the plugin owns (shell terminals) */
  readonly components: { SettingText: FC<PluginSettingTextProps>; SettingNumber: FC<PluginSettingNumberProps>; Terminal: FC<PluginTerminalProps> }
  /**
   * The window's project's values of this plugin's `projectSettings` keys (plugins A2: the claude
   * plugin's claudePermissionMode), a pending edit of this window included; a key without a string
   * value is left out. The same object until the project changes.
   */
  projectSettings(): Readonly<Record<string, string>>
  /** Called when projectSettings() may have changed; returns the unsubscribe */
  onProjectSettingsChanged(listener: () => void): () => void
  /**
   * Sets one of this plugin's project settings ('' removes it): saved on the server as a
   * compare-and-set, shown at once while pending. A key its manifest doesn't declare is ignored.
   * `label` names the setting in a conflict or failure dialog (default: the plugin's name).
   */
  setProjectSetting(key: string, value: string, label?: string): void
  /**
   * An agent's models, asked on the window's server (`agents.models`, plugins A2): an endpoint's
   * (Local's) or the static list. Rejects on a server without `agentInfo`.
   */
  agentModels(agentId: string): Promise<AgentModel[]>
  /**
   * Dev only: undefined outside `npm run dev`. Opens this plugin's dev page `page`
   * (plugins/<id>/dev/<page>.html; a lowercase name) in a window of its own, or focuses it.
   */
  openDevPage?(page: string): void
}

export interface SessionIndicatorProps {
  terminalId: string
  /**
   * The tab's status as the window tracks it (null: not known yet). The tab can exist before, or
   * after, `sessions()` lists its session: draw from this then, so the tab is never blank.
   */
  status: PluginSessionStatus | null
  onToggleComplete?: () => void
}

/** A worktree slot's props (plugins E3) */
export interface WorktreeSlotProps {
  worktree: PluginWorktree
}

/** A worktree header chip's props (the worktreeChip slot) */
export interface WorktreeChipProps extends WorktreeSlotProps {
  /** Opens the plugin's worktreePanel */
  openPanel(): void
  /** Shows or hides the plugin's worktreeSide column (S1b-1) */
  toggleSide(): void
  sideOpen: boolean
  /** The pull request link the worktree's branch has, when it has one (its own PR chip shows it) */
  pullRequest?: string
  /**
   * Shows this pull request in the worktree's Pull request tab, or in the browser with `inBrowser` (Ctrl/⌘-click) or
   * where the window has no such tab (the web client, a link that isn't https). It doesn't link the PR to the branch.
   */
  openPullRequest(url: string, inBrowser?: boolean): void
}

/** A right-docked column beside a worktree's terminal, with a drag handle and a per-project width and collapse state (S1b-1) */
export interface WorktreeSideSlot {
  /** The column's title (its toggle's label) */
  title: string
  /** Initial width, px */
  defaultWidth: number
  /** Narrowest the drag handle allows, px */
  minWidth: number
  /** Widest the drag handle allows, px */
  maxWidth: number
  Component: FC<WorktreeSlotProps>
}

/** An entry in a worktree's Run menu and the panel it opens (plugins E3) */
export interface WorktreePanelSlot {
  /**
   * The entry for this worktree, or null to leave it out. Called while the window renders, so no
   * hooks: read the plugin's own state and host.repos(). `subscribe` says when the answer may change.
   */
  entry(host: ClientPluginHost, worktree: PluginWorktree): PluginPanelEntry | null
  /** Calls `listener` when the plugin's own state behind `entry` changes; returns the unsubscribe */
  subscribe(listener: () => void): () => void
  /** The panel, mounted while the entry shows; `visible` while it is the worktree's open panel */
  Component: FC<WorktreeSlotProps & { visible: boolean }>
}

/** One entry a plugin adds to a worktree's menus (the sidebar row's right-click menu and the header's ⋯) */
export interface PluginMenuItem {
  label: string
  title?: string
  disabled?: boolean
  run(): void
}

/** A plugin's entries in a worktree's menus (learn plugin). Called during render: no hooks. */
export interface WorktreeMenuSlot {
  /** Called during render, and often (each render of an open menu, each right-click): must be cheap; any setup must happen once. */
  items(host: ClientPluginHost, worktree: PluginWorktree): PluginMenuItem[]
  /** Re-reads `items` when the plugin's own state changes; returns the unsubscribe */
  subscribe(listener: () => void): () => void
}

/**
 * The old-server fallback (a server without `worktreeTeardown`, plugins E1): what the plugin tears
 * down itself before a worktree is deleted, promoted or moved, and whether it keeps a repository in
 * its project. Remove with the fallbacks.
 */
export interface LegacyTeardownSlot {
  /**
   * What it would tear down for the worktree now, from its own state: the move dialog's `label`, the
   * confirm's `notice`; null for nothing; undefined while it can't tell yet (its first read hasn't
   * come: the move dialog waits)
   */
  part(host: ClientPluginHost, worktree: PluginWorktree): { label: string; notice: string; running: boolean } | null | undefined
  /** Tears it down: a warning to show instead of a rejection */
  run(host: ClientPluginHost, worktree: PluginWorktree): Promise<string | undefined>
  /** Why the repository can't leave its project now, or null */
  repoRemoveBlock(host: ClientPluginHost, repo: PluginRepo): string | null
  /** Calls `listener` when the plugin's own state behind `part` and `repoRemoveBlock` changes; returns the unsubscribe */
  subscribe(listener: () => void): () => void
}

/** A plugin's tab in a worktree's or the Global panel's tab row (shell terminals) */
export interface PluginTab {
  /** Unique among this plugin's tabs */
  key: string
  title: string
  /** One or two characters before the title */
  glyph?: string
  /** Drawn like an exited session's tab */
  exited?: boolean
}

/** Tabs beside the agent sessions (shell terminals), and an item in the + ▾ menu that opens one */
export interface SessionTabsSlot {
  /** The + ▾ menu's item */
  menuItem: { label: string; description: string }
  /** Opens a tab there (null: the Global panel); resolves with its key, which core selects. A rejection is shown in an error dialog. */
  open(host: ClientPluginHost, worktreeId: string | null): Promise<string>
  /**
   * Its tabs there now (null: the Global panel), in order; the same array until they change. Called
   * while the window renders: no hooks, no requests. One that throws is logged and shows no tabs.
   */
  tabs(host: ClientPluginHost, worktreeId: string | null): readonly PluginTab[]
  /** Calls `listener` when tabs() may answer differently; returns the unsubscribe */
  subscribe(host: ClientPluginHost, listener: () => void): () => void
  rename(host: ClientPluginHost, key: string, title: string): void
  close(host: ClientPluginHost, key: string): void
  /** The tab's pane: mounted while the tab exists, `visible` while it is the one shown */
  Pane: FC<{ tabKey: string; visible: boolean }>
}

export interface ClientPlugin {
  manifest: PluginManifest
  /** A ticket tracker (phase 2): the window's ticket chips and link dialog go through it where the plugin is on */
  ticketProvider?: TicketProvider
  /** A pull request host (plugins P3): the window's PR chips and dialogs go through it where the plugin is on */
  prProvider?: PrProvider
  /** Mounted once per project window while the server has the plugin and it is on for the project */
  Runtime?: FC
  slots?: {
    /** A Settings section, after the Plugins list */
    settings?: FC
    /** In the sidebar's top bar, beside the worktree filter (the voice plugin's Active/Busy) */
    sidebarToolbar?: FC
    /** Over the window (a floating bubble) */
    overlay?: FC
    /**
     * On each session tab (a worktree's and the Global panel's), in place of the core status badge.
     * Only the first active plugin that fills it is used. `onToggleComplete`: the badge's
     * mark-complete click (absent while offline).
     */
    sessionIndicator?: FC<SessionIndicatorProps>
    /** In each terminal pane's corner; the wrapper takes no clicks and dims while the user types or scrolls back. No built-in plugin fills it now (campsite moved to terminalBarEnd). */
    terminalOverlay?: FC<{ terminalId: string }>
    /**
     * At the right end of each terminal's quick button row, before the queue chip. Its wrapper is
     * 24 px tall, bottom-aligned, under 8 px of row padding: taller content rises into that padding
     * and the row keeps its height. The wrapper (`.quick-bar-end`) shrinks before the buttons do, to
     * nothing unless the plugin's CSS gives it a floor (`.quick-bar-end:has(> .its-root) { min-width }`);
     * what no longer fits is cut from the left.
     */
    terminalBarEnd?: FC<{ terminalId: string }>
    /** A strip along the bottom of the project window, above the Global bar; the plugin sets its height */
    bottomBar?: FC
    /** An entry in a worktree's Run menu, between Docker and Stack, and the panel it opens (plugins E3) */
    worktreePanel?: WorktreePanelSlot
    /** Entries in the worktree's menus, after core's (learn plugin) */
    worktreeMenu?: WorktreeMenuSlot
    /** In a worktree's header, after its git chip (plugins E3); `openPanel` opens the plugin's worktreePanel */
    worktreeChip?: FC<WorktreeChipProps>
    /** A column beside the worktree's terminal; the chip's `toggleSide` and `sideOpen` show and hide it (S1b-1) */
    worktreeSide?: WorktreeSideSlot
    /** On a worktree's sidebar row, after its PR (plugins E3) */
    sidebarBadge?: FC<WorktreeSlotProps>
    /** `<dt>`/`<dd>` pairs in a worktree's hover card, after Git (plugins E3) */
    hoverRow?: FC<WorktreeSlotProps>
    /** A Settings tab, before Plugins, for the repository chosen there (plugins E3): core shows `title` and the repository picker */
    repoSettings?: { title: string; Component: FC<{ repo: PluginRepo }> }
    /** Tabs in the worktree and Global tab rows and a + ▾ item that opens one (shell terminals) */
    sessionTabs?: SessionTabsSlot
  }
  /** The old-server fallback's teardown (plugins E3; LegacyTeardownSlot) */
  legacyTeardown?: LegacyTeardownSlot
  /**
   * A theme plugin's look (theme plugins; `manifest.type: 'theme'`), applied while it is the
   * window's active theme. Of a theme, the window mounts `Runtime` and the `overlay` slot only.
   */
  theme?: {
    /** CSS injected after the app's stylesheet. `<html data-theme="<id>">` is set, to scope rules by. */
    styles?: string
  }
}

export type PluginSlotName = keyof NonNullable<ClientPlugin['slots']>

/** A slot's props (`{}` for the slots that take none) */
export type PluginSlotProps<N extends PluginSlotName> = NonNullable<ClientPlugin['slots']>[N] extends FC<infer P> | undefined ? P : never

/** The slots PluginSlot mounts, each active plugin's component (the others have mounts of their own) */
export type MultiSlotName = 'sidebarToolbar' | 'overlay' | 'terminalOverlay' | 'terminalBarEnd' | 'bottomBar'

/** Types a plugin's client half. */
export const defineClientPlugin = (plugin: ClientPlugin): ClientPlugin => plugin

/** Provided by the window around each of a plugin's components (the renderer's PluginHostProvider). */
export const PluginHostContext = createContext<ClientPluginHost | null>(null)

/** The host of the plugin whose component this is. */
export function usePluginHost(): ClientPluginHost {
  const host = useContext(PluginHostContext)
  if (!host) throw new Error('usePluginHost() outside a plugin component')
  return host
}

/** The host's repos(), kept current (plugins E3). */
export function usePluginRepos(): readonly PluginRepo[] {
  const host = usePluginHost()
  return useSyncExternalStore(host.onReposChanged, host.repos)
}

/** The host's projectSettings(), kept current (plugins A2). */
export function useProjectSettings(): Readonly<Record<string, string>> {
  const host = usePluginHost()
  return useSyncExternalStore(host.onProjectSettingsChanged, host.projectSettings)
}
