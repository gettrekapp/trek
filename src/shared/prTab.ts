// The worktree's pull request and ticket tabs: its linked pull request's (or ticket's) page,
// shown in the window in an Electron <webview>. Main lets a webview attach only on this
// partition (see src/main/navigationRules.ts); the renderer gives both tabs it. A persisted
// partition of its own: a sign-in to the PR's host lasts across restarts, and the
// page never shares cookies or storage with the app's own renderer.
export const PR_TAB_PARTITION = 'persist:trek-pr'

/** A pull request (or ticket) link the tab can show: an https page (main refuses any other webview). */
export function prTabUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/**
 * GitHub's own chrome above a pull request: the top bar (logo, search, account), the repository's
 * navigation (its name and the Code / Issues / Pull requests tabs) and, for older pages, the classic
 * repository header. The Pull request tab hides it, so the tab shows the pull request itself.
 * Kept by hand against github.com's markup (checked 2026-12-17): when GitHub renames these, the
 * header comes back, nothing breaks.
 */
export const GITHUB_PR_TAB_CSS = `
.js-header-wrapper,
header.AppHeader,
react-partial[partial-name="global-nav-bar"],
#repository-container-header {
  display: none !important;
}
`

/** The stylesheet the Pull request tab puts on a page at this address, if any: GitHub's pages only. */
export function prTabPageCss(url: string): string | null {
  try {
    return new URL(url).hostname === 'github.com' ? GITHUB_PR_TAB_CSS : null
  } catch {
    return null
  }
}
