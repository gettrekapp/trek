// Plugins' dev pages (`npm run dev` only): `dev:openPage` opens plugins/<id>/dev/<page>.html, which
// the dev server serves at /__plugin-dev/<id>/<page>.html (scripts/vite-plugin-dev-pages.mjs), in a
// window of its own. The window has no preload (a dev page needs no app API) and never leaves the
// dev server; it is not one of the app's windows (no persistence, no close-confirm), and app actions
// (the menu's, a second launch's focus, the alert sound, the window count for activate and quit)
// skip it: isDevPageWindow, appWindows, appWindow. In a build the handler isn't registered at all.
import { BrowserWindow, app, ipcMain } from 'electron'
import { appWindowFor, devPageUrl, isDevServerUrl } from './devPageRules'

/** The open dev windows, by `${pluginId}/${page}` */
const open = new Map<string, BrowserWindow>()
/** Their webContents ids (taken at creation: a closed window's webContents can't be read) */
const devIds = new Set<number>()

/** Whether a window is a plugin's dev page (never one of the app's windows) */
export function isDevPageWindow(win: BrowserWindow): boolean {
  if (devIds.size === 0) return false
  try {
    return devIds.has(win.webContents.id)
  } catch {
    return false
  }
}

/** The app's windows: every open window but the dev pages' */
export function appWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((win) => !isDevPageWindow(win))
}

/** The window an app action goes to: the focused app window, else the first (never a dev page) */
export function appWindow(): BrowserWindow | undefined {
  return appWindowFor(BrowserWindow.getFocusedWindow(), BrowserWindow.getAllWindows(), isDevPageWindow)
}

function openDevPage(devUrl: string, pluginId: string, page: string, url: string): void {
  const key = `${pluginId}/${page}`
  const existing = open.get(key)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.focus()
    return
  }
  const win = new BrowserWindow({
    width: 1400,
    height: 800,
    title: `${pluginId} · ${page} (dev)`,
    backgroundColor: '#111113',
    webPreferences: { contextIsolation: true, sandbox: true }
  })
  const id = win.webContents.id
  open.set(key, win)
  devIds.add(id)
  win.on('closed', () => {
    devIds.delete(id)
    if (open.get(key) === win) open.delete(key)
  })
  // The page's <title> would replace the window's
  win.on('page-title-updated', (event) => event.preventDefault())
  const contents = win.webContents
  const guard = (event: { preventDefault(): void }, target: string): void => {
    if (!isDevServerUrl(target, devUrl)) event.preventDefault()
  }
  contents.on('will-navigate', (event) => guard(event, event.url))
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame) guard(event, event.url)
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  void win.loadURL(url)
}

export function registerDevPages(): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (!devUrl) return
  // The last app window closing on Windows/Linux quits the app (window-all-closed): the dev windows
  // close with it, or they'd keep it running with no app window. (macOS keeps them, as the app.)
  app.on('browser-window-created', (_event, created) => {
    const id = created.webContents.id
    created.once('closed', () => {
      if (devIds.has(id) || process.platform === 'darwin' || devIds.size === 0) return
      if (appWindows().some((win) => win !== created && !win.isDestroyed())) return
      for (const win of open.values()) if (!win.isDestroyed()) win.close()
    })
  })
  ipcMain.handle('dev:openPage', (_event, pluginId: unknown, page: unknown): boolean => {
    const url = devPageUrl(devUrl, pluginId, page)
    if (!url) return false
    openDevPage(devUrl, pluginId as string, page as string, url)
    return true
  })
}
