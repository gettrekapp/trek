// Promote to primary and its reverse (phase 5e), behind the `promote` capability. Both run on one
// server, in one request each: `worktree.promote` checks a worktree's branch out in its
// repository's main checkout, carries the worktree's uncommitted work there and removes the
// worktree; `worktree.demote` ("Promote branch to worktree") moves the main checkout's branch, and
// its uncommitted work, into a new worktree and puts the main checkout back on the default branch.
// Each takes `dryRun: true` for the plan the confirmation shows. The trek-dev MCP tool
// `promote_to_primary` asks the windows that listen (`promote.listen`) to confirm
// (`promote.request`); the first to confirm claims it (`promote.claim`) and runs
// `worktree.promote` with its `requestId`, whose own result settles the request; a decline is
// `promote.answer`.

/** The most uncommitted work a promote carries (one machine, nothing on the wire but the request) */
export const MAX_PROMOTE_PATCH_BYTES = 64 * 1024 * 1024
/** How long promote_to_primary waits for a window's answer */
export const PROMOTE_ANSWER_TIMEOUT_MS = 15 * 60 * 1000
/** How often promote_to_primary checks that a window still has the project open while it waits */
export const PROMOTE_WINDOW_CHECK_MS = 5_000
/**
 * How long a claimed request waits for its window's `worktree.promote` (the teardown runs first):
 * a repeat `promote.claim` from the claimant re-arms it, which the app does every
 * PROMOTE_CLAIM_REFRESH_MS until it sends the promote
 */
export const PROMOTE_CLAIM_TIMEOUT_MS = 2 * 60 * 1000
/** How often the claimant refreshes its claim while its teardown runs */
export const PROMOTE_CLAIM_REFRESH_MS = 60_000
/** How long a claim outlives its claimant's connection: a new connection with the claim's token takes it back */
export const PROMOTE_CLAIM_GRACE_MS = 60_000
/** The most of a claimant's own error text queued on the asking session */
export const MAX_PROMOTE_QUEUED_ERROR = 500
/** Paths a plan lists at most per list (the counts are complete) */
export const MAX_PROMOTE_LISTED_PATHS = 50

/** One session of the checkout that hands its sessions over, and whether it follows. */
export interface PromoteSessionInfo {
  title: string
  provider: string
  /** It moves to the other checkout (its history with it) and resumes there */
  carried: boolean
  /** Why not, when it is not: it is closed (promote) or stays in the main checkout (demote) */
  reason?: string
  /** Demote: it belongs to the default branch (started there), so it stays in the main checkout */
  kept?: true
}

/**
 * Promote with the main checkout on another branch whose sessions are there: that branch moves out to a
 * worktree of its own (at the default path) first, with the main checkout's sessions that belong to it.
 */
export interface PromoteOutgoing {
  /** The branch the main checkout is on now */
  branch: string
  /** Its new worktree */
  worktreePath: string
  /** The main checkout's sessions that belong to it: those that can follow move (carried); the others stay */
  sessions: PromoteSessionInfo[]
}

/** What a promote or a demote would do, read only (`dryRun: true`); the same checks refuse a real one. */
export interface PromotePlan {
  /** The branch that changes checkout */
  branch: string
  /** The repository's main checkout */
  mainPath: string
  /** Promote: the worktree removed. Demote: the worktree created (the default path) */
  worktreePath: string
  /** Promote: what the main checkout has checked out now. Demote: the default branch it goes back to */
  mainBranch: string | null
  /** Uncommitted work that is carried (unstaged on arrival) */
  dirty: boolean
  /** The checkout that hands its sessions over has running sessions (they are stopped and resumed) */
  loaded: boolean
  /** The other checkout's running sessions (promote: they keep running and see the new branch) */
  otherLoaded: boolean
  sessions: PromoteSessionInfo[]
  /** The review draft's comments, and whether they follow (only when the other checkout has none) */
  reviewComments: number
  reviewCarried: boolean
  /** Promote: ignored files and folders in the worktree, deleted with it (5d's leftBehind) */
  ignored: string[]
  ignoredCount: number
  /** Promote: files flagged assume-unchanged or skip-worktree in the worktree, whose changes are lost */
  hiddenChanges: string[]
  hiddenChangesCount: number
  /** Ignored files and folders in the main checkout: they stay there (a demote's new worktree doesn't get them) */
  mainIgnored: string[]
  mainIgnoredCount: number
  /**
   * The main checkout's ignored files that its switch overwrites (git does so without asking): files
   * the branch it switches to tracks (promote: the worktree's branch; demote: the default branch)
   */
  overwrittenIgnored: string[]
  overwrittenIgnoredCount: number
  /** Promote only: the main checkout's branch that moves out to a worktree first, with its sessions */
  outgoing?: PromoteOutgoing
}

/** A promote or a demote that went through. */
export interface PromoteResult {
  /** Promote: the main checkout's worktree id. Demote: the new worktree's */
  worktreeId: string
  /** The sessions that moved (their ids, unchanged) */
  moved: string[]
  /**
   * What did not come along, said plainly (closed sessions, a dropped review draft, a history not
   * moved, a worktree folder that could not be fully removed)
   */
  notes: string[]
  /** A copy of the carried work kept on the server's disk (named in a note), when a step after the commitment failed */
  recoveryFile?: string
  /** Promote: the main checkout's previous branch, moved out to a worktree with its sessions (the plan's `outgoing`) */
  promotedOut?: { worktreeId: string; branch: string; path: string; moved: string[] }
  /** Promote (2c-2b): the ignored files and folders deleted with the worktree (a workflow's Promote notes them) */
  ignoredCount?: number
}

/** `promote.request`: an agent's promote_to_primary asks the project's windows to confirm. */
export interface PromoteRequestEvent {
  projectId: string
  requestId: string
  worktreeId: string
  branch: string
  /** The session that asked (its title), if the call came from one */
  from?: string
  /** Worker servers 2c-2b: the worktree is on this worker; the confirmation says "on <name>" */
  server?: { id: string; name: string }
}

/**
 * `promote.settled`: the request ended (declined, promoted, failed, or nobody answered), or a
 * window claimed it (`claimed: true`): every other window closes its dialog; the claimant carries on.
 */
export interface PromoteSettledEvent {
  projectId: string
  requestId: string
  /** A window confirmed it and is running the promote (the request ends once it has) */
  claimed?: true
}

/**
 * How a request ends: the user declined (`promote.answer`), or the claimant's `worktree.promote`
 * went through (the server's own result) or failed (or the claimant answered `failed` before it
 * could start). `promoted` is never accepted from a window (`promote.answer` refuses it): the
 * server settles it from `worktree.promote {requestId}`.
 */
export type PromoteOutcome =
  | { outcome: 'declined' }
  | { outcome: 'promoted'; worktreeId: string }
  | { outcome: 'failed'; error: string }

/**
 * What a window answers itself (`promote.answer`): a decline, its claimant's failure before its
 * promote starts, or `unknown-worktree` (it doesn't list the worktree; silent, no dialog: once
 * every listening window has said so, the request fails).
 */
export type PromoteWindowAnswer = { outcome: 'declined' } | { outcome: 'failed'; error: string } | { outcome: 'unknown-worktree' }

/** `promote.claim`'s answer: `claimToken` (when accepted) lets a new connection of the claimant take the claim back */
export interface PromoteClaimResult {
  accepted: boolean
  claimToken?: string
}
