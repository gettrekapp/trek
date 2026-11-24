// Which plugin dev page a window may open (`npm run dev` only; src/main/devPages.ts). Pure.

/** The dev page's URL, or null when not allowed: only from the dev server, simple names */
export function devPageUrl(devUrl: string | null, pluginId: unknown, page: unknown): string | null {
  if (!devUrl || typeof pluginId !== 'string' || typeof page !== 'string') return null
  if (!/^[a-z0-9-]+$/.test(pluginId) || !/^[a-z0-9-]+$/.test(page)) return null
  return `${devUrl.replace(/\/$/, '')}/__plugin-dev/${pluginId}/${page}.html`
}

/** Whether a dev page's window may load `url`: only the dev server's own origin */
export function isDevServerUrl(url: string, devUrl: string): boolean {
  try {
    const dev = new URL(devUrl)
    return /^https?:$/.test(dev.protocol) && new URL(url).origin === dev.origin
  } catch {
    return false
  }
}

/**
 * The app window an app action goes to: the focused one, else the first, skipping dev page windows
 * (`isDev`). With no dev window open it is `focused ?? all[0]`, as before dev pages.
 */
export function appWindowFor<W>(focused: W | null, all: readonly W[], isDev: (win: W) => boolean): W | undefined {
  if (focused && !isDev(focused)) return focused
  return all.find((win) => !isDev(win))
}
