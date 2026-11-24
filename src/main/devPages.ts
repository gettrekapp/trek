// Plugins' dev pages (`npm run dev` only): `dev:openPage` opens plugins/<id>/dev/<page>.html, which
// the dev server serves at /__plugin-dev/<id>/<page>.html (scripts/vite-plugin-dev-pages.mjs), in a
// window of its own. The window has no preload (a dev page needs no app API) and never leaves the
// dev server; it is not one of the app's windows (no persistence, no close-confirm). In a build the
// handler isn't registered at all.
import { BrowserWindow, ipcMain } from 'electron'
import { devPageUrl, isDevServerUrl } from './devPageRules'

/** The open dev windows, by `${pluginId}/${page}` */
const open = new Map<string, BrowserWindow>()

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
  open.set(key, win)
  win.on('closed', () => {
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
  ipcMain.handle('dev:openPage', (_event, pluginId: unknown, page: unknown): boolean => {
    const url = devPageUrl(devUrl, pluginId, page)
    if (!url) return false
    openDevPage(devUrl, pluginId as string, page as string, url)
    return true
  })
}
