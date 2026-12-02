/**
 * Clicking a link a terminal program printed as a hyperlink (OSC 8, as Claude
 * Code does). xterm's own handler confirms, then calls `window.open()` with no
 * URL and points the new window at the link afterwards. In the app window that
 * opens nothing: links leave for the browser only by an http(s) URL given to
 * window.open (src/main/windows.ts), and `about:blank` is dropped. This handler
 * gives window.open the link itself, which the app hands to the browser and a
 * web client opens in a new tab.
 */

/** The parts of `window` the handler uses; a stub in tests. */
export interface LinkWindow {
  confirm(message: string): boolean
  open(url: string, target: string, features: string): unknown
}

/** An xterm `linkHandler`, for the Terminal's options. */
export interface TerminalLinkHandler {
  activate(event: unknown, uri: string): void
  allowNonHttpProtocols: false
}

function isHttpUrl(uri: string): boolean {
  try {
    const { protocol } = new URL(uri)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

export function terminalLinkHandler(win: LinkWindow = window): TerminalLinkHandler {
  return {
    // xterm only makes http(s) links clickable while this is false; activate checks again.
    allowNonHttpProtocols: false,
    activate(_event, uri) {
      if (!isHttpUrl(uri)) return
      if (!win.confirm(`Do you want to navigate to ${uri}?\n\nWARNING: This link could potentially be dangerous`)) return
      win.open(uri, '_blank', 'noopener,noreferrer')
    }
  }
}
