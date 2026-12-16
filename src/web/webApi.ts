// The web client's `window.api` (5c-3): what the Electron window's preload
// gives the renderer, made in the page. The renderer's v2 window code runs
// unchanged on top of it:
//   - v2Socket: the browser's own WebSocket to this page's server (browserRelay.ts);
//     the session cookie signs it in, so no token is ever in the page;
//   - appServers: one entry, the page's server (WEB_ENTRY_ID), never editable;
//   - attention: main's aggregator (src/main/attention.ts, pure) over the page's
//     one connection; opening an entry selects it in the page;
//   - dialogs: in-page modals (dialogs.tsx);
//   - app settings: kept in this browser (localStorage), nothing secret;
//   - everything that needs this machine (folders, Finder, VS Code, the Local
//     server, .trekproj files, the bot) is refused: its features are off for a
//     non-Local entry, so the UI does not offer it.
import { WEB_ENTRY_ID } from '../shared/appServerRules.ts'
import { createAttention, type AttentionSource } from '../main/attention.ts'
import { dismissRequest } from '../main/attentionRules.ts'
import { DEFAULT_APP_SETTINGS, parseAppSettings, type AppSettings, type AppSettingsPatch } from '../shared/appSettings.ts'
import type { AppServerLink, AppServersChanged, AttentionChanged, AttentionItem } from '../shared/types.ts'
import type { RendererApi } from '../preload/index'
import { browserStream } from './browserStream.ts'
import { browserRelay, socketUrl, type BrowserSocketClass } from './browserRelay.ts'
import { cancelDialogById, webDialogs } from './dialogQueue.ts'

/** The page's one server entry: the server that served it. */
export { WEB_ENTRY_ID }

const APP_SETTINGS_KEY = 'trek.appSettings'
const NOT_HERE = 'Not available in the browser'

/** What the page shell (WebApp.tsx) does for the api: it knows the store and the routes. */
export interface WebHooks {
  /** Show an attention entry: its project in this page, then its session */
  openAttention(item: AttentionItem): void
  /** Back to the projects list */
  leaveProject(): void
  /** Open a project of this server in the page */
  openProject(projectId: string): void
  /** The project's name for the tab title, or null */
  title(name: string | null): void
}

/** What the shell gives the api once its connection exists. */
export interface WebConnection extends AttentionSource {
  connection: AttentionSource['connection'] & {
    request(method: string, params: unknown): Promise<unknown>
  }
}

export interface WebApi {
  api: RendererApi
  /** The shell's callbacks (set once it mounts) */
  hooks: Partial<WebHooks>
  /** The page's connection: attention follows it, dismissals go through it */
  link(connection: WebConnection, serverName: () => string): void
  /** The server's name changed (its welcome): the entry and attention relabel */
  relabel(): void
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readAppSettings(): AppSettings {
  try {
    const raw = storage()?.getItem(APP_SETTINGS_KEY)
    return raw ? parseAppSettings(JSON.parse(raw)) : { ...DEFAULT_APP_SETTINGS }
  } catch {
    return { ...DEFAULT_APP_SETTINGS }
  }
}

const refuse = (): Promise<never> => Promise.reject(new Error(NOT_HERE))
const none = (): (() => void) => () => {}

export function createWebApi(Socket: BrowserSocketClass = WebSocket as unknown as BrowserSocketClass): WebApi {
  const hooks: Partial<WebHooks> = {}

  // ---- The page's server, as the one app-server entry ----
  let serverName = (): string => ''
  let linkSeq = 0
  const linkListeners = new Set<(s: AppServersChanged) => void>()
  const entry = (): AppServerLink => ({
    id: WEB_ENTRY_ID,
    name: serverName() || 'This server',
    url: '',
    hasToken: true,
    // No main here to keep a second connection: the window's own one is the only status.
    status: null,
    message: ''
  })
  const links = (): AppServersChanged => ({ seq: linkSeq, servers: [entry()] })

  // ---- Attention, over the page's connection ----
  let attentionSeq = 0
  const attentionListeners = new Set<(s: AttentionChanged) => void>()
  let latest: AttentionChanged = { seq: 0, items: [] }
  let connection: WebConnection | null = null
  const attention = createAttention({
    serverName: () => entry().name,
    changed: (snapshot) => {
      latest = { ...snapshot, seq: ++attentionSeq }
      for (const l of [...attentionListeners]) l(latest)
    },
    // No OS notifications from a page: the bell lists what came up.
    raised: () => {}
  })

  // ---- This browser's app settings (the plugins' prefs, the notification switch) ----
  let appSettings = readAppSettings()
  const appSettingsListeners = new Set<(s: AppSettings) => void>()

  const api: RendererApi = {
    openProjectPath: refuse,
    importTrekproj: refuse,
    getRecentProjects: async () => [],
    removeRecentProject: async () => [],
    openServerProject: async (_entryId, projectId) => {
      hooks.openProject?.(projectId)
      return { opened: false }
    },
    onShowServer: none,
    reportTitle: (name) => hooks.title?.(name),
    releaseTarget: async () => hooks.leaveProject?.(),
    takeInitialWindowState: async () => ({ menu: null, server: null, select: null, sidebarHidden: false }),
    setSidebarHidden: () => {},
    onWindowCloseRequest: none,
    windowCloseReady: () => {},
    windowCloseBusy: () => {},
    selectDirectory: async () => null,
    openInVSCode: refuse,
    revealInFinder: refuse,
    getAlertSound: async () => null,
    secretStorage: async () => 'encrypted',
    appServers: {
      list: async () => [{ id: WEB_ENTRY_ID, name: entry().name, url: '', hasToken: true }],
      save: refuse,
      setToken: refuse,
      remove: refuse,
      test: refuse,
      pairPhone: refuse,
      cancelPairing: async () => false,
      // Attaching a worker mints a token on a second server over the app's own connection: a page has only one.
      attachWorker: refuse,
      reattachWorker: refuse,
      // Phone access is the Local server's, set from the Trek app: a page has no Local entry.
      phoneAccess: { get: refuse, set: refuse, revoke: refuse, onChanged: none },
      // Updating a server is done from the Trek app: the page's entry never offers it.
      checkUpdate: refuse,
      applyUpdate: refuse,
      links: async () => links(),
      onChanged: (cb) => {
        linkListeners.add(cb)
        return () => linkListeners.delete(cb)
      }
    },
    localServer: { start: refuse, restart: refuse, reset: refuse },
    // A page has no desktop app to update.
    appUpdate: { get: async () => ({ kind: 'idle' }), open: async () => {}, onState: none },
    appSettings: {
      get: async () => appSettings,
      update: async (patch: AppSettingsPatch) => {
        appSettings = parseAppSettings(patch, appSettings)
        try {
          storage()?.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings))
        } catch {
          // a private window: kept for this page only
        }
        for (const l of [...appSettingsListeners]) l(appSettings)
        return appSettings
      },
      onChanged: (cb) => {
        appSettingsListeners.add(cb)
        return () => appSettingsListeners.delete(cb)
      }
    },
    attention: {
      list: async () => latest,
      onChanged: (cb) => {
        attentionListeners.add(cb)
        return () => attentionListeners.delete(cb)
      },
      open: async (key) => {
        const item = attention.find(key)
        if (!item) return false
        hooks.openAttention?.(item)
        return true
      },
      // The page selects for itself (open, above): nothing comes from outside.
      onSelect: none,
      dismiss: async (key) => {
        const item = attention.find(key)
        if (!item || !connection) throw new Error('That entry is no longer listed')
        const req = dismissRequest(item)
        if (!req) throw new Error('A workflow’s decision is answered on its run, not dismissed')
        await connection.connection.request(req.method, req.params)
      },
      viewing: () => {},
      onAlert: none
    },
    v2Socket: browserRelay(() => socketUrl(window.location), Socket),
    v2Stream: browserStream(() => window.location.href, Socket),
    // A page can't listen on the user's ports: forwarding is the desktop app's
    portForward: {
      forward: async () => {
        throw new Error('Port forwarding needs the Trek desktop app')
      },
      stop: () => {},
      onEvent: () => () => {}
    },
    confirm: (opts) => webDialogs.confirm(opts),
    confirmWithCheckbox: (opts) => webDialogs.confirmWithCheckbox(opts),
    showError: (title, message) => webDialogs.showError(title, message),
    // Plugins' dev pages are the Electron app's (`npm run dev`)
    openDevPage: async () => false,
    cancelDialog: async (dialogId) => cancelDialogById(dialogId),
    onMenu: none
  }

  const relabel = (): void => {
    linkSeq++
    const snapshot = links()
    for (const l of [...linkListeners]) l(snapshot)
    attention.relabel()
  }

  return {
    api,
    hooks,
    link: (c, name) => {
      connection = c
      serverName = name
      attention.linked(WEB_ENTRY_ID, c)
      relabel()
    },
    relabel
  }
}
