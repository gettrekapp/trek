// The pull request watch (phase 5c-1; plugins P3): every few minutes the server asks the provider of
// each watched branch's linked PR (a plugin's PrServerProvider; GitHub's goes through gh) about it,
// compares it with the last poll (src/shared/prWatch.ts) and reports what changed: a prompt queued on the worktree's newest agent session, and a notice on the worktree that the
// `attention` topic lists. Nothing starts a session. A watch is the branch's `prWatch` field: it
// is saved with the project, so it survives a restart, and its `seen` keeps a restart from reporting
// anything twice. Merged or closed is reported, then the watch turns itself off.
// W3b: review events (approved, changes requested) never reach the user: they go to onPrEvent only.
// W5: so does `opened`, once per link `branch.setPr` set (BranchData.prOpenPending), on its first read.
import type { BranchData, PrNotice, PrSeen, Project, Repository, Worktree } from '../../../src/shared/model/types'
import { noticeText, opensNow, promptText, reportedEvents, watchStep, type PrEvent, type PrView, type PromptOutcome, type ReportedPrEvent } from '../../../src/shared/prWatch.ts'
import { prOwner, safeParse, type ParsedPr } from '../../../src/shared/plugins/pullRequests.ts'
import type { PrServerProvider } from '../../../src/shared/plugins/server.ts'
import type { ActivityEvent } from '../../../src/shared/plugins/activity.ts'
import type { HistoryStore } from '../history/store.ts'
import { BY_TREK, recordHistory } from '../history/record.ts'
import { recordSessionStarted } from '../history/sessionRecorder.ts'
import type { ProjectState } from '../projects/state.ts'
import { MAX_QUEUE_LENGTH } from '../sessions/limits.ts'

/** Between rounds of polls */
export const PR_POLL_MS = 3 * 60_000
/** Between sign-in checks (each provider's `available`), signed in or not */
export const SIGN_IN_RECHECK_MS = 10 * 60_000
/** `ready` waits at most this long for the first check: a slow provider never holds up the server's start */
export const SIGN_IN_READY_MS = 3000
/** Failed polls in a row before the worktree gets a "can't be read" notice */
export const FAILS_BEFORE_NOTICE = 3
/** A failure's reason in that notice is cut to this many characters */
const MAX_REASON = 120
/** A session a report starts: its terminal's size until a client shows it (as a workflow's) */
const SESSION_COLS = 120
const SESSION_ROWS = 32

/**
 * `TREK_SERVER_PR_POLL_MS` from the server's environment, for the smokes: a whole number of
 * milliseconds, at least 1000. Anything else (or none) is the default.
 */
export function pollMsFromEnv(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined
  const ms = Number(value)
  return ms >= 1000 ? ms : undefined
}

export interface ScheduledJob {
  cancel(): void
}

export interface PrWatcherDeps {
  projects: ProjectState
  /**
   * The SessionManager's: queues a prompt (throws when the queue is full or the session is gone), and republishes
   * `attention`. A report loads an unloaded worktree (its sessions resume) and, with no session to queue on, starts one
   * with the prompt as its first message: both optional (without them the notice alone reports it)
   */
  sessions: {
    enqueue(p: { projectId: string; sessionId: string; text: string }): unknown
    refreshAttention(): void
    loadWorktree?(p: { projectId: string; worktreeId: string }): unknown
    start?(p: { projectId: string; worktreeId: string; title: string; initialMessage: string; cols: number; rows: number }): { sessionId: string }
  }
  /** The PR providers: those on for a project (its links are polled through them), and every registered one (their sign-ins are checked) */
  providers: { forProject(projectId: string): PrServerProvider[]; all(): PrServerProvider[] }
  /** The worktree history: a watch ended by a merge or close is recorded (as Trek) */
  history?: HistoryStore
  /** Whether some provider is signed in changed: the server tells every connection (`integrations.changed` `{prWatch}`) */
  onAvailability?: (available: boolean) => void
  /** A round found something to report (its notice is set): the push (6b) */
  onReport?: (p: { projectId: string; projectName: string; worktreeId: string; events: readonly ReportedPrEvent[] }) => void
  /** Core's activity feed (campsite part 2): checks passed or failed, merged or closed */
  activity?: { emit(event: ActivityEvent): void }
  /**
   * W3a: whether the project has an enabled PR-triggered workflow. While it has, every PR linked on a
   * checked-out branch is polled, watched or not; an unwatched one only reports to onPrEvent
   */
  quietTargets?: (projectId: string) => boolean
  /** W3a: every event a poll finds, watched PRs' and quiet ones' (the workflows' PR triggers); W3b: approved and changesRequested come only here */
  onPrEvent?: (e: { projectId: string; repoId: string; branch: string; url: string; event: PrEvent }) => void
  /**
   * 2c-2a: the project as the triggers read it (home's rows and its workers': server.ts's `combined`). A branch checked
   * out on a worker is polled and its events reach onPrEvent; its prompts and notices stay on home's own worktrees
   * (none for a worker's branch). Absent: the saved project
   */
  view?: (projectId: string) => Project
  /**
   * 2c-2a: the hub's: whether a project's worker is up. While one isn't (or the view is home's saved project, decorate's
   * fallback), a branch no row has may be on it: its `seen` is kept. Absent: a worker is up when the view says connected
   */
  workerState?: (projectId: string, workerId: string) => 'online' | 'offline' | 'gone'
  pollMs?: number
  recheckMs?: number
  now?: () => number
  schedule?: (fn: () => void | Promise<void>, ms: number) => ScheduledJob
}

/** One watched branch, as a round found it. */
export interface Target {
  projectId: string
  repoId: string
  branch: string
  url: string
  number: number
  label: string
  providerId: string
}

/** A poll's identity: the URL too, so a PR re-linked mid-poll gets its own (baseline) poll at once. */
const keyOf = (t: Target): string => JSON.stringify([t.projectId, t.repoId, t.branch, t.url])

/** The worktree that has `branch` checked out (and is still on disk). */
function worktreeOn(repo: Repository, branch: string): Worktree | undefined {
  return repo.worktrees.find((w) => w.branch === branch && !w.missing)
}

/** The branch's link as a target, when a provider on for its project owns it */
function targetOf(projectId: string, repo: Repository, branch: string, url: string, providers: readonly PrServerProvider[]): Target | undefined {
  const owner = prOwner(providers, url)
  const parsed = owner && safeParse(owner, url)
  if (!owner || !parsed || parsed.url !== url) return undefined
  return { projectId, repoId: repo.id, branch, url, number: parsed.number, label: parsed.label, providerId: owner.id }
}

/** Every watched branch checked out in a worktree whose link a provider on for its project owns. */
export function watchTargets(projects: Iterable<Project>, providersFor: (projectId: string) => readonly PrServerProvider[]): Target[] {
  const out: Target[] = []
  for (const project of projects) {
    const providers = providersFor(project.id)
    if (providers.length === 0) continue
    for (const repo of project.repositories) {
      for (const [branch, data] of Object.entries(repo.branchData)) {
        if (!data.prWatch || !data.pr || !worktreeOn(repo, branch)) continue
        const target = targetOf(project.id, repo, branch, data.pr, providers)
        if (target) out.push(target)
      }
    }
  }
  return out
}

/**
 * W3a: every unwatched branch with a linked PR, checked out in a worktree, owned by a provider on for
 * its project, in a project `listening` says has a PR-triggered workflow
 */
export function quietPrTargets(projects: Iterable<Project>, providersFor: (projectId: string) => readonly PrServerProvider[], listening: (projectId: string) => boolean): Target[] {
  const out: Target[] = []
  for (const project of projects) {
    if (!listening(project.id)) continue
    const providers = providersFor(project.id)
    if (providers.length === 0) continue
    for (const repo of project.repositories) {
      for (const [branch, data] of Object.entries(repo.branchData)) {
        if (data.prWatch || !data.pr || !worktreeOn(repo, branch)) continue
        const target = targetOf(project.id, repo, branch, data.pr, providers)
        if (target) out.push(target)
      }
    }
  }
  return out
}

/** The first line of a failure, cut short, for a notice. */
function shortReason(message: string): string {
  const line = message.split('\n')[0].trim() || 'the read failed'
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line
}

export class PrWatcher {
  private readonly deps: PrWatcherDeps
  private readonly now: () => number
  private readonly schedule: NonNullable<PrWatcherDeps['schedule']>
  /** Provider id → signed in, as of the last check */
  private readonly signedIn = new Map<string, boolean>()
  /** The sign-in check running now: every caller meanwhile shares it, so one change is told once */
  private signInCheck: Promise<boolean> | undefined
  private pollJob: ScheduledJob | undefined
  private recheckJob: ScheduledJob | undefined
  private stopped = false
  /** Aborted by stop(): stops any provider read still running */
  private readonly abort = new AbortController()
  /** Polls running now (keyOf): a poll asked for meanwhile is skipped */
  private readonly inFlight = new Set<string>()
  /** The last failure logged per poll key, so a lasting one is logged once */
  private readonly lastError = new Map<string, string>()
  /** Failed polls in a row per key */
  private readonly failures = new Map<string, number>()
  /** The "can't be read" notice raised per key (its `at`), withdrawn by the next good poll */
  private readonly unreadable = new Map<string, number>()
  /** Provider id and PR URL → a read (get_pull_request) running now: callers meanwhile share it */
  private readonly reads = new Map<string, Promise<PrView>>()
  /**
   * W3a: what each quiet poll (keyOf) saw last, in memory only: after a restart the first poll is a baseline.
   * A PR going from watched to quiet (or a pause in listening) starts a new baseline too: at most one round
   * of changes is lost for the triggers
   */
  private readonly quietSeen = new Map<string, PrSeen>()
  /** W3a: quiet polls whose PR was merged or closed: not polled again until the link changes */
  private readonly quietEnded = new Set<string>()
  /**
   * W3a: watched PRs (keyOf) polled since this server started. The first poll of each is the triggers'
   * baseline (spec §4, §7): its events go to the user as today, never to onPrEvent
   */
  private readonly triggerBaselined = new Set<string>()
  /** Settles once the first sign-in check has answered, or after SIGN_IN_READY_MS; never rejects */
  readonly ready: Promise<void>
  private readonly firstCheck: Promise<boolean>

  constructor(deps: PrWatcherDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.schedule =
      deps.schedule ??
      ((fn, ms) => {
        const timer = setTimeout(() => void fn(), ms)
        timer.unref()
        return { cancel: () => clearTimeout(timer) }
      })
    this.firstCheck = this.checkSignIn()
    this.ready = Promise.race([
      this.firstCheck.then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, SIGN_IN_READY_MS).unref())
    ])
  }

  private providerFor(target: Pick<Target, 'projectId' | 'providerId'>): PrServerProvider | undefined {
    return this.deps.providers.forProject(target.projectId).find((p) => p.id === target.providerId)
  }

  /** Some provider is signed in (as of the last check): the welcome lists `prWatch` */
  available(): boolean {
    return [...this.signedIn.values()].some(Boolean)
  }

  /** This provider is signed in (as of the last check) */
  availableFor(providerId: string): boolean {
    return this.signedIn.get(providerId) === true
  }

  start(): void {
    void this.firstCheck.then(() => {
      this.nextRound()
      this.nextRecheck()
    })
  }

  stop(): void {
    this.stopped = true
    this.pollJob?.cancel()
    this.recheckJob?.cancel()
    this.abort.abort()
  }

  /** A watch was turned on (or its PR changed): poll it now rather than at the next round. */
  pollSoon(projectId: string, repoId: string, branch: string): void {
    const target = watchTargets([this.viewOf(projectId)], (id) => this.deps.providers.forProject(id)).find((t) => t.repoId === repoId && t.branch === branch)
    if (target && this.availableFor(target.providerId)) void this.poll(target)
  }

  /**
   * A branch's watch ended (turned off, its PR changed, or merged): its failure count, logged
   * failure and "can't be read" mark go, so a watch turned back on counts afresh and can raise a
   * new notice.
   */
  forget(projectId: string, repoId: string, branch: string): void {
    this.forgetKeys((key) => {
      const [p, r, b] = JSON.parse(key) as string[]
      return p === projectId && r === repoId && b === branch
    })
  }

  private forgetKeys(drop: (key: string) => boolean): void {
    for (const map of [this.failures, this.lastError, this.unreadable]) {
      for (const key of [...map.keys()]) if (drop(key)) map.delete(key)
    }
  }

  /** Clears a worktree's notice (`prWatch.dismiss`). */
  dismiss(projectId: unknown, worktreeId: string): void {
    this.deps.projects.apply(
      projectId,
      (d) => {
        for (const r of d.repositories) for (const w of r.worktrees) if (w.id === worktreeId) delete w.prNotice
      },
      { persist: false }
    )
    this.deps.sessions.refreshAttention()
  }

  /**
   * Reads a pull request now through its provider, for the MCP tool get_pull_request, shared by
   * callers while it runs. It changes nothing a watch remembers (`seen`, failures, notices). Rejects
   * with the first line of the failure; NOT_SIGNED_IN re-checks the sign-in, as a failed poll does.
   */
  read(provider: PrServerProvider, pr: ParsedPr): Promise<PrView> {
    const key = `${provider.id} ${pr.url}`
    let running = this.reads.get(key)
    if (!running) {
      running = provider
        .read(pr, this.abort.signal)
        .catch((err: unknown) => {
          if ((err as { code?: unknown })?.code === 'NOT_SIGNED_IN') void this.checkSignIn()
          throw new Error(shortReason(err instanceof Error ? err.message : String(err)))
        })
        .finally(() => this.reads.delete(key))
      this.reads.set(key, running)
    }
    return running
  }

  /**
   * Asks every registered provider whether it is signed in, and tells onAvailability when whether
   * any is changed. It runs at start, every SIGN_IN_RECHECK_MS signed in or not (so a sign-out is
   * noticed with nothing watched), and after a read fails with NOT_SIGNED_IN. Callers while one runs
   * share it. Resolves `available()`.
   */
  checkSignIn(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(this.available())
    this.signInCheck ??= this.askSignIn().finally(() => (this.signInCheck = undefined))
    return this.signInCheck
  }

  private async askSignIn(): Promise<boolean> {
    const providers = this.deps.providers.all()
    const answers = await Promise.all(
      providers.map(async (provider) => {
        try {
          return (await provider.available(this.abort.signal)) === true
        } catch {
          return false
        }
      })
    )
    if (this.stopped) return this.available()
    const before = this.available()
    const ids = new Set(providers.map((p) => p.id))
    for (const id of [...this.signedIn.keys()]) if (!ids.has(id)) this.signedIn.delete(id)
    providers.forEach((provider, i) => {
      const now = answers[i]
      if (this.signedIn.get(provider.id) === now) return
      // The first answer is logged only when signed in (as the first signed-out one was not told before).
      if (now || this.signedIn.has(provider.id)) {
        console.log(now ? `[prWatch] ${provider.id} is signed in: its pull requests can be watched` : `[prWatch] ${provider.id} is not signed in: its pull requests are not watched`)
      }
      this.signedIn.set(provider.id, now)
    })
    const after = this.available()
    if (after !== before) this.deps.onAvailability?.(after)
    return after
  }

  private nextRound(): void {
    if (this.stopped) return
    this.pollJob = this.schedule(() => this.round(), this.deps.pollMs ?? PR_POLL_MS)
  }

  private nextRecheck(): void {
    if (this.stopped) return
    this.recheckJob = this.schedule(async () => {
      try {
        await this.checkSignIn()
      } finally {
        this.nextRecheck()
      }
    }, this.deps.recheckMs ?? SIGN_IN_RECHECK_MS)
  }

  /**
   * One round: forgets what unwatchable branches saw (and the failures of branches no longer
   * watched, however their watch ended), then polls every watched branch, one at a time, then (W3a)
   * every quiet one a PR-triggered workflow is listening for.
   */
  async round(): Promise<void> {
    try {
      this.forgetUnpolled()
      // 2c-2a: a branch checked out on a worker (the view) is polled too
      const views = this.allViews()
      const targets = watchTargets(views, (id) => this.deps.providers.forProject(id))
      const quiet = this.deps.quietTargets ? quietPrTargets(views, (id) => this.deps.providers.forProject(id), (id) => this.listening(id)) : []
      const quietKeys = new Set(quiet.map(keyOf))
      const live = new Set([...targets.map(keyOf), ...quietKeys])
      this.forgetKeys((key) => !live.has(key) && !this.inFlight.has(key))
      for (const key of [...this.quietSeen.keys()]) if (!quietKeys.has(key)) this.quietSeen.delete(key)
      for (const key of [...this.quietEnded]) if (!quietKeys.has(key)) this.quietEnded.delete(key)
      // A PR no longer watched (watch off or ended, worktree gone): its next watched poll is a baseline
      // again, even while it is polled quietly, so a re-watch never fires what a quiet poll already did.
      // (So watched → unwatched, and a pause in listening, each lose at most one round of changes.)
      const watchedKeys = new Set(targets.map(keyOf))
      for (const key of [...this.triggerBaselined]) if (!watchedKeys.has(key)) this.triggerBaselined.delete(key)
      for (const target of targets) {
        if (this.stopped) return
        if (!this.availableFor(target.providerId)) continue
        try {
          await this.poll(target)
        } catch (err) {
          console.warn(`[prWatch] polling ${target.url} failed: ${(err as Error).message}`)
        }
      }
      for (const target of quiet) {
        if (this.stopped) return
        if (!this.availableFor(target.providerId) || this.quietEnded.has(keyOf(target))) continue
        try {
          await this.pollQuiet(target)
        } catch (err) {
          console.warn(`[prWatch] polling ${target.url} failed: ${(err as Error).message}`)
        }
      }
    } catch (err) {
      console.warn(`[prWatch] a round failed: ${(err as Error).message}`)
    } finally {
      this.nextRound()
    }
  }

  /** W3a: the project has a PR-triggered workflow (a failing check counts as none) */
  private listening(projectId: string): boolean {
    try {
      return this.deps.quietTargets?.(projectId) === true
    } catch (err) {
      console.warn(`[prWatch] quietTargets(${projectId}) failed: ${(err as Error).message}`)
      return false
    }
  }

  /**
   * W3a: polls an unwatched PR for the workflows' PR triggers. The first poll is a baseline (it reports
   * nothing, even merged); later ones report their events to onPrEvent only: no prompt, no notice, no
   * push, no history, nothing saved. Merged or closed ends its polls until the link changes. A failure is
   * logged once while it lasts, and NOT_SIGNED_IN re-checks the sign-in, as a watched poll does.
   */
  private async pollQuiet(target: Target): Promise<void> {
    const key = keyOf(target)
    if (this.inFlight.has(key) || this.stopped) return
    this.inFlight.add(key)
    try {
      const provider = this.providerFor(target)
      if (!provider) return
      let view: PrView
      try {
        view = await provider.read({ url: target.url, number: target.number, label: target.label }, this.abort.signal)
        if (this.stopped) return
      } catch (err) {
        if (this.stopped) return
        const message = err instanceof Error ? err.message : String(err)
        if (this.lastError.get(key) !== message) {
          this.lastError.set(key, message)
          console.warn(`[prWatch] reading ${target.url}: ${message}`)
        }
        if ((err as { code?: unknown })?.code === 'NOT_SIGNED_IN') await this.checkSignIn()
        return
      }
      this.lastError.delete(key)
      if (!this.stillQuiet(target)) return
      this.openedOnce(target, view)
      const before = this.quietSeen.get(key)
      const step = watchStep(before, view)
      if (step.stop) {
        this.quietSeen.delete(key)
        this.quietEnded.add(key)
      } else {
        this.quietSeen.set(key, step.seen)
      }
      if (before) this.emitEvents(target, step.events)
    } finally {
      this.inFlight.delete(key)
    }
  }

  /**
   * W5: the workflows' `opened` event for a quiet poll, once per link `branch.setPr` set: a read of that PR that is
   * open, within PR_OPENED_WINDOW_MS of the link, emits it, and any read clears the marker (saved with the project, so a restart never repeats it). Not held
   * back by the W3a baseline. (A watched poll does the same inside apply(), in its own save.)
   */
  private openedOnce(target: Target, view: PrView): void {
    const pending = (d: Project): BranchData | undefined => {
      const repo = d.repositories.find((r) => r.id === target.repoId)
      const data = repo && Object.hasOwn(repo.branchData, target.branch) ? repo.branchData[target.branch] : undefined
      return data && data.pr === target.url && (data.prOpenPending !== undefined || data.prOpenPendingAt !== undefined) ? data : undefined
    }
    let fire = false
    try {
      // Read first: nothing pending (every poll but one) changes and copies nothing
      if (!pending(this.deps.projects.require(target.projectId))) return
      this.deps.projects.apply(target.projectId, (d) => {
        const data = pending(d)
        if (!data) return
        fire = opensNow(data, target.url, view.state, this.now())
        delete data.prOpenPending
        delete data.prOpenPendingAt
      })
    } catch {
      return // the project is gone
    }
    if (fire) this.emitEvents(target, [{ kind: 'opened' }])
  }

  /** After the await: still linked to this URL, still unwatched, still checked out, still listened for */
  private stillQuiet(target: Target): boolean {
    try {
      const repo = this.deps.projects.require(target.projectId).repositories.find((r) => r.id === target.repoId)
      const data = repo && Object.hasOwn(repo.branchData, target.branch) ? repo.branchData[target.branch] : undefined
      return !!repo && data?.pr === target.url && !data.prWatch && this.checkedOut(target.projectId, target.repoId, target.branch) && this.listening(target.projectId)
    } catch {
      return false // the project is gone
    }
  }

  /** W3a: a poll's events, to the workflows' PR triggers */
  private emitEvents(target: Target, events: readonly PrEvent[]): void {
    for (const event of events) {
      try {
        this.deps.onPrEvent?.({ projectId: target.projectId, repoId: target.repoId, branch: target.branch, url: target.url, event })
      } catch (err) {
        console.warn(`[prWatch] onPrEvent failed for ${target.url}: ${(err as Error).message}`)
      }
    }
  }

  /**
   * A watched branch with no worktree (removed, or missing from disk) is not polled; its `seen`
   * is dropped, so when a worktree has it again the next poll is a fresh baseline rather than a
   * report of everything that happened meanwhile.
   */
  private forgetUnpolled(): void {
    for (const project of this.deps.projects.all()) {
      // 2c-2a: a branch checked out on a worker is still polled: its seen stays
      const view = this.deps.view ? this.viewOf(project.id) : project
      // 2c-2a: a worker's rows may be missing from the view: nothing is known gone until they are all there
      if (this.workerRowsUnknown(project, view)) continue
      const gone = (repoId: string, branch: string): boolean => {
        const repo = view.repositories.find((r) => r.id === repoId)
        return !repo || !worktreeOn(repo, branch)
      }
      const stale = project.repositories.some((r) => Object.entries(r.branchData).some(([b, d]) => d.prWatch?.seen && gone(r.id, b)))
      if (!stale) continue
      this.deps.projects.apply(project.id, (d) => {
        for (const r of d.repositories) {
          for (const [b, data] of Object.entries(r.branchData)) if (data.prWatch?.seen && gone(r.id, b)) data.prWatch = {}
        }
      })
    }
  }

  /**
   * 2c-2a: whether the view may lack a worker's rows: a worker not online (offline before its first snapshot has none),
   * or no `workerStatus` (decorate's fallback publishes home's saved project)
   */
  private workerRowsUnknown(project: Project, view: Project): boolean {
    const workers = project.workers ?? []
    if (workers.length === 0 || !this.deps.view) return false
    if (!view.workerStatus) return true
    return workers.some((w) => (this.deps.workerState ? this.deps.workerState(project.id, w.id) : view.workerStatus?.[w.id]?.state === 'connected' ? 'online' : 'offline') !== 'online')
  }

  /** 2c-2a: a project as the "is the branch checked out" tests read it */
  private viewOf(projectId: string): Project {
    return this.deps.view ? this.deps.view(projectId) : this.deps.projects.require(projectId)
  }

  private allViews(): Project[] {
    const all = [...this.deps.projects.all()]
    return this.deps.view ? all.map((p) => this.viewOf(p.id)) : all
  }

  /** 2c-2a: the branch is checked out on home or a worker (the view), still on disk */
  private checkedOut(projectId: string, repoId: string, branch: string): boolean {
    try {
      const repo = this.viewOf(projectId).repositories.find((r) => r.id === repoId)
      return !!repo && !!worktreeOn(repo, branch)
    } catch {
      return false // the project is gone
    }
  }

  /**
   * Asks the PR's provider about it and applies what changed. A failure is logged (once while it
   * lasts), the watch stays as it was, and the sign-in is re-checked only when the provider says
   * NOT_SIGNED_IN (a network blip or one unreadable PR leaves the capability alone). A read stopped
   * by stop() is not a failure. FAILS_BEFORE_NOTICE
   * failures in a row raise a "can't be read" notice on the worktree, once, until a poll succeeds.
   */
  async poll(target: Target): Promise<void> {
    const key = keyOf(target)
    if (this.inFlight.has(key) || this.stopped) return
    this.inFlight.add(key)
    try {
      const provider = this.providerFor(target)
      if (!provider) return // its plugin was turned off meanwhile
      let view: PrView
      try {
        view = await provider.read({ url: target.url, number: target.number, label: target.label }, this.abort.signal)
        if (this.stopped) return
      } catch (err) {
        if (this.stopped) return
        const message = err instanceof Error ? err.message : String(err)
        this.failed(target, key, message)
        if ((err as { code?: unknown })?.code === 'NOT_SIGNED_IN') await this.checkSignIn()
        return
      }
      this.lastError.delete(key)
      this.failures.delete(key)
      this.apply(target, key, view, provider)
    } finally {
      this.inFlight.delete(key)
    }
  }

  private failed(target: Target, key: string, message: string): void {
    if (this.lastError.get(key) !== message) {
      this.lastError.set(key, message)
      console.warn(`[prWatch] reading ${target.url}: ${message}`)
    }
    const count = (this.failures.get(key) ?? 0) + 1
    this.failures.set(key, count)
    if (count !== FAILS_BEFORE_NOTICE) return
    const worktree = this.worktreeOf(target)
    if (!worktree) return
    const notice: PrNotice = { title: `PR ${target.label}`, text: `Can’t be read: ${shortReason(message)}`, url: target.url, at: this.now() }
    if (this.setNotice(target, worktree.id, notice)) this.unreadable.set(key, notice.at)
  }

  private worktreeOf(target: Target): Worktree | undefined {
    try {
      const repo = this.deps.projects.require(target.projectId).repositories.find((r) => r.id === target.repoId)
      return repo && worktreeOn(repo, target.branch)
    } catch {
      return undefined // the project is gone
    }
  }

  /** Sets (or, with undefined, clears) a worktree's notice and republishes `attention`; false if the project is gone. */
  private setNotice(target: Target, worktreeId: string, notice: PrNotice | undefined, only?: (current: PrNotice | undefined) => boolean): boolean {
    try {
      this.deps.projects.apply(
        target.projectId,
        (d) => {
          for (const r of d.repositories) {
            for (const w of r.worktrees) {
              if (w.id !== worktreeId || (only && !only(w.prNotice))) continue
              if (notice) w.prNotice = notice
              else delete w.prNotice
            }
          }
        },
        { persist: false }
      )
    } catch {
      return false
    }
    this.deps.sessions.refreshAttention()
    return true
  }

  /**
   * Re-reads the branch after the await: a watch turned off, a PR changed, or the worktree gone
   * meanwhile is left alone (its `seen` does not move, so nothing is lost; the next round's
   * forgetUnpolled drops it if the worktree stays gone).
   */
  private apply(target: Target, key: string, view: PrView, provider: PrServerProvider): void {
    const unreadableAt = this.unreadable.get(key)
    if (unreadableAt !== undefined) {
      this.unreadable.delete(key)
      const worktree = this.worktreeOf(target)
      // Readable again: the "can't be read" notice goes, unless something replaced it.
      if (worktree) this.setNotice(target, worktree.id, undefined, (n) => n?.at === unreadableAt && n.url === target.url)
    }
    let events: PrEvent[] = []
    let ended: 'merged' | 'closed' | undefined
    let opened = false
    try {
      // 2c-2a: read before the apply: the view is built from the saved project, not the draft
      const checkedOut = this.checkedOut(target.projectId, target.repoId, target.branch)
      const applied = this.deps.projects.apply(target.projectId, (d): { events: PrEvent[]; ended?: 'merged' | 'closed'; opened?: boolean } => {
        const repo = d.repositories.find((r) => r.id === target.repoId)
        const data = repo && Object.hasOwn(repo.branchData, target.branch) ? repo.branchData[target.branch] : undefined
        if (!repo || !data?.prWatch || data.pr !== target.url || !checkedOut) return { events: [] }
        // W5: the opened event, once per link branch.setPr set (see openedOnce), cleared in this same save
        const fire = opensNow(data, target.url, view.state, this.now())
        delete data.prOpenPending
        delete data.prOpenPendingAt
        const step = watchStep(data.prWatch.seen, view)
        if (step.stop) {
          delete data.prWatch
          this.forgetKeys((k) => k === key)
          return { events: step.events, ended: view.state === 'MERGED' ? 'merged' : 'closed', opened: fire }
        }
        data.prWatch = { seen: step.seen }
        return { events: step.events, opened: fire }
      })
      events = applied.events
      ended = applied.ended
      opened = applied.opened === true
    } catch {
      return // the project is gone
    }
    // W5: opened goes to the triggers at once (nothing below can lose it), whatever the W3a baseline: it is its own once-only mark
    if (opened) this.emitEvents(target, [{ kind: 'opened' }])
    if (ended) recordHistory({ history: this.deps.history }, target.projectId, target.repoId, target.branch, [{ kind: 'prWatch.off', to: { text: ended } }], BY_TREK)
    const fact = { projectId: target.projectId, at: this.now(), repoId: target.repoId, branch: target.branch, url: target.url }
    for (const e of events) {
      if (e.kind === 'checksPassed' || e.kind === 'checksFailed') this.deps.activity?.emit({ kind: 'pr.checks', ...fact, result: e.kind === 'checksPassed' ? 'passed' : 'failed', headSha: view.headSha })
    }
    if (ended) this.deps.activity?.emit({ kind: 'pr.ended', ...fact, result: ended })
    // W3b: approved and changes requested are the workflows' only: no prompt, notice or push
    const reported = reportedEvents(events)
    if (reported.length > 0) this.report(target, reported, provider)
    // W3a: a watched PR's events start PR-triggered workflows too, except on its first poll since this
    // server started: that one is the triggers' baseline (a PR already merged is still reported above)
    const baseline = !this.triggerBaselined.has(key)
    this.triggerBaselined.add(key)
    if (!baseline) this.emitEvents(target, events)
  }

  /**
   * Queues the prompt on the worktree's newest session that has not exited (loading an unloaded worktree
   * first, so its sessions resume), and sets the worktree's notice. The newest session's full queue is
   * reported as such (the prompt is not moved to another session); a session that refuses it otherwise
   * (closed meanwhile) passes it to the next newest. With none left, a new session starts on the prompt;
   * one that can't start leaves the notice alone to report it.
   */
  private report(target: Target, events: ReportedPrEvent[], provider: PrServerProvider): void {
    // apply() ran in this same tick and found the worktree; this guard only covers a future await.
    let worktree = this.worktreeOf(target)
    if (!worktree) return
    // An unloaded worktree's sessions have no agent running: load it, so they resume and the prompt reaches one
    if (!worktree.loaded && this.deps.sessions.loadWorktree) {
      try {
        this.deps.sessions.loadWorktree({ projectId: target.projectId, worktreeId: worktree.id })
      } catch (err) {
        console.warn(`[prWatch] could not load ${worktree.name} for ${target.url}: ${(err as Error).message}`)
      }
      worktree = this.worktreeOf(target)
      if (!worktree) return
    }
    // The provider that read it, even if its plugin was turned off since: `seen` has already moved.
    const text = promptText(target.url, target.label, events, provider.promptHint)
    let outcome: PromptOutcome = 'noSession'
    // Sessions are kept in the order they were started; every v2 session runs an agent (an exited one's
    // agent has ended: a prompt queued there would wait for a restart nobody asked for).
    for (const session of [...worktree.sessions].reverse()) {
      if (session.status === 'exited') continue
      if (session.queue.length >= MAX_QUEUE_LENGTH) {
        outcome = 'queueFull'
        break
      }
      try {
        this.deps.sessions.enqueue({ projectId: target.projectId, sessionId: session.id, text })
        outcome = { queuedFor: session.title }
        break
      } catch (err) {
        console.warn(`[prWatch] could not queue the prompt for ${target.url} on ${session.title}: ${(err as Error).message}`)
      }
    }
    if (outcome === 'noSession') outcome = this.startFor(target, worktree, text) ?? outcome
    this.setNotice(target, worktree.id, { title: `PR ${target.label}`, text: noticeText(events, outcome), url: target.url, at: this.now() })
    try {
      const projectName = [...this.deps.projects.all()].find((p) => p.id === target.projectId)?.name ?? ''
      this.deps.onReport?.({ projectId: target.projectId, projectName, worktreeId: worktree.id, events })
    } catch (err) {
      console.warn('[prWatch] onReport failed', err)
    }
  }

  /** No session took the prompt: a new one in the worktree, with the prompt as its first message (undefined when it can't start) */
  private startFor(target: Target, worktree: Worktree, text: string): PromptOutcome | undefined {
    // Called as a method: the SessionManager's start reads `this`
    if (!this.deps.sessions.start) return undefined
    const title = `PR ${target.label}`
    try {
      const { sessionId } = this.deps.sessions.start({ projectId: target.projectId, worktreeId: worktree.id, title, initialMessage: text, cols: SESSION_COLS, rows: SESSION_ROWS })
      recordSessionStarted({ history: this.deps.history, attribution: BY_TREK }, () => this.deps.projects.require(target.projectId), sessionId)
      return { startedAs: title }
    } catch (err) {
      console.warn(`[prWatch] could not start a session for ${target.url} in ${worktree.name}: ${(err as Error).message}`)
      return undefined
    }
  }
}
