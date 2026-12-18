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
