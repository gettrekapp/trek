import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'
import type { AppSettings, AppSettingsPatch } from '../shared/appSettings'
import type { AppUpdateState } from '../shared/appUpdate'
import type {
  AppServerInfo,
  AppServersChanged,
  AttentionChanged,
  SessionSelect,
  V2SocketOpenResult,
  V2StreamOpenRequest,
  V2StreamOpenResult,
  StreamRelayEvent,
  V2StreamApi,
  PortForwardApi,
  PortForwardEvent,
  PortForwardRequest,
  AppServerPairing,
  AppServerTest,
  InitialWindowState,
  RecentEntry,
} from '../shared/types'
import type { PhoneAccess } from '../shared/protocolV2'

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T): void => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api = {
  // Project file
  /** A recent .trekproj: imported, or the projects it became opened (here while this window is empty). */
  openProjectPath: (filePath: string): Promise<void> => ipcRenderer.invoke('project:openPath', filePath),
  /** File → Import .trekproj…'s flow from this window: its projects open here while it is empty. */
  importTrekproj: (): Promise<void> => ipcRenderer.invoke('project:import'),
  getRecentProjects: (): Promise<RecentEntry[]> => ipcRenderer.invoke('recents:get'),
  removeRecentProject: (entry: RecentEntry): Promise<RecentEntry[]> => ipcRenderer.invoke('recents:remove', entry),
  openServerProject: (
    serverEntryId: string,
    projectId: string,
    name: string,
    serverName: string
  ): Promise<{ opened: boolean }> =>
    ipcRenderer.invoke('window:openServerProject', serverEntryId, projectId, name, serverName),
  /** Main opened a server project in this (empty) window: an import, from the menu or a .trekproj. */
  onShowServer: (callback: (server: { serverEntryId: string; projectId: string }) => void): (() => void) =>
    subscribe('window:showServer', callback),
  reportTitle: (name: string | null): void => ipcRenderer.send('window:reportTitle', name),
  /** A server window gives up its target and becomes an empty window. */
  releaseTarget: (): Promise<void> => ipcRenderer.invoke('window:releaseTarget'),
  takeInitialWindowState: (): Promise<InitialWindowState> => ipcRenderer.invoke('window:takeInitial'),
  /** Tells main this window's sidebar is hidden or shown, so it comes back that way. */
  setSidebarHidden: (hidden: boolean): void => ipcRenderer.send('window:setSidebarHidden', hidden),
  onWindowCloseRequest: (callback: () => void): (() => void) =>
    subscribe('window:close-request', callback),
  windowCloseReady: (): void => ipcRenderer.send('window:close-ready'),
  /** The answer to a close request while something must not be cut short (a worktree move): main asks the user */
  windowCloseBusy: (detail: string): void => ipcRenderer.send('window:close-busy', detail),
  selectDirectory: (title: string): Promise<string | null> =>
    ipcRenderer.invoke('dialog:selectDirectory', title),

  openInVSCode: (dirPath: string): Promise<void> =>
    ipcRenderer.invoke('app:openInVSCode', dirPath),
  revealInFinder: (dirPath: string): Promise<void> =>
    ipcRenderer.invoke('app:revealInFinder', dirPath),
  getAlertSound: (): Promise<Uint8Array | null> => ipcRenderer.invoke('app:getAlertSound'),
  /** How saved server tokens are kept on this computer: 'unencrypted' on Linux without a keyring. */
  secretStorage: (): Promise<'encrypted' | 'unencrypted'> => ipcRenderer.invoke('app:secretStorage'),


  // App-wide trek-servers (protocol v2). Tokens can be set, never read.
  appServers: {
    list: (): Promise<AppServerInfo[]> => ipcRenderer.invoke('appServers:list'),
    save: (input: { id?: string; name: string; url: string; token?: string }): Promise<AppServerInfo> =>
      ipcRenderer.invoke('appServers:save', input),
    setToken: (id: string, token: string): Promise<void> => ipcRenderer.invoke('appServers:setToken', id, token),
    remove: (id: string): Promise<void> => ipcRenderer.invoke('appServers:remove', id),
    test: (id: string): Promise<AppServerTest> => ipcRenderer.invoke('appServers:test', id),
    /** A one-time phone pairing code for the QR (6a); never a token */
    pairPhone: (id: string): Promise<AppServerPairing> => ipcRenderer.invoke('appServers:pairPhone', id),
    /** Worker servers: main mints a token on the worker entry and hands it to this window's server (home); only the id comes back */
    attachWorker: (homeEntryId: string, projectId: string, workerEntryId: string): Promise<{ workerId: string }> =>
      ipcRenderer.invoke('appServers:attachWorker', homeEntryId, projectId, workerEntryId),
    /** A new token from the worker entry for a worker home already has (after needs-auth); `workerUrl` is its saved address, which the entry must match. Nothing comes back */
    reattachWorker: (homeEntryId: string, projectId: string, workerId: string, workerEntryId: string, workerUrl: string): Promise<void> =>
      ipcRenderer.invoke('appServers:reattachWorker', homeEntryId, projectId, workerId, workerEntryId, workerUrl).then(() => undefined),
    /** Drops a pairing code the server gave (New code, or the panel closing): it no longer redeems */
    cancelPairing: (id: string, code: string): Promise<boolean> => ipcRenderer.invoke('appServers:cancelPairing', id, code),
    /** The Local server's listener for phones (Tailscale): its setting, state, address and paired phones */
    phoneAccess: {
      get: (): Promise<PhoneAccess> => ipcRenderer.invoke('appServers:phoneAccess'),
      set: (patch: { enabled?: boolean; port?: number; url?: string | null }): Promise<PhoneAccess> =>
        ipcRenderer.invoke('appServers:setPhoneAccess', patch),
      revoke: (name: string): Promise<boolean> => ipcRenderer.invoke('appServers:revokePhone', name),
      onChanged: (callback: (access: PhoneAccess) => void): (() => void) => subscribe('appServers:phoneAccessChanged', callback)
    },
    /** Has the server look for a newer release now (a server that can update itself); what it finds comes with `onChanged` */
    checkUpdate: (id: string): Promise<void> => ipcRenderer.invoke('appServers:checkUpdate', id).then(() => undefined),
    /** Asks, in a dialog from main, then has the server install its latest release. `started` is false when the user cancelled. */
    applyUpdate: (id: string): Promise<{ started: boolean }> => ipcRenderer.invoke('appServers:applyUpdate', id),
    /** The list with main's connection statuses (never a token); `onChanged` hears every change after it. */
    links: (): Promise<AppServersChanged> => ipcRenderer.invoke('appServers:links'),
    onChanged: (callback: (snapshot: AppServersChanged) => void): (() => void) =>
      subscribe('appServers:changed', callback)
  },
  // The Local server (main's supervisor): its status comes with appServers' `local` field.
  localServer: {
    start: (): Promise<void> => ipcRenderer.invoke('localServer:start'),
    restart: (): Promise<void> => ipcRenderer.invoke('localServer:restart'),
    reset: (): Promise<void> => ipcRenderer.invoke('localServer:reset')
  },
  // App-wide preferences (app-settings.json), shared by every window.
  appSettings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('appSettings:get'),
    update: (patch: AppSettingsPatch): Promise<AppSettings> => ipcRenderer.invoke('appSettings:update', patch),
    onChanged: (callback: (settings: AppSettings) => void): (() => void) => subscribe('appSettings:changed', callback)
  },
  /** The app's own update: the state behind the title bar's indicator, and its click (main shows the dialog). */
  appUpdate: {
    get: (): Promise<AppUpdateState> => ipcRenderer.invoke('appUpdate:get'),
    open: (): Promise<void> => ipcRenderer.invoke('appUpdate:open'),
    onState: (callback: (state: AppUpdateState) => void): (() => void) => subscribe('appUpdate:state', callback)
  },
  // Sessions on the app-wide servers that need the user, merged by main (no token, no URL).
  attention: {
    list: (): Promise<AttentionChanged> => ipcRenderer.invoke('attention:list'),
    onChanged: (callback: (snapshot: AttentionChanged) => void): (() => void) =>
      subscribe('attention:changed', callback),
    /** Focuses or opens the entry's project window, which then selects the session; false if it is no longer listed */
    open: (key: string): Promise<boolean> => ipcRenderer.invoke('attention:open', key),
    /** Main asks this window to show one of its sessions */
    onSelect: (callback: (select: SessionSelect) => void): (() => void) => subscribe('attention:select', callback),
    /** Clears the entry's decision, or marks it seen, through main's connection */
    dismiss: (key: string): Promise<void> => ipcRenderer.invoke('attention:dismiss', key),
    /** The sessions this window shows (a worktree tab, a Global tab): main does not notify for them while it has focus */
    viewing: (sessionIds: string[]): void => ipcRenderer.send('attention:viewing', sessionIds),
    /** Main asks for the alert sound (a new entry in a project with audio alerts on) */
    onAlert: (callback: () => void): (() => void) => subscribe('attention:alert', callback)
  },
  // v2 WebSockets relayed through main, by server entry id; main injects the token into hello.
  v2Socket: {
    open: (serverEntryId: string): Promise<V2SocketOpenResult> => ipcRenderer.invoke('v2socket:open', serverEntryId),
    send: (socketId: string, text: string): void => ipcRenderer.send('v2socket:send', socketId, text),
    close: (socketId: string, code?: number, reason?: string): void =>
      ipcRenderer.send('v2socket:close', socketId, code, reason),
    onEvent: (
      callback: (event: {
        socketId: string
        type: 'open' | 'message' | 'close' | 'error'
        data?: string
        code?: number
        reason?: string
      }) => void
    ): (() => void) => subscribe('v2socket:event', callback)
  },
  // Plugin stream sockets (/<plugin id>/<name>) relayed through main: text both ways, binary from the server only.
  // `ack` returns the bytes of binary frames the page has consumed, so main keeps sending (v2stream.ts).
  v2Stream: {
    open: (req: V2StreamOpenRequest): Promise<V2StreamOpenResult> => ipcRenderer.invoke('v2stream:open', req),
    send: (socketId: string, text: string): void => ipcRenderer.send('v2stream:send', { socketId, text }),
    ack: (socketId: string, bytes: number): void => ipcRenderer.send('v2stream:ack', { socketId, bytes }),
    close: (socketId: string): void => ipcRenderer.send('v2stream:close', { socketId }),
    onEvent: (callback: (event: StreamRelayEvent) => void): (() => void) => subscribe('v2stream:event', callback)
  } satisfies V2StreamApi,
  // Remote stack port forwarding: main listens on this computer and tunnels to the window's server.
  portForward: {
    forward: (req: PortForwardRequest): Promise<PortForwardEvent> => ipcRenderer.invoke('portForward:forward', req),
    stop: (key: string): void => ipcRenderer.send('portForward:stop', key),
    onEvent: (callback: (event: PortForwardEvent) => void): (() => void) => subscribe('portForward:event', callback)
  } satisfies PortForwardApi,

  // Dialogs
  /** Resolves true for the confirm button; `cancelLabel` renames Cancel, `defaultCancel` makes it the default. */
  confirm: (opts: {
    title: string
    message: string
    detail?: string
    confirmLabel: string
    cancelLabel?: string
    defaultCancel?: boolean
    /** Lets `cancelDialog` close it while it is open */
    dialogId?: string
  }): Promise<boolean> => ipcRenderer.invoke('dialog:confirm', opts),
  confirmWithCheckbox: (opts: {
    title: string
    message: string
    detail?: string
    confirmLabel: string
    checkboxLabel: string
    checkboxChecked: boolean
    dialogId?: string
  }): Promise<{ confirmed: boolean; checked: boolean }> =>
    ipcRenderer.invoke('dialog:confirmWithCheckbox', opts),
  /** Closes this window's open confirm (or checkbox confirm) with that `dialogId`, answered as cancelled */
  cancelDialog: (dialogId: string): Promise<void> => ipcRenderer.invoke('dialog:cancel', dialogId),
  showError: (title: string, message: string): Promise<void> =>
    ipcRenderer.invoke('dialog:error', title, message),
  /**
   * `npm run dev` only: opens plugins/<pluginId>/dev/<page>.html in a window of its own (true when it
   * opened or focused one). Main has no handler in a build, so the call rejects there.
   */
  openDevPage: (pluginId: string, page: string): Promise<boolean> => ipcRenderer.invoke('dev:openPage', pluginId, page),


  // Menu events
  onMenu: (
    channel:
      | 'new-project'
      | 'open-on-server'
      | 'new-terminal'
      | 'close-tab'
      | 'toggle-global-panel'
      | 'toggle-sidebar',
    callback: () => void
  ): (() => void) =>
    subscribe(`menu:${channel}`, callback)
}

export type RendererApi = typeof api

contextBridge.exposeInMainWorld('api', api)
