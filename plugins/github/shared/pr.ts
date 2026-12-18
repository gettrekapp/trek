// GitHub's pull request links, pure (plugins P3): both halves and the phone import it.
import { definePrProvider, type ParsedPr } from '../../../src/shared/plugins/pullRequests.ts'

const ANY = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i
const CANONICAL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/

const make = (owner: string, repo: string, n: number): ParsedPr => ({ url: `https://github.com/${owner}/${repo}/pull/${n}`, number: n, label: `#${n}` })

/** A canonical link's parts, for gh. */
export function githubParts(url: string): { owner: string; repo: string; number: number } | null {
  const m = url.match(CANONICAL)
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null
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

/** The stylesheet for the Pull request tab's page at `url`: github.com's pages only. */
export function githubTabPageCss(url: string): string | null {
  try {
    return new URL(url).hostname === 'github.com' ? GITHUB_PR_TAB_CSS : null
  } catch {
    return null
  }
}

export const githubPrs = definePrProvider({
  id: 'github',
  hint: 'a GitHub pull request link (https://github.com/<owner>/<repo>/pull/<number>)',
  signInName: 'gh',
  parse: (input: string): ParsedPr | null => {
    const m = input.trim().match(ANY)
    return m ? make(m[1], m[2], Number(m[3])) : null
  },
  owns: (url: string): boolean => CANONICAL.test(url),
  fromNumber: (n: number, linked: readonly string[]): ParsedPr | null => {
    const parts = linked.map(githubParts).find((p) => p !== null)
    return parts ? make(parts.owner, parts.repo, n) : null
  },
  tabPageCss: githubTabPageCss
})
