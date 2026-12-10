import { useEffect, useRef, useState } from 'react'
import { PR_TAB_PARTITION } from '../../../shared/prTab'

/** The bits of Electron's <webview> element the panel uses. */
interface WebviewElement extends HTMLElement {
  canGoBack(): boolean
  goBack(): void
  reload(): void
  getURL(): string
}

/** Whether this window can show a page in a <webview>: the desktop app's windows, not the web client. */
export function webviewSupported(): boolean {
  return typeof customElements !== 'undefined' && customElements.get('webview') !== undefined
}

interface Props {
  visible: boolean
  /** The worktree's linked pull request (https) */
  url: string
  /** Its short label, e.g. #12 */
  label: string
}

/** Chromium's "the load was cancelled" (a redirect or a new navigation took over): not a failure. */
const ERR_ABORTED = -3

/**
 * The worktree's pull request page in the window. The page loads the first time the tab is shown
 * and stays while the worktree is selected; it signs in to its host on a partition of its own
 * (PR_TAB_PARTITION), so a sign-in lasts. Links that open a new window go to the browser (main).
 */
export function PullRequestPanel({ visible, url, label }: Props): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<WebviewElement | null>(null)
  const [opened, setOpened] = useState(visible)
  const [loading, setLoading] = useState(false)
  const [canBack, setCanBack] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    if (visible) setOpened(true)
  }, [visible])

  useEffect(() => {
    const box = host.current
    if (!opened || !box) return
    // Made by hand, not in JSX: partition and allowpopups must be set before it attaches.
    const el = document.createElement('webview') as WebviewElement
    el.setAttribute('partition', PR_TAB_PARTITION)
    // Lets a new-window link reach main's handler, which sends it to the browser.
    el.setAttribute('allowpopups', '')
    el.setAttribute('src', url)
    el.className = 'pr-webview'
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
    box.appendChild(el)
    view.current = el
    return () => {
      el.removeEventListener('did-start-loading', onStart)
      el.removeEventListener('did-stop-loading', onStop)
      el.removeEventListener('did-navigate-in-page', sync)
      el.removeEventListener('did-fail-load', onFail)
      el.remove()
      view.current = null
      setLoading(false)
      setCanBack(false)
      setFailed(null)
    }
  }, [opened, url])

  const current = (): string => {
    try {
      return view.current?.getURL() || url
    } catch {
      return url
    }
  }

  return (
    <div className="pr-panel" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="pr-toolbar">
        <button className="btn btn-ghost" disabled={!canBack} title="Back" onClick={() => view.current?.goBack()}>
          ←
        </button>
        <button className="btn btn-ghost" title="Reload" onClick={() => view.current?.reload()}>
          ↻
        </button>
        <span className="pr-toolbar-title" title={url}>
          Pull request {label}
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
