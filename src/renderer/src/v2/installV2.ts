// Puts a window into server-project mode and takes it out again. windowKind.ts
// calls it whenever `serverWindow` changes, inside the same `set`, so the
// backend, the store's project setters and the projected slice always change
// together: a window that goes back to the start screen never keeps this
// project's setters on the idle backend, nor a projected project.
import { useAppStore } from '../store'
import { setProjectSetters } from '../projectSetters'
import { disposeV2Terminals, focusTerminal, terminalSize } from '../terminals'
import { removalBlock } from '../repoRemoval'
import { createWorktreeTeardown } from '../worktreeTeardown'
import { legacyParts, runLegacyParts } from '../plugins/legacyTeardown'
import { windowEventSubscriber } from './windowEvents'
import { createV2Backend, type V2Request, type V2RequestWithRev } from './backendV2'
import { v2SetterOverrides } from './setterOverrides'
import { applyV2Project, clearV2Projection, setV2ProjectionOptions, setV2ProjectOverlay, v2Ids } from './applyProjection'
import { CLIENT_NAME, CLIENT_VERSION, registeredServerEntry } from './serverClients'
import { cancelRepoPath, requestRepoPath } from './repoPathPrompt'
import { cancelTeardown, requestTeardown } from './teardownPrompt'
import { editReporter, errorCode, errorText } from './errors'
import { requestSessionSelect } from '../attentionSelect'
import { agentsRetryDelay, agentsStale, pluginProjectKeys, windowAgentsKey } from './sessionChoices'
import { openPluginStream } from '../plugins/pluginStream.ts'
import { BUILTIN_CLIENT_PLUGINS } from '../../../../plugins/builtin.client.ts'
import { createNoteDrafts, setV2NoteDrafts } from './noteDrafts'
import { createSettingsWriter, type ConflictChoice } from './settingsWriter'
import { v2SettingsOverrides, type SettingsRequests } from './settingsOverrides'
import { ClientError } from '../../../shared/client/index.ts'
import { isLocalEntryId } from '../../../shared/appServerRules'
import { CAPABILITY } from '../../../shared/protocolV2.ts'
import { createProjectionWaits, PROJECTION_WAIT_MS } from './projectionWaits'
import { INSTALL_PATCH, LEAVE_PATCH } from './windowState'
import { subscribeBackend, type WindowBackend } from '../backend'
import { LEGACY_ENV_PLUGIN } from '../../../shared/legacyEnvFields.ts'
import type { AppState } from '../store'
import type { Project } from '../../../shared/model/types'

/** The built-in agent plugins' project setting keys, from each manifest's own `projectSettings` (plugins A2) */
const PLUGIN_PROJECT_KEYS = pluginProjectKeys(BUILTIN_CLIENT_PLUGINS)

export interface V2Window {
  entryId: string
  projectId: string
  backend: WindowBackend
  /** Back to no project: terminals, ids, the projected slice and the project setters go. */
  leave(): void
}

export function installV2Window(entryId: string, projectId: string): V2Window {
  /** Set by `leave()`: whatever starts afterwards (a chained second request, a new wait) stops at once. */
  let left = false
  /** The backend's `onLeave`: run by `leave()` while requests still go out */
  const leaveHooks: (() => void)[] = []
  // Never connects: ServerProjectWindow does, once it knows the entry still exists.
  const registered = () => registeredServerEntry(entryId)
  /**
   * The waits still open; `leave()` ends them, so a create or a start in
   * flight never checks the next window's store (another project, or a legacy
   * one) for its result.
   */
  const { whenProjected, waits, cancelAll } = createProjectionWaits({
    mirror: () => registered()?.mirror,
    left: () => left,
    subscribe: (listener) => useAppStore.subscribe(listener),
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)
  })

  const request: V2Request = (method, params, options) => {
    const server = left ? undefined : registered()
    if (!server) return Promise.reject(new ClientError('NOT_CONNECTED', 'not connected to the server'))
    return server.connection.request(method, params, options)
  }
  const requestWithRev: V2RequestWithRev = (method, params) => {
    const server = left ? undefined : registered()
    if (!server) return Promise.reject(new ClientError('NOT_CONNECTED', 'not connected to the server'))
    return server.connection.requestWithRev(method, params)
  }

  /** The path the server registered, from its `server` topic (the mirror already follows it). */
  const registeredRepoPath = (repoId: string): Promise<string | null> => {
    const server = left ? undefined : registered()
    if (!server) return Promise.resolve(null)
    return new Promise((resolve) => {
      let settled = false
      let off: (() => void) | null = null
      const done = (path: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        off?.()
        waits.delete(cancel)
        resolve(path)
      }
      // `leave()` ends it like the projection waits.
      const cancel = (): void => done(null)
      waits.add(cancel)
      const timer = setTimeout(cancel, PROJECTION_WAIT_MS)
      off = server.mirror.subscribe('server', (update) => {
        if ('error' in update) return
        const repo = update.snapshot.repos.find((r) => r.id === repoId)
        if (repo) done(repo.path)
      })
      if (settled) off()
    })
  }

  // While the link is down every request fails NOT_CONNECTED, and the commands are disabled: no dialog for that.
  // The backend's fire-and-forget methods and the setter overrides share it.
  // Once the window left the project, nothing this backend still has in flight shows a dialog.
  const showError = (title: string, message: string): Promise<void> =>
    left ? Promise.resolve() : window.api.showError(title, message)
  const report = (title: string, err: unknown): void => {
    if (errorCode(err) !== 'NOT_CONNECTED') void showError(title, errorText(err))
  }
  // An edit the link dropped under says so (Notes for 3c-3 #13); one dialog at a time.
  const reportEdit = editReporter(showError, report)

  // The delete's teardown on a server without worktreeTeardown: the plugins' parts (their
  // legacyTeardown) and the dialogs (none once the window left); each step's server calls go
  // through the backend doing the remove.
  const teardown = createWorktreeTeardown({
    pluginPart: (owner, info) => {
      const parts = left ? [] : legacyParts(info, owner)
      return parts.length > 0 ? { notice: parts.map((p) => p.notice).join(' ') } : undefined
    },
    destroyPluginPart: (owner, info) => runLegacyParts(info, owner),
    showError,
    confirm: (prompt) => (left ? Promise.resolve(false) : window.api.confirm(prompt)),
    confirmWithCheckbox: (options) =>
      left ? Promise.resolve({ confirmed: false, checked: false }) : window.api.confirmWithCheckbox(options),
    // A box per item, in the window (plugins E3): V2Workspace's TeardownPrompt, on the desktop and the web alike.
    confirmTeardown: (prompt, items, unplanned) => (left ? Promise.resolve({ confirmed: false, teardown: [] }) : requestTeardown(prompt, items, unplanned))
  })

  const backend = createV2Backend({
    projectId,
    request,
    requestWithRev,
    capabilities: () => registered()?.connection.welcome?.capabilities,
    welcomePlugins: () => registered()?.connection.welcome?.plugins,
    welcomeServerName: () => registered()?.connection.welcome?.serverName,
    localEntry: isLocalEntryId(entryId),
    onEvent: windowEventSubscriber(() => registered()?.connection, () => left),
    ids: v2Ids,
    state: () => useAppStore.getState(),
    whenProjected,
    termSize: terminalSize,
    focus: focusTerminal,
    setActiveTerminal: (worktreeId, terminalId) => useAppStore.getState().setActiveTerminal(worktreeId, terminalId),
    confirm: (prompt) => (left ? Promise.resolve(false) : window.api.confirm(prompt)),
    showError,
    // With a folder browser when the server can list its folders (`listDirs`).
    promptRepoPath: () =>
      requestRepoPath(
        registered()?.connection.welcome?.capabilities.includes(CAPABILITY.listDirs)
          ? (path) => request('server.listDirs', path === undefined ? {} : { path })
          : undefined
      ),
    registeredRepoPath,
    removalBlock,
    teardown,
    report,
    reportEdit,
    left: () => left,
    // A native confirm, or the window's own teardown confirm (plugins E3).
    closeDialog: (dialogId) => {
      cancelTeardown(dialogId)
      void window.api.cancelDialog(dialogId).catch(() => {})
    },
    onConnected: (listener) => {
      const connection = left ? undefined : registered()?.connection
      if (!connection) return () => {}
      return connection.on('status', (change) => {
        if (!left && change.status === 'connected') listener()
      })
    },
    onLeave: (run) => void leaveHooks.push(run),
    onStateChange: (listener) => useAppStore.subscribe(listener),
    onWindowFocus: (listener) => {
      window.addEventListener('focus', listener)
      return () => window.removeEventListener('focus', listener)
    },
    windowFocused: () => document.hasFocus(),
    selectSession: requestSessionSelect,
    log: (message, err) => console.error(`[server window] ${message}`, err ?? ''),
    // Main (desktop) or the page (web) opens the socket on this entry; the hello's token stays '' either way.
    openStream: (pluginId, name, query) =>
      openPluginStream({ transport: window.api.v2Stream, serverEntryId: entryId, pluginId, name, query, client: CLIENT_NAME, clientVersion: CLIENT_VERSION })
  })

  // Settings edits: one compare-and-set per field, shown as pending (the overlay) until the
  // mirror holds the server's answer; a CONFLICT asks Reload or Keep Mine (settingsWriter.ts).
  const topic = `project:${projectId}` as const
  const mirrorProject = (): Project | undefined => (left ? undefined : registered()?.mirror.get(topic)?.snapshot)
  // Each resolves once the mirror holds its rev, or once that wait ends without it (a timeout, the
  // connection closed, `leave()`): the request already succeeded, so the server has the value. The
  // writer then drops the pending edit, and the field may show the mirror's older value for a
  // moment, until the mirror catches up (its next patch, or the snapshot after a reconnect).
  // Nothing is sent or lost meanwhile, but a text field focused during that flash takes the older
  // value as its base, or sees it replace its base: a changed draft committed then reads as stale
  // and asks Reload or Keep Mine (the writer skips the dialog if, by the time it would show, the
  // mirror already holds the draft). After `leave()`, `left` stops the re-projection too.
  const settingsRequests: SettingsRequests = {
    updateSettings: async (settings, expected) => {
      const { rev } = await requestWithRev('project.updateSettings', { projectId, settings, expected })
      if (rev) await whenProjected(() => true, rev)
    },
    rename: async (name, expected) => {
      const { rev } = await requestWithRev('project.rename', { projectId, name, expected })
      if (rev) await whenProjected(() => true, rev)
    },
    setLinkedDirs: async (repoId, linkedDirs, expected) => {
      const { rev } = await requestWithRev('repo.update', { projectId, repoId, linkedDirs, expected: { linkedDirs: expected } })
      if (rev) await whenProjected(() => true, rev)
    },
    setEnvironments: async (repoId, environments, expected) => {
      const { rev } = await requestWithRev('repo.update', { projectId, repoId, environments, expected: { environments: expected } })
      if (rev) await whenProjected(() => true, rev)
    },
    setBranchEnv: async (repoId, branch, env, expected) => {
      const { rev } = await requestWithRev('branch.setEnv', { projectId, repoId, branch, env, expected })
      if (rev) await whenProjected(() => true, rev)
    },
    setRepoPluginSettings: async (repoId, pluginId, values, expected) => {
      const { rev } = await requestWithRev('repo.setPluginSettings', { projectId, repoId, pluginId, values, expected })
      if (rev) await whenProjected(() => true, rev)
    },
    setBranchPluginSettings: async (repoId, branch, pluginId, values, expected) => {
      const { rev } = await requestWithRev('branch.setPluginSettings', { projectId, repoId, branch, pluginId, values, expected })
      if (rev) await whenProjected(() => true, rev)
    }
  }
  // Whether the window's server lists a built-in plugin, set up for its platform (plugins E3): a server before E2 has no `env` one.
  const listsPlugin = (id: string): boolean =>
    registered()?.connection.welcome?.plugins?.some((p) => p.id === id && p.type === undefined && p.sha256 === undefined && p.available !== false) === true
  const askConflict = async (label: string): Promise<ConflictChoice> => {
    if (left) return 'reload'
    const keep = await window.api.confirm({
      title: 'Setting changed elsewhere',
      message: `${label} was changed on the server while you were editing it.`,
      detail: "Reload shows the server's version and drops your change. Keep Mine saves yours over it.",
      confirmLabel: 'Keep Mine',
      cancelLabel: 'Reload',
      defaultCancel: true
    })
    return keep && !left ? 'keep' : 'reload'
  }
  // Projects the mirror again (a pending edit, or what the server lists, changed).
  const reproject = (): void => {
    const server = left ? undefined : registered()
    const state = server?.mirror.get(topic)
    if (server && state) applyV2Project(state.snapshot, server.ptys)
  }
  const settingsWriter = createSettingsWriter({
    project: mirrorProject,
    // So the pending edits show (or go) at once.
    changed: reproject,
    askConflict,
    reload: () => {
      if (!left) useAppStore.setState((s) => ({ settingsReload: s.settingsReload + 1 }))
    },
    reportEdit
  })
  setV2ProjectOverlay(settingsWriter.overlay)
  // Before plugins E2 the env plugin's settings are shown from the old fields the server goes by,
  // as the setters write them there (listsPlugin). A new welcome (a reconnect, maybe to another
  // version) or a changed plugin list announces itself through backendChanged: projected again
  // when the answer changed.
  let envLegacy = !listsPlugin(LEGACY_ENV_PLUGIN)
  setV2ProjectionOptions(() => ({ envLegacy: !listsPlugin(LEGACY_ENV_PLUGIN) }))
  const offEnvLegacy = subscribeBackend(() => {
    const now = !listsPlugin(LEGACY_ENV_PLUGIN)
    if (now === envLegacy) return
    envLegacy = now
    reproject()
  })

  // server.agents, for the New session menu and the Global bar: slow the first time (a login
  // shell per program on the server), so asked when the link comes up rather than when a menu
  // opens, and again on each reconnect and each change of the project's plugin switches or plugin settings (agentsFetchKey). The last answer
  // stays meanwhile, unless the server came back without `agents` (agentsStale). A failed one is
  // asked again after a short back-off (agentsRetryDelay), then not until the key changes.
  let agentsKey: string | null = null
  let agentsRetry: ReturnType<typeof setTimeout> | null = null
  const fetchAgents = (key: string, attempt: number): void => {
    request('server.agents', { projectId }).then(
      (agents) => {
        if (!left && agentsKey === key) useAppStore.setState({ serverAgents: agents })
      },
      () => {
        const delay = agentsRetryDelay(attempt + 1)
        if (left || agentsKey !== key || delay === null) return
        agentsRetry = setTimeout(() => {
          agentsRetry = null
          if (!left && agentsKey === key) fetchAgents(key, attempt + 1)
        }, delay)
      }
    )
  }
  const followAgents = (state: AppState): void => {
    const capabilities = registered()?.connection.welcome?.capabilities
    // Checked against the store first: setState notifies every time, so this must not loop.
    if (state.serverAgents !== null && agentsStale({ link: state.serverLink, capabilities })) {
      useAppStore.setState({ serverAgents: null })
    }
    // The server-held settings (the mirror's), not the store's pending overlay (windowAgentsKey).
    const key = windowAgentsKey({ link: state.serverLink, hasProject: state.project !== null, capabilities }, mirrorProject(), PLUGIN_PROJECT_KEYS)
    if (key === agentsKey) return
    agentsKey = key
    if (agentsRetry !== null) clearTimeout(agentsRetry)
    agentsRetry = null
    if (key === null) return
    fetchAgents(key, 0)
  }
  const offAgents = useAppStore.subscribe(followAgents)

  const noteText = (repoId: string, branch: string): string =>
    useAppStore.getState().project?.repositories.find((r) => r.id === repoId)?.branchNotes?.[branch] ?? ''
  const drafts = createNoteDrafts({
    setNote: (repoId, branch, text, expected) => backend.branch.setNote(repoId, branch, text, expected),
    saved: noteText,
    offline: () => useAppStore.getState().serverOffline,
    show: (title, message) => void showError(title, message),
    // The user's own unsaved text, at leave: shown even though the window has moved on.
    showAlways: (title, message) => void window.api.showError(title, message)
  })
  setV2NoteDrafts(drafts)
  // The link is back: send what was typed while it was down, on any branch.
  const offDrafts = useAppStore.subscribe((state, previous) => {
    if (previous.serverOffline && !state.serverOffline) drafts.saveAll()
  })

  // The store's project setters send to this server from now on.
  setProjectSetters({
    ...v2SetterOverrides(backend, () => useAppStore.getState(), { report, reportEdit }),
    ...v2SettingsOverrides(settingsWriter, settingsRequests, mirrorProject, listsPlugin)
  })
  // Offline until ServerProjectWindow reports the real status: the commands start disabled.
  useAppStore.setState(INSTALL_PATCH)

  return {
    entryId,
    projectId,
    backend,
    leave: () => {
      // While requests still go out: a Settings text field being edited commits its draft on
      // blur (SettingText; React runs the handler synchronously), and each unsaved note draft
      // is sent once more, or its text shown. Their answers are ignored once the window left.
      // A stale draft (its value changed elsewhere while typed) is dropped here, not asked
      // about: its dialog would come after `left`, where askConflict answers Reload.
      const active = document.activeElement
      if (active instanceof HTMLElement && active.closest('.settings-panel')) active.blur()
      drafts.leave()
      setV2NoteDrafts(null)
      offDrafts()
      for (const run of leaveHooks.splice(0)) {
        try {
          run()
        } catch (err) {
          console.error('a leave hook failed', err)
        }
      }
      left = true
      settingsWriter.clear()
      setV2ProjectOverlay(null)
      setV2ProjectionOptions(null)
      offEnvLegacy()
      offAgents()
      if (agentsRetry !== null) clearTimeout(agentsRetry)
      cancelRepoPath()
      cancelTeardown()
      cancelAll()
      disposeV2Terminals()
      clearV2Projection()
      setProjectSetters(null)
      useAppStore.setState(LEAVE_PATCH)
    }
  }
}
