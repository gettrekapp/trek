import { handOverIntegrationsToLocal } from './integrationsHandover'
import { app, BrowserWindow, Menu, nativeImage } from 'electron'
import { statSync } from 'node:fs'
import { trekprojArgs } from './launchArgsRules'

app.setName('Trek Dev')
// Windows: toast notifications need the AppUserModelID of the Start-menu shortcut NSIS made (build.appId).
if (process.platform === 'win32') app.setAppUserModelId('com.trek.trekdev')

function setDockIcon(): void {
  if (process.platform !== 'darwin' || !app.dock) return
  const icon = nativeImage.createFromPath(APP_ICON)
  if (!icon.isEmpty()) app.dock.setIcon(icon)
}
import { registerAppIpc } from './appIpc'
import { appWindow, appWindows, isDevPageWindow, registerDevPages } from './devPages'
import { registerKeyringNotice } from './keyringNotice'
import { closeServerLinks, registerAppServerHandlers } from './appServers'
import { attentionHooks, closeAttention, registerAttentionHandlers } from './notifications'
import { appSettings, registerAppSettingsHandlers } from './appSettings'
import {
  LOCAL_SERVER_DISABLED,
  localServerStatus,
  onLocalServerChanged,
  quitLocalServer,
  registerLocalServerHandlers,
  restartLocalServer,
  startLocalServer,
  stopLocalServer,
  superviseLocalServer
} from './localServer'
import { localStatusLabel } from '../shared/appServerRules.ts'
import { registerV2Relay } from './v2relay'
import { registerStreamRelay } from './v2streamIpc'
import { registerPortForward } from './portForwardIpc'
import { importFromMenu, offerFirstLaunchImport, openFromOs, registerImportHandlers } from './importUi'
import { fixPath } from './env'
import { removeStaleMcpConfigs } from './staleMcpConfigs'
import { appUpdatesEnabled, requestAppUpdateCheck, startAppUpdates } from './appUpdate'
import {
  APP_ICON,
  arrangeWindows,
  closeAllForQuit,
  createWindow,
  duplicateWindow,
  isQuitting,
  pinWindow,
  registerWindowHandlers,
  restoreWindows,
  showStartView,
  snapBack,
  unpinWindow,
  windowHasProject,
  windowServerTarget
} from './windows'
import { loadWindowLayouts } from './windowLayouts'

/**
 * .trekproj files the OS asked to open (Finder or the Dock on macOS; argv on Linux, of this launch
 * or a second one) before the windows were restored and the launch's own opens were done: opened
 * after, one at a time, before the empty-window check.
 */
const pendingOpens: string[] = []
let opensReady = false

function openOrQueue(path: string): void {
  if (opensReady) void openFromOs(path)
  else pendingOpens.push(path)
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// One Trek per userData in a packaged build: on Linux every launch (the app grid, a
// double-clicked .trekproj) is a new process, and two must not share userData. A dev build
// shares "Trek Dev" with the installed app on purpose, so it takes no lock.
// True in a dev build (no lock is taken); false only in a packaged second launch.
const ownsInstance = !app.isPackaged || app.requestSingleInstanceLock()
if (!ownsInstance) {
  // exit, not quit: no quit handler may run here, or a second launch could save an empty window
  // list or stop the Local server of the Trek that is running.
  app.exit(0)
} else {
  app.on('second-instance', (_event, argv, cwd) => {
    // Quitting: a window opened now would miss the close handshake and the saved windows.
    if (isQuitting()) return
    const files = trekprojArgs(argv, cwd, isFile)
    for (const path of files) openOrQueue(path)
    if (files.length > 0 || !opensReady) return
    const win = appWindow()
    if (!win) {
      createWindow()
      return
    }
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  // This launch's own: Linux passes a double-clicked file in argv. macOS never does (open-file).
  for (const path of trekprojArgs(process.argv, process.cwd(), isFile)) pendingOpens.push(path)
}

// Registered before ready: a file that launches the app arrives before it.
app.on('open-file', (event, path) => {
  event.preventDefault()
  openOrQueue(path)
})

function sendToFocused(channel: string): void {
  appWindow()?.webContents.send(channel)
}

/** File → New Project… / Open on Server…: the start screen's view, in the focused window if it is empty, else in a new one. */
function startView(view: 'new-project' | 'open-on-server'): void {
  const win = BrowserWindow.getFocusedWindow()
  // A focused dev page's window is not the app's: the view opens in a new window
  const focused = win && !isDevPageWindow(win) ? win : null
  if (focused && !windowHasProject(focused.webContents)) showStartView(focused.webContents, view)
  else createWindow({ menu: view })
}

/** File → Local Server: its state, Start or Restart, and Stop. Rebuilt on every change. */
function localServerMenu(): Electron.MenuItemConstructorOptions[] {
  if (LOCAL_SERVER_DISABLED) return []
  const local = localServerStatus()
  const running = local.state === 'running'
  const busy = local.state === 'starting' || local.state === 'stopping'
  return [
    { type: 'separator' },
    {
      label: 'Local Server',
      submenu: [
        { label: localStatusLabel(local), enabled: false },
        { type: 'separator' },
        {
          label: running ? 'Restart Local Server' : 'Start Local Server',
          enabled: !busy,
          click: () => void (running ? restartLocalServer() : startLocalServer('the menu'))
        },
        { label: 'Stop Local Server', enabled: running, click: () => void stopLocalServer() }
      ]
    }
  ]
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    // Built by hand: the stock appMenu takes no extra item. The same items, plus the update check.
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { label: 'Check for Updates…', enabled: appUpdatesEnabled(), click: () => requestAppUpdateCheck(true) },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ]
          }
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => createWindow()
        },
        {
          label: 'New Project…',
          accelerator: 'CmdOrCtrl+N',
          click: () => startView('new-project')
        },
        {
          label: 'Open on Server…',
          accelerator: 'CmdOrCtrl+O',
          click: () => startView('open-on-server')
        },
        {
          label: 'Import .trekproj…',
          click: () => void importFromMenu()
        },
        ...localServerMenu(),
        { type: 'separator' },
        {
          label: 'New Terminal Tab',
          accelerator: 'CmdOrCtrl+T',
          click: () => sendToFocused('menu:new-terminal')
        },
        {
          label: 'Close Tab',
          accelerator: 'CmdOrCtrl+W',
          click: () => sendToFocused('menu:close-tab')
        },
        {
          label: 'Toggle Global Panel',
          accelerator: 'CmdOrCtrl+J',
          click: () => sendToFocused('menu:toggle-global-panel')
        },
        ...(isMac
          ? []
          : [
              { type: 'separator' as const },
              { label: 'Check for Updates…', enabled: appUpdatesEnabled(), click: () => requestAppUpdateCheck(true) },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ])
      ]
    },
    { role: 'editMenu' },
    // Built by hand, as the Window menu is: the stock viewMenu takes no extra item.
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Sidebar',
          // macOS only: Ctrl+B belongs to the terminal (tmux's prefix, readline's back-a-character).
          accelerator: isMac ? 'Cmd+B' : undefined,
          click: () => sendToFocused('menu:toggle-sidebar')
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    // Built by hand: the stock windowMenu binds CmdOrCtrl+W to closing the window.
    {
      role: 'window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        {
          label: 'Duplicate Window',
          // macOS only, like Arrange Windows: Ctrl+Alt is AltGr on Windows and Linux.
          accelerator: isMac ? 'Cmd+Alt+N' : undefined,
          click: (_item, win) => duplicateWindow(win)
        },
        {
          label: 'Arrange Windows',
          // macOS only: Ctrl+Alt is AltGr on Windows and Linux, where AltGr+A types a letter on some layouts.
          accelerator: isMac ? 'Cmd+Alt+A' : undefined,
          click: () => arrangeWindows()
        },
        { type: 'separator' },
        { label: 'Pin Window Here', click: (_item, win) => pinWindow(win) },
        { label: 'Unpin Window', click: (_item, win) => unpinWindow(win) },
        {
          label: 'Snap Back',
          // macOS only, like Arrange Windows.
          accelerator: isMac ? 'Cmd+Alt+S' : undefined,
          click: () => snapBack()
        },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [])
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

app.whenReady().then(async () => {
  // A second packaged launch has handed over its argv and is quitting: it starts nothing.
  if (!ownsInstance) return
  // Must complete before anything spawns child processes (the local server, code, gh).
  await fixPath()
  void removeStaleMcpConfigs()
  registerWindowHandlers()
  registerAppIpc()
  // `npm run dev` only: plugins' dev pages in windows of their own
  registerDevPages()
  registerKeyringNotice()
  registerImportHandlers()
  registerAppSettingsHandlers()
  // Before the links: their first connections are linked to the aggregator as they are made.
  registerAttentionHandlers()
  const attention = attentionHooks()
  registerAppServerHandlers({ linked: attention.linked, unlinked: attention.unlinked, listChanged: attention.relabel, windowTarget: windowServerTarget })
  registerV2Relay()
  registerStreamRelay()
  registerPortForward()
  registerLocalServerHandlers()
  startAppUpdates({ prepareQuit })
  buildMenu()
  onLocalServerChanged(buildMenu)
  setDockIcon()
  // Not awaited: restored Local windows show Connecting until it answers, then follow its URL.
  void superviseLocalServer()
  handOverIntegrationsToLocal()
  // Pins decide where windows open, so they are read before anything can open one (the import
  // prompt below leaves the menus and notifications live). A failure leaves no pins.
  await loadWindowLayouts().catch((err) => console.error('[windowLayouts] could not load window-layouts.json', err))
  // Once, before the windows come back: those on .trekproj files then come back on their projects.
  await offerFirstLaunchImport().catch((err) => console.error('[import] the first-launch prompt failed', err))
  // No empty window yet: a .trekproj that launched the app, or that arrives during the restore,
  // opens its projects in windows of their own (4d M-6).
  await restoreWindows()
  // A file that arrives while these run is queued too, so none is still opening when the check
  // below counts the windows (4e-2 Risk 6): one that arrives afterwards opens on its own.
  while (pendingOpens.length > 0) await openFromOs(pendingOpens.shift()!)
  opensReady = true
  // Nothing came back and nothing opened (no windows last time, restore off, an import that
  // failed or landed nothing): the app still shows one empty window.
  if (appWindows().length === 0) createWindow()

  // A dev page's window open alone (npm run dev) is no app window: the Dock click opens one
  app.on('activate', () => {
    if (appWindows().length === 0) createWindow()
  })
})

// Every window, dev pages' too: on Windows/Linux those close with the last app window (devPages.ts)
app.on('window-all-closed', () => {
  // A quit in progress finishes on its own once closeAllForQuit returns.
  if (process.platform !== 'darwin' && !isQuitting()) app.quit()
})

let quitConfirmed = false

// Main's own server connections live as long as the app (notifications need them with no window open).
app.on('will-quit', () => {
  closeAttention()
  closeServerLinks()
})

/**
 * The app's own quit steps: every window's close handshake, then the Local server's quit setting.
 * False when a window refused (the quit, or the update's restart, is off). After a true, the
 * next quit goes straight through.
 */
async function prepareQuit(): Promise<boolean> {
  if (quitConfirmed) return true
  if (isQuitting()) return false
  if (!(await closeAllForQuit())) return false
  // Keeps running by default; "Stop local server on quit" stops it here.
  await quitLocalServer(appSettings().stopLocalServerOnQuit)
  quitConfirmed = true
  return true
}

app.on('before-quit', (event) => {
  if (quitConfirmed) return
  event.preventDefault()
  void prepareQuit().then((ready) => {
    if (ready) app.quit()
  })
})
