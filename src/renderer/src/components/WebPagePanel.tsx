import { useEffect, useRef, useState } from 'react'
import { PR_TAB_PARTITION } from '../../../shared/prTab'

/** The bits of Electron's <webview> element the panel uses. */
interface WebviewElement extends HTMLElement {
  canGoBack(): boolean
  goBack(): void
  reload(): void
  getURL(): string
  insertCSS(css: string): Promise<string>
}

/** Whether this window can show a page in a <webview>: the desktop app's windows, not the web client. */
export function webviewSupported(): boolean {
  return typeof customElements !== 'undefined' && customElements.get('webview') !== undefined
}

interface Props {
  visible: boolean
  /** The page (https): the worktree's linked pull request or ticket */
  url: string
  /** The toolbar's title, e.g. "Pull request #12" or "Linear TOW-123" */
  title: string
  /** The panel's own class, beside the shared look: 'pr-panel' or 'ticket-panel' */
  className: string
  /** Load the page now, before the tab is shown (Settings → Worktrees: load in the background) */
  preload?: boolean
  /** A stylesheet for the page at an address (or null), put on each page as it loads: the PR tab hides GitHub's header */
  pageCss?: (url: string) => string | null
}

/** Chromium's "the load was cancelled" (a redirect or a new navigation took over): not a failure. */
const ERR_ABORTED = -3

/**
 * A worktree's linked page in the window: its pull request (the Pull request tab) or its ticket
 * (the ticket tab, named for its tracker: Linear, Azure DevOps). The page loads the first time the tab is shown
 * (or at once, with preload: each time the worktree is selected) and stays while the worktree is selected; it signs in to its host on a partition of its own
 * (PR_TAB_PARTITION, shared by both tabs), so a sign-in lasts. Links that open a new window go to the browser (main).
 */
export function WebPagePanel({ visible, url, title, className, preload = false, pageCss }: Props): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<WebviewElement | null>(null)
  const [opened, setOpened] = useState(visible || preload)
  const [loading, setLoading] = useState(false)
  const [canBack, setCanBack] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    if (visible || preload) setOpened(true)
  }, [visible, preload])

  useEffect(() => {
    const box = host.current
    if (!opened || !box) return
    // Made by hand, not in JSX: partition and allowpopups must be set before it attaches.
    const el = document.createElement('webview') as WebviewElement
    el.setAttribute('partition', PR_TAB_PARTITION)
    // Lets a new-window link reach main's handler, which sends it to the browser.
    el.setAttribute('allowpopups', '')
    el.setAttribute('src', url)
    // Hidden over the panel's own background until the page first paints: a guest starts white.
    el.className = 'pr-webview pr-webview-pending'
    const reveal = (): void => el.classList.remove('pr-webview-pending')
    // Each new document (dom-ready fires per load, not for in-page navigations, where the sheet stays)
    const style = (): void => {
      let css: string | null = null
      try {
        css = pageCss?.(el.getURL()) ?? null
      } catch {
        // Not attached yet
      }
      if (css) void el.insertCSS(css).catch(() => undefined)
    }
    const sync = (): void => {
      try {
        setCanBack(el.canGoBack())
      } catch {
        // Not attached yet
      }
    }
    const onStart = (): void => {
      setLoading(true)
      setFailed(null)
    }
    const onStop = (): void => {
      setLoading(false)
      sync()
    }
    const onFail = (event: Event): void => {
      const { errorCode, errorDescription, isMainFrame } = event as Event & {
        errorCode: number
        errorDescription: string
        isMainFrame: boolean
      }
      if (isMainFrame && errorCode !== ERR_ABORTED) setFailed(errorDescription || `error ${errorCode}`)
    }
    el.addEventListener('did-start-loading', onStart)
    el.addEventListener('did-stop-loading', onStop)
    el.addEventListener('did-navigate-in-page', sync)
    el.addEventListener('did-fail-load', onFail)
    el.addEventListener('dom-ready', style)
    el.addEventListener('dom-ready', reveal)
    // A page that never gets to dom-ready (it failed) shows what it has
    el.addEventListener('did-stop-loading', reveal)
    box.appendChild(el)
    view.current = el
    return () => {
      el.removeEventListener('did-start-loading', onStart)
      el.removeEventListener('did-stop-loading', onStop)
      el.removeEventListener('did-navigate-in-page', sync)
      el.removeEventListener('did-fail-load', onFail)
      el.removeEventListener('dom-ready', style)
      el.removeEventListener('dom-ready', reveal)
      el.removeEventListener('did-stop-loading', reveal)
      el.remove()
      view.current = null
      setLoading(false)
      setCanBack(false)
      setFailed(null)
    }
  }, [opened, url, pageCss])

  const current = (): string => {
    try {
      return view.current?.getURL() || url
    } catch {
      return url
    }
  }

  return (
    <div className={`web-panel ${className}`} style={{ display: visible ? 'flex' : 'none' }}>
      <div className="pr-toolbar">
        <button className="btn btn-ghost" disabled={!canBack} title="Back" onClick={() => view.current?.goBack()}>
          ←
        </button>
        <button className="btn btn-ghost" title="Reload" onClick={() => view.current?.reload()}>
          ↻
        </button>
        <span className="pr-toolbar-title" title={url}>
          {title}
          {loading && <span className="muted"> · loading…</span>}
          {failed && <span className="pr-toolbar-error"> · couldn't load: {failed}</span>}
        </span>
        <button className="btn btn-ghost" title="Open this page in the browser" onClick={() => window.open(current())}>
          Open in browser ↗
        </button>
      </div>
      <div className="pr-webview-host" ref={host} />
    </div>
  )
}
