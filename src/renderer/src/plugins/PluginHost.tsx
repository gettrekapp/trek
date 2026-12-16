// The project window's plugins (plugin system phase 1): each built-in plugin's Runtime and slot
// components, mounted where the window's server has the plugin and it is on for the project, each
// inside its host and an error boundary (a plugin that throws hides its own UI, not the window's).
import { Component, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { PluginHostContext, type ClientPlugin, type ClientPluginHost, type MultiSlotName, type PluginRepo, type PluginSlotProps } from '../../../shared/plugins/client.ts'
import { getBackend, subscribeBackend, type WindowBackend } from '../backend'
import { allBranchTickets, allWorktrees, GLOBAL_WORKTREE_ID, useAppStore } from '../store'
import { revealTerminal, terminalLabel } from '../terminals'
import { SettingNumber, SettingText } from '../components/SettingText'
import { PluginTerminal } from '../components/PluginTerminal'
import type { ProjectFile, WorktreeInstance } from '../../../shared/types'
import { closeHostStreams, closeInactiveStreams, createClientHost, PLUGIN_OFF_CLOSE, type HostDeps } from './host'
import { unavailableStream } from './pluginStream.ts'
import { cachedProjectSettings, cachedRepos } from './projectView'
import { clientPluginStatus, pluginActive, pluginRequired, type PluginStatus } from './presence'
import { isInstalledPlugin } from './installedFeatures'
import { subscribeWindowPlugins, windowClientPlugins } from './windowPlugins'
import { sessionsSource, type SessionsSource } from './sessions.ts'
import { consoleTab } from '../automationConsole'
import { activeSlotEntries } from './slots.ts'

export interface PluginEntry {
  plugin: ClientPlugin
  status: PluginStatus
  /** The server lists it as required (plugins A1b): its switch is locked on */
  required: boolean
  host: ClientPluginHost
  /** The React key of the plugin's components: its id and its backend's generation (an installed one's version and plugin object's number too) */
  key: string
  /** An installed feature plugin's (installable feature plugins 0b), not a built-in's */
  installed: boolean
}

/** One host per (backend, plugin id), so a component keeps its host across renders. */
const hosts = new WeakMap<WindowBackend, Map<string, ClientPluginHost>>()

/** Each backend's number, from a counter: a plugin component's key, so another backend remounts it. */
const generations = new WeakMap<WindowBackend, number>()
let nextGeneration = 0

function generationOf(backend: WindowBackend): number {
  let generation = generations.get(backend)
  if (generation === undefined) generations.set(backend, (generation = ++nextGeneration))
  return generation
}

let sessionView: SessionsSource | null = null
/** allWorktrees(project), kept while the project object is the same (a new array would defeat the view's memo) */
let worktreesOf: { project: ProjectFile | null; list: WorktreeInstance[] } = { project: null, list: [] }
const projectWorktrees = (project: ProjectFile | null): WorktreeInstance[] => {
  if (worktreesOf.project !== project) worktreesOf = { project, list: project ? allWorktrees(project) : [] }
  return worktreesOf.list
}
/** The window's session view, made on first use */
function windowSessions(): SessionsSource {
  if (!sessionView) {
    sessionView = sessionsSource(() => {
      const s = useAppStore.getState()
      return {
        worktrees: projectWorktrees(s.project),
        globalId: GLOBAL_WORKTREE_ID,
        terminals: s.terminals,
        terminalOrder: s.terminalOrder,
        decisions: s.decisions,
        activeWorktreeId: s.activeWorktreeId,
        activeTerminal: s.activeTerminal,
        globalPanelOpen: s.globalPanelOpen,
        consoleTab: consoleTab(s)
      }
    }, useAppStore.subscribe)
  }
  return sessionView
}

/** The window's repositories as each plugin sees them (plugins E3): the same array while nothing changed. */
const windowRepos = cachedRepos(() => {
  const state = useAppStore.getState()
  return { project: state.project, hostWorktrees: state.hostWorktrees, backend: getBackend() }
})

/** The window's project's values of each plugin's project settings (plugins A2) */
const windowProjectSettings = cachedProjectSettings(() => useAppStore.getState().project)

/** What every plugin host in this window is built with. */
const hostDeps = (): HostDeps => ({
  appSettings: window.api.appSettings,
  terminalLabel,
  currentBackend: getBackend,
  ticketIds: projectTicketIds,
  onTicketIdsChanged: (listener) => {
    let last = projectTicketIds().join('\n')
    return useAppStore.subscribe(() => {
      const now = projectTicketIds().join('\n')
      if (now === last) return
      last = now
      listener()
    })
  },
  sessions: () => windowSessions().sessions(),
  onSessionsChanged: (listener) => windowSessions().onChanged(listener),
  selectedTerminalId: () => windowSessions().selected(),
  focusSession: (terminalId) => {
    // Real sessions only: revealTerminal special-cases the bot's decision id and clears quiet state before its own check.
    if (Object.hasOwn(useAppStore.getState().terminals, terminalId)) revealTerminal(terminalId)
  },
  openPage: (pluginId, page) => {
    // Only a page the window shows for this server (V2Workspace mounts each by the same feature)
    const features = getBackend().features
    if (!(page === 'pluginSettings' ? features.settingsEdit : features[page])) return
    const store = useAppStore.getState()
    if (page === 'pluginSettings') store.showPluginSettings(pluginId)
    else store.openProjectPage(page)
  },
  repos: windowRepos,
  onReposChanged: (listener) => {
    const offStore = useAppStore.subscribe((state, previous) => {
      if (state.project !== previous.project || state.hostWorktrees !== previous.hostWorktrees) listener()
    })
    const offBackend = subscribeBackend(listener)
    return () => {
      offStore()
      offBackend()
    }
  },
  setRepoSettings: (pluginId, repoId, values, label) => useAppStore.getState().setPluginRepoSettings(pluginId, repoId, values, label),
  setBranchSettings: (pluginId, repoId, branch, values, label) => useAppStore.getState().setPluginBranchSettings(pluginId, repoId, branch, values, label),
  confirm: (prompt) => window.api.confirm(prompt),
  showError: (title, message) => window.api.showError(title, message),
  components: { SettingText, SettingNumber, Terminal: PluginTerminal },
  projectSettings: windowProjectSettings,
  onProjectSettingsChanged: (listener) =>
    useAppStore.subscribe((state, previous) => {
      if (state.project !== previous.project) listener()
    }),
  setProjectSetting: (key, value, label) => useAppStore.getState().setPluginSetting(key, value, label)
})

/**
 * Installed feature plugins' hosts, apart from the built-ins' (an installed plugin may carry any id),
 * by the plugin object: the loader makes one frozen copy per bundle and manifest, so a new bundle or
 * manifest gets a new host (and PluginRuntimes closes the old one's streams).
 */
const featureHosts = new WeakMap<WindowBackend, WeakMap<ClientPlugin, ClientPluginHost>>()

/** Each installed plugin object's number, from a counter: part of its components' key, so an update always remounts them. */
const featureNumbers = new WeakMap<ClientPlugin, number>()
let nextFeatureNumber = 0

function featureNumberOf(plugin: ClientPlugin): number {
  let n = featureNumbers.get(plugin)
  if (n === undefined) featureNumbers.set(plugin, (n = ++nextFeatureNumber))
  return n
}

function hostFor(backend: WindowBackend, plugin: ClientPlugin): ClientPluginHost {
  if (isInstalledPlugin(plugin)) {
    let byPlugin = featureHosts.get(backend)
    if (!byPlugin) featureHosts.set(backend, (byPlugin = new WeakMap()))
    let host = byPlugin.get(plugin)
    if (!host) {
      host = createClientHost(plugin.manifest, backend, hostDeps())
      byPlugin.set(plugin, host)
    }
    return host
  }
  let byId = hosts.get(backend)
  if (!byId) hosts.set(backend, (byId = new Map()))
  let host = byId.get(plugin.manifest.id)
  if (!host) {
    host = createClientHost(plugin.manifest, backend, hostDeps())
    byId.set(plugin.manifest.id, host)
  }
  return host
}

/** Themes' hosts, apart from the built-ins': an installed theme may carry any id. */
const themeHosts = new WeakMap<WindowBackend, Map<string, ClientPluginHost>>()

/** A theme's repos(): none, one array so it is a stable snapshot. */
const THEME_REPOS: readonly PluginRepo[] = []
/** A theme's projectSettings(): none, one object so it is a stable snapshot. */
const THEME_VALUES: Readonly<Record<string, string>> = Object.freeze({})

/**
 * The window's active theme as an entry for PluginScope (theme plugins). Its host has no server
 * half: `request` rejects, `onEvent` never fires and it publishes no ticket info; `prefs` works. It
 * sees no repositories, writes no settings and shows no dialogs (plugins E3).
 */
export function themeEntry(backend: WindowBackend, plugin: ClientPlugin): PluginEntry {
  let byId = themeHosts.get(backend)
  if (!byId) themeHosts.set(backend, (byId = new Map()))
  let host = byId.get(plugin.manifest.id)
  if (!host) {
    host = {
      ...createClientHost(plugin.manifest, backend, hostDeps()),
      request: () => Promise.reject(new Error('A theme has no server half to ask')),
      onEvent: () => () => {},
      openStream: () => unavailableStream('A theme has no server half to stream from'),
      setTicketInfo: () => {},
      repos: () => THEME_REPOS,
      onReposChanged: () => () => {},
      setRepoSettings: () => {},
      setBranchSettings: () => {},
      confirm: () => Promise.resolve(false),
      showError: () => Promise.resolve(),
      projectSettings: () => THEME_VALUES,
      onProjectSettingsChanged: () => () => {},
      setProjectSetting: () => {},
      agentModels: () => Promise.reject(new Error('A theme has no server half to ask'))
    }
    byId.set(plugin.manifest.id, host)
  }
  return { plugin, status: 'on', required: false, host, key: `theme:${plugin.manifest.id}:${generationOf(backend)}`, installed: false }
}

/** The window's project's linked ticket ids, once each, sorted. */
function projectTicketIds(): string[] {
  return [...new Set(allBranchTickets(useAppStore.getState().project))].sort()
}

/** The welcome as a stable value: re-read on every backend change (the welcome's arrival is one). */
export const welcomeKey = (): string => {
  const welcome = getBackend().plugins.welcome()
  return welcome ? JSON.stringify([welcome.plugins ?? null, welcome.capabilities ?? []]) : ''
}

/** A plugin's entry in the window: its status, host and key (an installed one's keyed by its plugin object's number too, so an update remounts it). */
function entryOf(plugin: ClientPlugin, backend: WindowBackend, welcome: ReturnType<WindowBackend['plugins']['welcome']>, settings: ProjectFile['plugins']): PluginEntry {
  const installed = isInstalledPlugin(plugin)
  return {
    plugin,
    status: clientPluginStatus(plugin, welcome, settings),
    required: installed ? false : pluginRequired(plugin.manifest, welcome),
    host: hostFor(backend, plugin),
    key: installed ? `feature:${plugin.manifest.id}:${plugin.manifest.version}:${featureNumberOf(plugin)}:${generationOf(backend)}` : `${plugin.manifest.id}:${generationOf(backend)}`,
    installed
  }
}

/** Every plugin of the window (the built-ins, then its loaded feature plugins; or `plugins`) with its status in this window and its host. */
export function usePluginEntries(given?: readonly ClientPlugin[]): PluginEntry[] {
  const windowPlugins = useSyncExternalStore(subscribeWindowPlugins, windowClientPlugins)
  const plugins = given ?? windowPlugins
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  const key = useSyncExternalStore(subscribeBackend, welcomeKey)
  const hasProject = useAppStore((s) => s.project !== null)
  const settings = useAppStore((s) => s.project?.plugins)
  return useMemo(() => {
    // Before the project's settings are in, its on/off is not known: nothing mounts yet.
    const welcome = backend.plugins.projectId && hasProject ? backend.plugins.welcome() : undefined
    return plugins.map((plugin) => entryOf(plugin, backend, welcome, settings))
    // `key` stands for the welcome, which the backend holds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, key, hasProject, settings, plugins])
}

/** The entries as the window has them now, outside React (the old-server teardown fallbacks, plugins E3). */
export function pluginEntriesNow(backend: WindowBackend = getBackend(), plugins: readonly ClientPlugin[] = windowClientPlugins()): PluginEntry[] {
  const state = useAppStore.getState()
  const welcome = backend.plugins.projectId && state.project ? backend.plugins.welcome() : undefined
  return plugins.map((plugin) => entryOf(plugin, backend, welcome, state.project?.plugins))
}

class PluginBoundary extends Component<{ id: string; fallback?: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  componentDidCatch(err: unknown): void {
    console.error(`[plugin ${this.props.id}] its UI failed and is hidden`, err)
  }
  render(): ReactNode {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children
  }
}

/** A plugin component inside its host and error boundary; `fallback` (null for none) replaces the installed plugin's Plugin error badge. */
export function PluginScope({ entry, fallback, children }: { entry: PluginEntry; fallback?: ReactNode; children: ReactNode }): React.JSX.Element {
  return (
    <PluginBoundary
      id={entry.plugin.manifest.id}
      fallback={
        fallback !== undefined
          ? fallback
          : // Only an installed plugin's failed slot says so; a built-in's hides silently.
            entry.installed ? (
              <span className="plugin-error" title="This plugin's UI failed. See the developer console.">
                Plugin error
              </span>
            ) : null
      }
    >
      <PluginHostContext.Provider value={entry.host}>{children}</PluginHostContext.Provider>
    </PluginBoundary>
  )
}

/** Each active plugin's Runtime, remounted when the window's backend changes (keyed on the backend, not its project id: another server with the same project id remounts too). */
export function PluginRuntimes(): React.JSX.Element {
  const entries = usePluginEntries()
  // A plugin turned off ends the streams it opened, each with a 4101 close its listeners hear.
  useEffect(() => closeInactiveStreams(entries), [entries])
  // A feature plugin removed (or replaced by another bundle or manifest, or no longer allowed) leaves the list
  // instead of turning off: its host's streams end the same way.
  const previous = useRef<readonly PluginEntry[]>([])
  useEffect(() => {
    const hostsNow = new Set(entries.map((e) => e.host))
    for (const e of previous.current) if (e.installed && !hostsNow.has(e.host)) closeHostStreams(e.host, PLUGIN_OFF_CLOSE)
    previous.current = entries
  }, [entries])
  return (
    <>
      {entries
        .filter((e) => pluginActive(e.status) && e.plugin.Runtime)
        .map((e) => {
          const Runtime = e.plugin.Runtime!
          return (
            // A failed Runtime has no place on screen: no Plugin error badge.
            <PluginScope key={e.key} entry={e} fallback={null}>
              <Runtime />
            </PluginScope>
          )
        })}
    </>
  )
}

type MultiSlot = MultiSlotName
/** `props` is required where the slot's props have required keys (terminalOverlay's terminalId) */
type SlotArgs<N extends MultiSlot> = { name: N } & ({} extends PluginSlotProps<N> ? { props?: PluginSlotProps<N> } : { props: PluginSlotProps<N> })

/** The active plugins' components for one slot, in built-in order. */
export function PluginSlot<N extends MultiSlot>({ name, props }: SlotArgs<N>): React.JSX.Element {
  const entries = usePluginEntries()
  return (
    <>
      {activeSlotEntries(entries, name).map((e) => {
        // The signature ties `props` to `name`; inside, a generic conditional type can't be spread.
        const Slot = e.plugin.slots![name]! as React.FC<object>
        return (
          <PluginScope key={e.key} entry={e}>
            <Slot {...((props ?? {}) as object)} />
          </PluginScope>
        )
      })}
    </>
  )
}
