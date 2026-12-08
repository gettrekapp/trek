// Pull request watch rules (phase 5c-1), pure: the host-neutral rules; a provider plugin reads the PR
// (plugins P3). What changed since the last poll, and the prompt and notice that report it. The
// server's PrWatcher (server/src/prWatch/) polls through the providers and applies the result;
// tests drive these with fixtures.
import type { PrSeen } from './model/types.ts'
import type { PrReview } from './model/workflows.ts'

export type ChecksState = 'none' | 'pending' | 'passing' | 'failing'

/** A pull request's review decision (Workflows W3b), as its host's badge shows it: one definition, the workflows model's */
export type { PrReview } from './model/workflows.ts'

/** A pull request as the watcher sees it: the parts of its provider's answer it compares. */
export interface PrView {
  number: number
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  /** UNKNOWN while the host is still working it out */
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  headSha: string
  checks: ChecksState
  /** The failed checks' names, in the provider's order, each one line (checkName) */
  failed: string[]
  /** ISO times of the reviews and comments by anyone but the PR's author and the provider's signed-in user (GitHub: gh's), oldest first */
  commentTimes: string[]
  /** Its review decision (Workflows W3b); a provider that can't tell leaves it out, and the watch then finds no review events */
  review?: PrReview
}

/** What a poll reports to the user (a prompt, a notice, a push), and to the workflows' PR triggers */
export type ReportedPrEvent =
  | { kind: 'checksFailed'; names: string[] }
  | { kind: 'checksPassed' }
  | { kind: 'comments'; count: number }
  | { kind: 'conflict' }
  | { kind: 'merged' }
  | { kind: 'closed' }

/**
 * The review decision changing (Workflows W3b), and a PR newly linked by `branch.setPr` read open for the first time (W5):
 * for the workflows' PR triggers only, never prompted, noticed or pushed
 */
export type ReviewPrEvent = { kind: 'approved' } | { kind: 'changesRequested' } | { kind: 'opened' }

export type PrEvent = ReportedPrEvent | ReviewPrEvent

/** The trigger-only event kinds (W3b, W5): exactly ReviewPrEvent's kinds, checked at compile time both ways */
export const TRIGGER_ONLY_PR_EVENTS = ['approved', 'changesRequested', 'opened'] as const satisfies readonly ReviewPrEvent['kind'][]
// Every ReviewPrEvent kind is listed: a kind added to the type and not here fails this line
const everyReviewKindListed: [ReviewPrEvent['kind']] extends [(typeof TRIGGER_ONLY_PR_EVENTS)[number]] ? true : never = true
void everyReviewKindListed

/** W5: `opened` fires only for a link set at most this long before the read that finds it open; later, the mark just goes */
export const PR_OPENED_WINDOW_MS = 24 * 60 * 60 * 1000

/** W5: whether a read at `now` finding the link `url` in `state` fires `opened` for the branch's mark: within PR_OPENED_WINDOW_MS of its stamp either way (a stamp far ahead, from a clock that jumped back, is stale too) */
export function opensNow(mark: { prOpenPending?: string; prOpenPendingAt?: number }, url: string, state: PrView['state'], now: number): boolean {
  const at = mark.prOpenPendingAt
  return mark.prOpenPending === url && state === 'OPEN' && typeof at === 'number' && Number.isFinite(at) && Math.abs(now - at) <= PR_OPENED_WINDOW_MS
}

const TRIGGER_ONLY: ReadonlySet<string> = new Set(TRIGGER_ONLY_PR_EVENTS)

/** A poll's events without the trigger-only ones (W3b): what the user hears of */
export function reportedEvents(events: readonly PrEvent[]): ReportedPrEvent[] {
  return events.filter((e): e is ReportedPrEvent => !TRIGGER_ONLY.has(e.kind))
}

/** Names listed in a prompt; the rest are counted */
export const MAX_FAILED_NAMES = 10
/** A failed check's name in a prompt is cut to this many characters */
export const MAX_CHECK_NAME = 100

/**
 * A check's name as the prompt shows it. The name comes from the repo's CI
 * config, so it is untrusted text going into an agent's prompt: control and
 * formatting characters (newlines, bidi overrides, zero-width) go, whitespace
 * runs become one space, and it is cut to MAX_CHECK_NAME characters.
 */
export function checkName(raw: string): string {
  const clean = raw
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\s]+/g, ' ')
    .trim()
  return clean.length > MAX_CHECK_NAME ? `${clean.slice(0, MAX_CHECK_NAME - 1)}…` : clean
}

/** One poll's outcome: what to remember, what to report, and whether the watch ends. */
export interface WatchStep {
  seen: PrSeen
  events: PrEvent[]
  /** Merged or closed: report it, then the watch turns off */
  stop: boolean
}

const checksKey = (view: PrView): string => `${view.headSha} ${view.checks}`

/**
 * Compares a poll with the last one. The first poll (`prev` undefined) is the
 * baseline: it reports nothing, unless the PR is already merged or closed. A
 * checks state is reported once per head commit: failing (with the names) or
 * passing; pending and none are not reported. New reviews and comments are
 * those after the newest one seen, and those at that same time beyond the
 * number seen there (times may be to the second only, as GitHub's are).
 * W3b: the review decision changing to approved or to changes requested is
 * reported once per change (none is not reported); a `prev` without one (a
 * watch saved before W3b) is a baseline for it, and a view without one (a
 * provider that can't tell) remembers none and reports none.
 */
export function watchStep(prev: PrSeen | undefined, view: PrView): WatchStep {
  const newest = view.commentTimes.length > 0 ? view.commentTimes[view.commentTimes.length - 1] : undefined
  const seen: PrSeen = {
    checks: checksKey(view),
    conflict: view.mergeable === 'UNKNOWN' ? (prev?.conflict ?? false) : view.mergeable === 'CONFLICTING'
  }
  const at = (time: string): number => view.commentTimes.filter((t) => t === time).length
  const prevAt = prev?.commentsAt
  // A watch saved before commentsAtCount: everything at that time now counts as seen.
  const prevCount = prevAt === undefined ? 0 : (prev?.commentsAtCount ?? at(prevAt))
  if (newest !== undefined && (prevAt === undefined || newest > prevAt)) {
    seen.commentsAt = newest
    seen.commentsAtCount = at(newest)
  } else if (prevAt !== undefined) {
    // The same newest time, or comments deleted: the mark never moves back.
    seen.commentsAt = prevAt
    seen.commentsAtCount = Math.max(prevCount, at(prevAt))
  }
  if (view.state !== 'OPEN') return { seen, events: [{ kind: view.state === 'MERGED' ? 'merged' : 'closed' }], stop: true }
  if (view.review !== undefined) seen.review = view.review
  if (!prev) return { seen, events: [], stop: false }
  const events: PrEvent[] = []
  if (seen.checks !== prev.checks) {
    if (view.checks === 'failing') events.push({ kind: 'checksFailed', names: view.failed })
    else if (view.checks === 'passing') events.push({ kind: 'checksPassed' })
  }
  const fresh =
    prevAt === undefined ? view.commentTimes.length : view.commentTimes.filter((t) => t > prevAt).length + Math.max(0, at(prevAt) - prevCount)
  if (fresh > 0) events.push({ kind: 'comments', count: fresh })
  if (seen.conflict && !prev.conflict) events.push({ kind: 'conflict' })
  if (seen.review !== undefined && prev.review !== undefined && seen.review !== prev.review) {
    if (seen.review === 'approved') events.push({ kind: 'approved' })
    else if (seen.review === 'changesRequested') events.push({ kind: 'changesRequested' })
  }
  return { seen, events, stop: false }
}

const names = (list: string[]): string => {
  const shown = list.slice(0, MAX_FAILED_NAMES).join(', ')
  return list.length > MAX_FAILED_NAMES ? `${shown} and ${list.length - MAX_FAILED_NAMES} more` : shown
}

/** How the agent reads checks and comments on this host (the provider's promptHint); `{url}` is the PR's link. */
export interface PromptHint {
  checks: string
  comments: string
}

/** The prompt queued on the worktree's session: what changed, and what to do about it. */
export function promptText(url: string, label: string, events: ReportedPrEvent[], hint: PromptHint): string {
  const how = (text: string): string => text.split('{url}').join(url)
  const lines = events.map((e): string => {
    switch (e.kind) {
      case 'checksFailed':
        return `- Checks failed${e.names.length > 0 ? `: ${names(e.names)}` : ''}. ${how(hint.checks)}, fix the cause, and push.`
      case 'checksPassed':
        return '- All checks passed.'
      case 'comments':
        return `- ${e.count === 1 ? 'A new review or comment' : `${e.count} new reviews or comments`}. ${how(hint.comments)} and address them.`
      case 'conflict':
        return '- It has a merge conflict with its base branch. Merge or rebase onto the base, resolve the conflict, and push.'
      case 'merged':
        return '- It was merged.'
      case 'closed':
        return '- It was closed without being merged.'
    }
  })
  return `Pull request ${label} (${url}) changed:\n${lines.join('\n')}`
}

/** "checks failed · 2 new comments": the notice's first part. */
export function eventSummary(events: ReportedPrEvent[]): string {
  return events
    .map((e): string => {
      switch (e.kind) {
        case 'checksFailed':
          return 'checks failed'
        case 'checksPassed':
          return 'checks passed'
        case 'comments':
          return e.count === 1 ? '1 new comment' : `${e.count} new comments`
        case 'conflict':
          return 'merge conflict'
        case 'merged':
          return 'merged'
        case 'closed':
          return 'closed'
      }
    })
    .join(' · ')
}

/** Where the prompt went, for the notice. */
export type PromptOutcome = { queuedFor: string } | { startedAs: string } | 'noSession' | 'queueFull'

/** The notice's one line: "Checks failed · 1 new comment — prompt queued for Claude". */
export function noticeText(events: ReportedPrEvent[], outcome: PromptOutcome): string {
  const what = eventSummary(events)
  const capital = what.charAt(0).toUpperCase() + what.slice(1)
  const where =
    outcome === 'noSession'
      ? 'no agent session to send it to'
      : outcome === 'queueFull'
        ? 'its session’s queue is full'
        : 'startedAs' in outcome
          ? `prompt sent to a new session, ${outcome.startedAs}`
          : `prompt queued for ${outcome.queuedFor}`
  return `${capital} — ${where}`
}
