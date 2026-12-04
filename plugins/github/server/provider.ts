// The GitHub plugin's server provider (plugins P3): the watch's reads, the sign-in check, a PR's
// head branch and (Workflows W3b) a workflow's comment, through gh.
import { pluginError, type PrServerProvider } from '../../../src/shared/plugins/server.ts'
import type { ParsedPr } from '../../../src/shared/plugins/pullRequests.ts'
import { githubParts, githubPrs } from '../shared/pr.ts'
import { isAuthFailure, type GhRunner } from './gh.ts'
import { parsePrView, prQueryArgs } from './query.ts'

/** A comment's failure in a step's message is cut to this many characters */
const MAX_ERROR = 500
const cut = (text: string): string => (text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text)

/** What git takes as a branch name, as far as gh's answer is trusted (git checks it again) */
const BRANCH = /^(?!-)(?!.*\.\.)[\w./-]{1,255}$/

const partsOf = (pr: ParsedPr): { owner: string; repo: string; number: number } => {
  const parts = githubParts(pr.url)
  if (!parts) throw pluginError('BAD_REQUEST', `${pr.url} is not a GitHub pull request link`)
  return parts
}

export function createGithubPrProvider(gh: GhRunner): PrServerProvider {
  return {
    ...githubPrs,
    available: async (signal) => {
      try {
        // Not `--active`: gh before 2.40 rejects the flag, which would read as signed out.
        await gh(['auth', 'status', '--hostname', 'github.com'], signal)
        return true
      } catch {
        return false
      }
    },
    read: async (pr, signal) => {
      let stdout: string
      try {
        stdout = await gh(prQueryArgs(partsOf(pr)), signal)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // Anything else keeps its code (ABORT_ERR when the watch stopped it, BAD_REQUEST for a link that isn't GitHub's).
        throw isAuthFailure(message) ? pluginError('NOT_SIGNED_IN', message) : err
      }
      return parsePrView(JSON.parse(stdout))
    },
    headBranch: async (pr, signal) => {
      try {
        // Only a canonical link reaches gh (partsOf throws for anything else).
        partsOf(pr)
        const out = JSON.parse(await gh(['pr', 'view', pr.url, '--json', 'headRefName'], signal)) as { headRefName?: unknown }
        const name = typeof out?.headRefName === 'string' ? out.headRefName : ''
        return BRANCH.test(name) ? name : null
      } catch {
        return null
      }
    },
    comment: async (pr, body, signal) => {
      // Only a canonical link reaches gh (partsOf throws BAD_REQUEST for anything else).
      partsOf(pr)
      let stdout: string
      try {
        // The body on stdin: never an argument (no length limit there, nothing gh would read as a flag)
        stdout = await gh(['pr', 'comment', pr.url, '--body-file', '-'], signal, body)
      } catch (err) {
        // A stop (ABORT_ERR) keeps its code: the step was cancelled, not failed by GitHub.
        if ((err as { code?: unknown })?.code === 'ABORT_ERR') throw err
        const message = err instanceof Error ? err.message : String(err)
        if (isAuthFailure(message)) throw pluginError('NOT_SIGNED_IN', 'gh is not signed in on the server')
        throw pluginError(/could not resolve/i.test(message) ? 'NOT_FOUND' : 'UPSTREAM', cut(`GitHub: ${message}`))
      }
      // gh prints the new comment's URL
      const url = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith('https://'))
      return url ? { url } : {}
    },
    fetchRef: (n) => `refs/pull/${n}/head`,
    promptHint: {
      checks: 'Look at them with `gh pr checks {url}`',
      comments: 'Read them with `gh pr view {url} --comments`'
    }
  }
}
