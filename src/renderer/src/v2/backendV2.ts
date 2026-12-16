// A server window's backend: every WindowBackend action as a protocol v2
// request to the window's trek-server. It speaks the legacy store's ids, like
// the components that call it, and maps them to v2 with the projector's
// V2IdMap. Nothing in the store changes ahead of the server (Decision 3 of
// 3c-1): the mirror patch is the answer, and a method that must hand back
// something the patch brings (a new worktree's path, a new session's tab, a
// saved note) waits for it with `whenProjected`, given the rev the response
// reports (`requestWithRev`) when the server sends one.
//
// The methods its callers fire and forget (start, restart, close, load, unload,
// unloadAll) never reject: a refusal goes to `report` (a dialog) and they
// resolve, `start` with null. NOT_CONNECTED is not reported: the window shows
// it is offline, and its commands are disabled.
//
// Pure: the store, the connection, the dialogs and the terminals come in as
// `V2BackendDeps` (built by installV2.ts), so `node --test` covers it.
import type { PromoteOutcome, PromotePlan, PromoteResult } from '../../../shared/promote.ts'
import {
  demotePrompt,
  followPromoteRequests,
  markPromoting,
  promoteErrorText,
  promotePrompt,
  resultNotes,
  PROMOTE_REQUEST_ENDED_IN_TEARDOWN,
  type PromoteFollower
} from './promoteFlow.ts'
import { v2Features, type BackendFeatures } from '../backendFeatures.ts'
import type { PluginPresence } from '../../../shared/plugins/manifest.ts'
import { mergeDraggedOrder, V2_GLOBAL_WORKTREE_ID, v2WorktreeOrder, type V2IdMap } from './projector.ts'
import { selectionOf, selectionReporter, type SelectionState } from './uiSelection.ts'
import { errorCode, errorText, PROMPT_NOT_CONFIRMED, withPromptText } from './errors.ts'
import { CAPABILITY } from '../../../shared/protocolV2.ts'
import { TEARDOWN_REQUEST_TIMEOUT_MS, promoteTeardownFailure, teardownFailed, teardownNote, tornDownBefore, withTeardownBypass, type TeardownItem } from '../../../shared/teardown.ts'
import { ClientError } from '../../../shared/client/connection.ts'
import { primaryWorktreeId } from '../../../shared/repositories.ts'
import { hostKey } from '../../../shared/types.ts'
import type { RowRef, SessionTarget, WindowBackend } from '../backend'
import type { TerminalMeta } from '../store'
import type { EventPayloadsV2, MethodNameV2, MethodParamsV2, MethodResultsV2, TopicRev } from '../../../shared/protocolV2'
import type { RevResult } from '../../../shared/client/connection'
import type { GitWorktreeInfo, ProjectFile, Repository, SessionSelect, SessionType } from '../../../shared/types'
import type { PluginStream } from '../../../shared/plugins/client.ts'
import { createStreamTracker, unavailableStream } from '../plugins/pluginStream.ts'
import { offlineWorkerIds } from './workers.ts'

/** `timeoutMs`: for the long ones (an environment's first boot, a compose run): the SDK's default is a minute */
export type V2Request = <M extends MethodNameV2>(method: M, params: MethodParamsV2[M], options?: { timeoutMs?: number }) => Promise<MethodResultsV2[M]>
/** As V2Request, with the rev the response reports (none from a server older than revs). */
export type V2RequestWithRev = <M extends MethodNameV2>(method: M, params: MethodParamsV2[M]) => Promise<RevResult<M>>

/** The part of the store the backend reads: the projected slice. */
export interface V2BackendState extends SelectionState {
  project: ProjectFile | null
  terminals: Record<string, TerminalMeta>
  terminalOrder: Record<string, string[]>
  terminalQueues: Record<string, string[]>
  loadedWorktrees: Record<string, true>
  hostWorktrees: Record<string, GitWorktreeInfo[]>
}

export interface ConfirmPrompt {
  title: string
  message: string
  detail?: string
  confirmLabel: string
  /** Lets `closeDialog` close it while it is open (an agent's promote request settled elsewhere) */
  dialogId?: string
}

/**
 * The teardown around a worktree's removal (worktreeTeardown.ts). `confirmPlan` asks about the
 * server's plan on a server with `worktreeTeardown`; the other members are the old-server fallback
 * (no `worktreeTeardown`): the plugins' parts (their legacyTeardown), and with `stacks` the dev
 * stack. Each call that reaches the server gets `backend`, the one doing the remove, and sends
 * through it alone.
 */
export interface WorktreeTeardown {
  /** What the plugins tear down themselves (their legacyTeardown: the Colima VM): the confirm's sentence; undefined for nothing */
  pluginPart(info: GitWorktreeInfo, backend: WindowBackend): { notice: string } | undefined
  /**
   * The confirm, with "Also destroy its dev stack" when its stack has run; the stack's name when
   * that is ticked. `stillWanted` false right before the dialog would show: not shown, not confirmed.
   */
  confirm(info: GitWorktreeInfo, prompt: ConfirmPrompt, backend: WindowBackend, stillWanted?: () => boolean): Promise<{ confirmed: boolean; stackName?: string }>
  /** `stack.sh destroy`; shows its own failure (saying the `action` goes on) and never rejects */
  destroyStack(info: GitWorktreeInfo, stackName: string, backend: WindowBackend, action?: 'delete' | 'promote'): Promise<void>
  /** Tears the plugins' parts down through `backend`; shows its own failures and never rejects */
  destroyPluginPart(info: GitWorktreeInfo, backend: WindowBackend): Promise<void>
  /**
   * A fresh `git status` of the worktree on its server (`worktree.dirty`); the cached flag if it
   * can't be read. Rejects, with the text to show, when the server did not answer in time.
   */
  isDirty(info: GitWorktreeInfo, backend: WindowBackend): Promise<boolean>
  /**
   * The confirm on a server that tears down itself (`worktreeTeardown`, plugins E1): the plan's items
   * as a checkbox each (plugins E3), and the participants it could not ask (`unplanned`, plugins E3;
   * none from an older server). The ids to send: the ticked ones; none when not confirmed.
   * `stillWanted` false right before the dialog: not shown, not confirmed.
   */
  confirmPlan(
    prompt: ConfirmPrompt,
    items: readonly TeardownItem[],
    stillWanted?: () => boolean,
    unplanned?: readonly string[]
  ): Promise<{ confirmed: boolean; teardown: string[] }>
}

/** Added to a failed removal's error once its stack or VM is already gone. */
// Old-server fallback (no worktreeTeardown): remove in a later release.
export function tornDownNote(stack: boolean, vm: boolean): string {
  if (stack && vm) return ' Its dev stack and its VM were already removed.'
  if (stack) return ' Its dev stack was already removed.'
  if (vm) return ' Its VM was already removed.'
  return ''
}

/** Delete's confirmation. `also`: what the window's plugins tear down themselves, said (a server without `worktreeTeardown`). */
function removePrompt(info: GitWorktreeInfo, loaded: boolean, dirty: boolean, also?: string): ConfirmPrompt {
  const name = info.branch ?? info.path
  return {
    title: 'Delete Worktree',
    message: `Delete worktree “${name}”?`,
    detail:
      `This runs "git worktree remove" on ${info.path} and deletes the directory. ` +
      `The branch itself is kept. ` +
      (loaded ? 'Its running sessions will be stopped. ' : '') +
      (dirty ? 'This worktree has uncommitted changes — they will be permanently deleted.' : 'Uncommitted changes will block the deletion.') +
      (also ? ` ${also}` : ''),
    confirmLabel: dirty ? 'Delete Worktree & Changes' : 'Delete Worktree'
  }
}

/** The question when git refuses a worktree with changes. */
const discardPrompt = (name: string): ConfirmPrompt => ({
  title: 'Delete Uncommitted Changes',
  message: `“${name}” has uncommitted changes.`,
  detail: 'Deleting this worktree will permanently discard them. This cannot be undone.',
  confirmLabel: 'Delete Changes & Worktree'
})

export interface V2BackendDeps {
  projectId: string
  request: V2Request
  requestWithRev: V2RequestWithRev
  /** The last welcome's capabilities; undefined before the first one */
  capabilities(): readonly string[] | undefined
  /** The last welcome's plugins; undefined before the first one and from a server older than plugins */
  welcomePlugins(): readonly PluginPresence[] | undefined
  /** The last welcome's server name (installable feature plugins 0b: rows that name the server); optional for callers without one */
  welcomeServerName?(): string | undefined
  /** The window's entry is the Local server's: with `local` in the welcome, its paths are this machine's (`v2Features`) */
  localEntry: boolean
  /** The server's events of one name on the window's connection (`docker.log`; the plugins' own); returns the unsubscribe */
  onEvent<E extends keyof EventPayloadsV2>(event: E, listener: (payload: EventPayloadsV2[E]) => void): () => void
  /** The id map of the projection in the store now */
  ids(): V2IdMap | null
  state(): V2BackendState
  /**
   * Resolves with `check()`'s value once the mirror holds `rev` (the response's;
   * exact), or, without one, its first value other than undefined, re-checked
   * on every store change. Undefined if the projection has not caught up in
   * time, or the window left.
   */
  whenProjected<T>(check: () => T | undefined, rev?: TopicRev): Promise<T | undefined>
  /** A terminal entry's size, for a restart; null without an entry */
  termSize(terminalId: string): { cols: number; rows: number } | null
  focus(terminalId: string): void
  setActiveTerminal(worktreeId: string, terminalId: string): void
  confirm(prompt: ConfirmPrompt): Promise<boolean>
  showError(title: string, message: string): Promise<void>
  /** Asks for a path on the server; null when the user cancels */
  promptRepoPath(): Promise<string | null>
  /** The path the server registered for `server.addRepo`'s repo id, once its `server` topic lists it */
  registeredRepoPath(repoId: string): Promise<string | null>
  /** Why the repository can't be removed now, or null */
  removalBlock(repo: Repository): string | null
  /** The teardown for a removed worktree: the plan's confirm, and the old-server fallback */
  teardown: WorktreeTeardown
  /** Shows a failed request a caller fired and forgot (the setter overrides' `report`) */
  report(title: string, err: unknown): void
  /** Shows a failed edit or prompt send; NOT_CONNECTED says it may not have gone through (`editReporter`) */
  reportEdit(title: string, err: unknown, notConfirmed?: string): void
  /** Whether the window has left this project: nothing it still has in flight shows */
  left(): boolean
  /** Closes the confirmation with this `dialogId` if it is open (answered as cancelled) */
  closeDialog(dialogId: string): void
  /** Calls `listener` each time the window's connection comes up (a reconnect too); returns the unsubscribe */
  onConnected(listener: () => void): () => void
  /** Runs `run` when the window leaves the project (before `left()` turns true) */
  onLeave(run: () => void): void
  /** Calls `listener` after each change of the store (`state()`); returns the unsubscribe */
  onStateChange(listener: () => void): () => void
  /** Calls `listener` each time the window gains focus; returns the unsubscribe */
  onWindowFocus(listener: () => void): () => void
  /** Whether the window has the focus now: the user is using it */
  windowFocused(): boolean
  /**
   * Shows a session in this window as a notification click does (its worktree, its tab), waiting for it to appear; never raises the window.
   * `revealOnly`: the terminal is not given the keyboard focus and the session is not marked seen
   */
  selectSession(select: SessionSelect, options?: { revealOnly?: boolean }): void
  /** A failure only a developer sees (the console) */
  log(message: string, err?: unknown): void
  /** Opens a plugin's stream on the window's server entry (pluginStream.ts); absent: every stream closes 4101 */
  openStream?(pluginId: string, name: string, query: Record<string, string>): PluginStream
}

/**
 * A new session's terminal size, before any pane has measured it: the pane's
 * first fit (and `sendV2Size` when it is shown) resizes it.
 */
export const V2_START_SIZE = { cols: 120, rows: 32 }

/**
 * git's refusal to remove a worktree with uncommitted work, inside the server's
 * GIT_ERROR, from a server that sends no `details.reason`. English text: a git
 * in another locale words it differently.
 */
const UNCOMMITTED = /modified or untracked/i

/** The server refused a removal because the worktree has changes: `details.reason`, or git's English text. */
function refusedAsDirty(err: unknown): boolean {
  if (errorCode(err) !== 'GIT_ERROR') return false
  const reason = (err as { details?: { reason?: unknown } }).details?.reason
  return reason === 'dirty' || UNCOMMITTED.test(errorText(err))
}

class TargetError extends Error {
  readonly code = 'NOT_FOUND'
}

/** A W3a call on a server without `workflowTriggers`: refused here, since an older server would ignore `trigger` and `workflowId` */
class NoTriggersError extends Error {
  readonly code = 'BAD_REQUEST'
  constructor() {
    super('This server has no workflow triggers: update it to use them')
  }
}

/** `workflows.ticketStatuses` on a server without `workflowWrites` (W3b): no list, and why; nothing is sent */
const NO_WRITES = "This server can't change tickets: update it"
/** `workflows.ticketSearchProviders` on a server without `workflowExtras` (W7c): no providers, and why; nothing is sent */
const NO_SEARCH = "This server can't search tickets: update it"

const REMOVE_FAILED = 'Could not delete worktree'

/** The machine methods that can run for minutes (a VM's first boot, an image build, a stack's database restore). */
const LONG_MS = 30 * 60_000
/** colima stop and delete, a stack's down and destroy (each Ctrl-C's a running up and waits up to a minute) */
const SLOW_MS = 10 * 60_000
const PROMOTE_FAILED = 'Could not promote worktree'
const DEMOTE_FAILED = 'Could not move the branch to a worktree'
/** docker start, stop and restart (the server gives docker two minutes) */
const CONTAINER_MS = 3 * 60_000

const NOT_REGISTERED = "Registered on the server but it isn't visible here yet — try again."

export function createV2Backend(deps: V2BackendDeps): WindowBackend {
  /** The plugins' open streams, closed when the window leaves */
  const streams = createStreamTracker()
  deps.onLeave(() => streams.closeAll())
  const { projectId, request, requestWithRev } = deps
  const ids = (): V2IdMap => deps.ids() ?? { worktrees: {}, sessions: {}, legacyByWorktree: {} }

  /** The v2 worktree of a legacy instance id (a primary id for a main checkout). */
  const worktreeOf = (legacyId: string): string => {
    const ref = ids().worktrees[legacyId]
    if (!ref) throw new TargetError(`No worktree ${legacyId} in this project`)
    return ref.worktreeId
  }
  /** The legacy instance id of a v2 id or of an instance id (a primary id is never a v2 id) */
  const legacyOf = (id: string): string | undefined => (ids().worktrees[id] ? id : ids().legacyByWorktree[id])
  /** The v2 worktree a row names, never looked up by path; refused here, nothing sent, when the projection doesn't know it */
  const worktreeAt = (ref: RowRef): string => {
    const legacyId = legacyOf(ref.worktreeId)
    if (legacyId === undefined) throw new TargetError(`No worktree ${ref.worktreeId} in this project`)
    return worktreeOf(legacyId)
  }
  const session = (terminalId: string): { projectId: string; sessionId: string } => ({ projectId, sessionId: terminalId })

  const report = (title: string, err: unknown): void => {
    if (errorCode(err) !== 'NOT_CONNECTED') deps.report(title, err)
  }
  /** Runs a fire-and-forget method: a failure is reported, and it resolves with `fallback`. */
  const reported = async <T>(title: string, fallback: T, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (err) {
      report(title, err)
      return fallback
    }
  }

  /** Waits for the new session's tab, then makes it the worktree's active one, as legacy does. */
  const showStarted = async ({ result, rev }: RevResult<'session.start'>): Promise<string> => {
    const { sessionId } = result
    const meta = await deps.whenProjected(() => deps.state().terminals[sessionId], rev)
    if (meta) deps.setActiveTerminal(meta.worktreeId, sessionId)
    return sessionId
  }

  /** The Global starts in flight, one per session type ('' for none): a double press starts one tab, not two */
  const globalStarts = new Map<string, Promise<string | null>>()
  const startGlobal = (sessionType?: SessionType): Promise<string | null> => {
    const key = sessionType?.id ?? ''
    let started = globalStarts.get(key)
    if (!started) {
      started = requestWithRev('session.start', {
        projectId,
        worktreeId: null,
        ...(sessionType ? { sessionTypeId: sessionType.id } : {}),
        ...V2_START_SIZE
      })
        .then(showStarted)
        .finally(() => {
          globalStarts.delete(key)
        })
      globalStarts.set(key, started)
    }
    return started
  }

  const repoOf = (repoId: string): Repository | undefined =>
    deps.state().project?.repositories.find((r) => r.id === repoId)

  /** A legacy instance's path in the projected project (a primary id is its repository's main checkout). */
  const instancePath = (legacyId: string): string | undefined => {
    for (const repo of deps.state().project?.repositories ?? []) {
      if (primaryWorktreeId(repo.id) === legacyId) return repo.path
      const found = repo.worktrees.find((w) => w.id === legacyId)
      if (found) return found.path
    }
    return undefined
  }

  const removeWorktree = async (worktreeId: string, force: boolean): Promise<void> => {
    await request('worktree.remove', { projectId, worktreeId, force })
  }

  const branchRef = (repoId: string, branch: string) => ({ projectId, repoId, branch })

  let promoteFollower: PromoteFollower | null = null
  let followingSelection = false
  let features: { caps: readonly string[] | undefined; value: BackendFeatures } | null = null
  const can = (capability: string): boolean => deps.capabilities()?.includes(capability) ?? false
  const needTriggers = (): void => {
    if (!can(CAPABILITY.workflowTriggers)) throw new NoTriggersError()
  }
  const currentFeatures = (): BackendFeatures => {
    const caps = deps.capabilities()
    if (!features || features.caps !== caps) features = { caps, value: v2Features(caps, { localEntry: deps.localEntry }) }
    return features.value
  }

  /**
   * Delete on a server with `worktreeTeardown` (plugins E1): the plan's items in the confirm; the
   * chosen ids go with worktree.remove, which runs them before git's removal and, unforced, refuses
   * a worktree with changes before anything goes. The discard question then forces with the same ids.
   */
  const removeThroughPlan = async (info: GitWorktreeInfo, worktreeId: string, legacyId: string): Promise<void> => {
    const dirty = info.dirty ?? false
    const loaded = deps.state().loadedWorktrees[legacyId] === true
    const name = info.branch ?? info.path
    let items: readonly TeardownItem[]
    let unplanned: readonly string[]
    try {
      ;({ items, unplanned = [] } = await request('worktree.teardownPlan', { projectId, worktreeId, op: 'remove' }))
    } catch (err) {
      await deps.showError(REMOVE_FAILED, errorText(err))
      return
    }
    const { confirmed, teardown } = await deps.teardown.confirmPlan(removePrompt(info, loaded, dirty), items, undefined, unplanned)
    if (!confirmed) return
    const send = (force: boolean, ids: readonly string[]): Promise<unknown> =>
      request(
        'worktree.remove',
        { projectId, worktreeId, force, ...(ids.length > 0 ? { teardown: [...ids] } : {}) },
        ids.length > 0 ? { timeoutMs: TEARDOWN_REQUEST_TIMEOUT_MS } : undefined
      )
    let wasLoaded = false
    // Best effort: the removal's own error is the one to show.
    const reload = async (): Promise<void> => {
      if (wasLoaded) await request('worktree.load', { projectId, worktreeId }).catch(() => {})
    }
    // A failed teardown's text names what was already done ("(already done: …)"), and how to go
    // ahead without it; a failure after the teardown gets the note.
    const fail = async (err: unknown): Promise<void> => {
      await reload()
      await deps.showError(REMOVE_FAILED, withTeardownBypass(errorText(err), err, 'remove', 'desktop') + teardownNote(err))
    }
    // The ids for the forced retry: the same ones, unless the refusal came after they ran.
    let retryIds: readonly string[] = teardown
    try {
      if (loaded) {
        await request('worktree.unload', { projectId, worktreeId })
        wasLoaded = true
      }
      await send(dirty, teardown)
      return
    } catch (err) {
      // Changes can appear between the poll and the removal; the server refuses them before any
      // teardown, or (files written while the items ran) after it, saying so.
      if (dirty || !refusedAsDirty(err)) {
        await fail(err)
        return
      }
      if (tornDownBefore(err).length > 0) retryIds = []
    }
    if (!(await deps.confirm(discardPrompt(name)))) {
      await reload()
      return
    }
    try {
      await send(true, retryIds)
    } catch (forceErr) {
      await fail(forceErr)
    }
  }

  const backend: WindowBackend = {
    kind: 'v2',
    /** Read at the time: the capabilities arrive with the welcome (useFeatures re-reads them). */
    get features(): BackendFeatures {
      return currentFeatures()
    },
    sessions: {
      start: (target: SessionTarget, sessionType, llm) =>
        reported('Could not start the session', null, async () => {
          const legacyId = legacyOf(target.worktreeId)
          const ref = legacyId === undefined ? undefined : ids().worktrees[legacyId]
          if (!ref) return null
          const started = await requestWithRev('session.start', {
            projectId,
            worktreeId: ref.worktreeId,
            ...(sessionType ? { sessionTypeId: sessionType.id } : {}),
            ...(llm ? { llm } : {}),
            ...V2_START_SIZE
          })
          return showStarted(started)
        }),
      startGlobal,
      restart: (terminalId) =>
        reported('Could not restart the session', undefined, async () => {
          const size = deps.termSize(terminalId) ?? V2_START_SIZE
          await request('session.restart', { ...session(terminalId), cols: size.cols, rows: size.rows })
          deps.focus(terminalId)
        }),
      close: (terminalId) =>
        reported('Could not close the session', undefined, async () => {
          await request('session.close', session(terminalId))
        }),
      // `expected`, the title the edit started from, makes it compare-and-set: a rename made elsewhere meanwhile wins.
      rename: async (terminalId, title, expected) => {
        const trimmed = title.trim()
        if (!trimmed || trimmed === deps.state().terminals[terminalId]?.title) return
        try {
          await request('session.rename', { ...session(terminalId), title: trimmed, ...(expected !== undefined ? { expected } : {}) })
        } catch (err) {
          if (errorCode(err) !== 'CONFLICT') throw err
          throw new ClientError('CONFLICT', `The session was renamed elsewhere meanwhile, so “${trimmed}” was not saved.`)
        }
      },
      sendPrompt: async (terminalId, text, focus = true) => {
        await request('session.sendPrompt', { ...session(terminalId), text })
        if (focus) deps.focus(terminalId)
      },
      enqueue: async (terminalId, text) => {
        await request('session.enqueue', { ...session(terminalId), text })
      },
      setQueue: async (terminalId, queue) => {
        await request('session.setQueue', { ...session(terminalId), queue })
      },
      // Compare-and-set where the server has it; an older one gets the whole list without the item.
      dequeue: async (terminalId, index, expected) => {
        if (can(CAPABILITY.dequeue)) {
          await request('session.dequeue', { ...session(terminalId), index, expected })
          return
        }
        const queue = deps.state().terminalQueues[terminalId]
        if (!queue || queue[index] !== expected) return
        await request('session.setQueue', { ...session(terminalId), queue: queue.filter((_, i) => i !== index) })
      },
      markComplete: async (terminalId, complete) => {
        await request('session.markComplete', { ...session(terminalId), complete })
      },
      seen: async (terminalId) => {
        await request('session.seen', session(terminalId))
      },
      // A server without `decisions` has none to dismiss.
      dismissDecision: async (terminalId) => {
        if (can(CAPABILITY.decisions)) await request('session.dismissDecision', session(terminalId))
      }
    },
    worktrees: {
      load: (legacyId) =>
        reported('Could not load the worktree', undefined, async () => {
          await request('worktree.load', { projectId, worktreeId: worktreeOf(legacyId) })
        }),
      unload: (legacyId) =>
        reported('Could not unload the worktree', undefined, async () => {
          await request('worktree.unload', { projectId, worktreeId: worktreeOf(legacyId) })
        }),
      // Each one on its own: one refusal doesn't keep the rest loaded. The first is reported.
      unloadAll: async () => {
        const { worktrees: map, legacyByWorktree } = ids()
        // Not a worktree on an offline worker server: home can't reach it (by the row's id: home's row can share its path).
        const down = offlineWorkerIds(Object.values(deps.state().hostWorktrees).flat(), (row) => legacyByWorktree[row.worktreeId])
        const targets = Object.keys(deps.state().loadedWorktrees).flatMap((legacyId) =>
          map[legacyId] && !down.has(legacyId) ? [map[legacyId].worktreeId] : []
        )
        const results = await Promise.allSettled(targets.map((worktreeId) => request('worktree.unload', { projectId, worktreeId })))
        const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
        if (failed) report('Could not unload every worktree', failed.reason)
      },
      // The server links the dirs and tags the branch itself.
      create: async ({ repoId, branch, createBranch, fromPr, prUrl, server }) => {
        const { result, rev } = await requestWithRev('worktree.create', {
          projectId,
          repoId,
          branch,
          createBranch,
          ...(fromPr !== undefined ? { fromPr } : {}),
          ...(prUrl !== undefined ? { prUrl } : {}),
          ...(server !== undefined ? { server } : {})
        })
        const { worktreeId } = result
        // The response can come before the patch that lists the worktree.
        const path = await deps.whenProjected(() => {
          const legacyId = ids().legacyByWorktree[worktreeId]
          return legacyId === undefined ? undefined : instancePath(legacyId)
        }, rev)
        if (path === undefined) throw new Error(`The server created the worktree, but it has not shown up here yet.`)
        return { path, worktreeId, ...(result.server ? { server: result.server } : {}) }
      },
      // The server's rules: a loaded worktree is IN_USE, so it is unloaded
      // first, and loaded again when the removal doesn't go through. On a server
      // without `worktreeTeardown` it also tears down the worktree's dev stack
      // (if ticked, with `stacks`) and the plugins' parts (the Colima VM) on the
      // server's machine, after the unload and before git's removal (4c's order).
      remove: async (info, instance) => {
        const legacyId = instance?.id ?? legacyOf(info.worktreeId)
        const ref = legacyId === undefined ? undefined : ids().worktrees[legacyId]
        if (!ref || legacyId === undefined) {
          await deps.showError(REMOVE_FAILED, 'This worktree is no longer in the project.')
          return
        }
        const { worktreeId } = ref
        // A server that tears down itself (plugins E1): its plan in the confirm, the ids with the removal.
        if (can(CAPABILITY.worktreeTeardown)) {
          await removeThroughPlan(info, worktreeId, legacyId)
          return
        }
        // Old-server fallback (no worktreeTeardown): remove in a later release.
        // The server's status poll; a stale "clean" is caught by git below, unless the teardown
        // would destroy something first: that is checked afresh below, after the confirm.
        let dirty = info.dirty ?? false
        const loaded = deps.state().loadedWorktrees[legacyId] === true
        const name = info.branch ?? info.path
        const machine = currentFeatures()
        const part = deps.teardown.pluginPart(info, backend)
        const prompt = removePrompt(info, loaded, dirty, part?.notice)
        const { confirmed, stackName } = machine.stacks
          ? await deps.teardown.confirm(info, prompt, backend)
          : { confirmed: await deps.confirm(prompt), stackName: undefined }
        if (!confirmed) return
        const askDiscard = (): Promise<boolean> => deps.confirm(discardPrompt(name))
        // The stack and the VM can't come back: git's refusal after them would be too late to ask
        // (legacy runs worktreeIsDirty first). Asked before anything is unloaded or destroyed.
        if ((stackName || part) && !dirty) {
          let fresh: boolean
          try {
            fresh = await deps.teardown.isDirty(info, backend)
          } catch (err) {
            // No answer in time: nothing is unloaded or destroyed on a guess.
            await deps.showError(REMOVE_FAILED, errorText(err))
            return
          }
          if (fresh) {
            if (!(await askDiscard())) return
            dirty = true
          }
        }
        let wasLoaded = false
        let tornDown = { stack: false, vm: false }
        // Best effort: the removal's own error is the one to show.
        const reload = async (): Promise<void> => {
          if (wasLoaded) await request('worktree.load', { projectId, worktreeId }).catch(() => {})
        }
        const fail = async (err: unknown): Promise<void> => {
          await reload()
          await deps.showError(REMOVE_FAILED, errorText(err) + tornDownNote(tornDown.stack, tornDown.vm))
        }
        try {
          if (loaded) {
            await request('worktree.unload', { projectId, worktreeId })
            wasLoaded = true
          }
          // Stack and environment first: they need the worktree's files, and their
          // containers hold bind-mount handles into it. Neither rejects.
          if (stackName) await deps.teardown.destroyStack(info, stackName, backend)
          if (part) await deps.teardown.destroyPluginPart(info, backend)
          tornDown = { stack: !!stackName, vm: !!part }
          await removeWorktree(worktreeId, dirty)
          return
        } catch (err) {
          // Changes can appear between the poll and the removal.
          if (dirty || !refusedAsDirty(err)) {
            await fail(err)
            return
          }
        }
        if (!(await askDiscard())) {
          await reload()
          return
        }
        try {
          await removeWorktree(worktreeId, true)
        } catch (forceErr) {
          await fail(forceErr)
        }
      },
      // 5e. The plan first (the same checks as the real one, so nothing is torn down for a promote
      // the server would refuse), then the confirmation, the claim of an agent's request (before
      // anything is torn down), the stack and the VM (they need the worktree's files), then the
      // promote itself in one request, which settles an agent's request on the server.
      promote: async (info, instance, asked) => {
        const legacyId = instance?.id ?? legacyOf(info.worktreeId)
        const ref = legacyId === undefined ? undefined : ids().worktrees[legacyId]
        const failed = async (err: unknown, note = ''): Promise<PromoteOutcome> => {
          const error = promoteErrorText(err) + note
          await deps.showError(PROMOTE_FAILED, error)
          return { outcome: 'failed', error }
        }
        // An agent's request for a worktree this window doesn't list: it says so (silently); another window answers it.
        if (!ref) {
          if (!asked) return failed(new Error('This worktree is no longer in the project.'))
          await asked.answer({ outcome: 'unknown-worktree' })
          return { outcome: 'failed', error: 'not listed in this window' }
        }
        const { worktreeId } = ref
        let plan: PromotePlan
        // A server that tears down itself (plugins E1): its plan, read with the dry run.
        let items: readonly TeardownItem[] | undefined
        // The participants it could not ask (plugins E3; none from an older server).
        let unplanned: readonly string[] = []
        try {
          plan = (await request('worktree.promote', { projectId, worktreeId, dryRun: true })) as PromotePlan
          if (can(CAPABILITY.worktreeTeardown)) ({ items, unplanned = [] } = await request('worktree.teardownPlan', { projectId, worktreeId, op: 'promote' }))
        } catch (err) {
          if (!asked) return failed(err)
          // The server refuses it: the first window to see that answers for all, without a dialog.
          const error = errorText(err)
          if (errorCode(err) !== 'NOT_CONNECTED' && (await asked.claim({ silent: true }))) await asked.answer({ outcome: 'failed', error })
          return { outcome: 'failed', error }
        }
        if (asked && !asked.stillAsked()) return { outcome: 'declined' }
        // 2c-2b: a worker's row is promoted into that worker's main checkout; the question says whose
        const serverName = info.worker?.name ?? asked?.server?.name
        if (items) {
          // The server tears down in the promote itself; its binding of the request stops the claim's timer.
          const stillWanted = asked ? (): boolean => asked.stillAsked() : undefined
          const { confirmed, teardown } = await deps.teardown.confirmPlan(promotePrompt(plan, { asked, ...(serverName ? { serverName } : {}) }), items, stillWanted, unplanned)
          if (!confirmed) {
            if (asked?.stillAsked()) await asked.answer({ outcome: 'declined' })
            return { outcome: 'declined' }
          }
          if (asked && !(await asked.claim())) return { outcome: 'declined' }
          const release = markPromoting(info.worktreeId)
          try {
            const claimToken = asked?.claimToken()
            const params = {
              projectId,
              worktreeId,
              ...(teardown.length > 0 ? { teardown } : {}),
              ...(asked ? { requestId: asked.requestId, ...(claimToken ? { claimToken } : {}) } : {})
            }
            const result = (await request('worktree.promote', params, { timeoutMs: SLOW_MS })) as PromoteResult
            const notes = resultNotes(result)
            if (notes) await deps.showError('Promoted, with notes', notes)
            return { outcome: 'promoted', worktreeId: result.worktreeId }
          } catch (err) {
            if (teardownFailed(err)) {
              // Its text names what was already done; the dialog says how to go ahead without it.
              const error = promoteTeardownFailure(errorText(err))
              await deps.showError(PROMOTE_FAILED, withTeardownBypass(error, err, 'promote', 'desktop'))
              return { outcome: 'failed', error }
            }
            return failed(err, teardownNote(err))
          } finally {
            release()
          }
        }
        // Old-server fallback (no worktreeTeardown): remove in a later release.
        const machine = currentFeatures()
        const part = deps.teardown.pluginPart(info, backend)
        const prompt = promotePrompt(plan, { ...(part ? { also: [part.notice] } : {}), asked, ...(serverName ? { serverName } : {}) })
        // Checked again right before the dialog shows (the stack's status is read first).
        const stillWanted = asked ? (): boolean => asked.stillAsked() : undefined
        const { confirmed, stackName } = machine.stacks
          ? await deps.teardown.confirm(info, prompt, backend, stillWanted)
          : { confirmed: stillWanted && !stillWanted() ? false : await deps.confirm(prompt), stackName: undefined }
        if (!confirmed) {
          // Closed because the request was settled elsewhere: nothing to answer.
          if (asked?.stillAsked()) await asked.answer({ outcome: 'declined' })
          return { outcome: 'declined' }
        }
        // The claim first: the first window to confirm runs it; the others' dialogs close.
        if (asked && !(await asked.claim())) return { outcome: 'declined' }
        const release = markPromoting(info.worktreeId)
        // The claim is refreshed while the teardown runs (and taken back after a reconnect).
        const stopHolding = asked?.holdClaim() ?? ((): void => {})
        try {
          try {
            if (stackName) await deps.teardown.destroyStack(info, stackName, backend, 'promote')
            if (part) await deps.teardown.destroyPluginPart(info, backend)
          } catch (err) {
            const error = `The teardown before the promote failed: ${errorText(err)}. Nothing was promoted.${tornDownNote(!!stackName, false)}`
            if (asked) await asked.answer({ outcome: 'failed', error })
            await deps.showError(PROMOTE_FAILED, error)
            return { outcome: 'failed', error }
          }
          try {
            const claimToken = asked?.claimToken()
            const params = { projectId, worktreeId, ...(asked ? { requestId: asked.requestId, ...(claimToken ? { claimToken } : {}) } : {}) }
            const result = (await request('worktree.promote', params, { timeoutMs: SLOW_MS })) as PromoteResult
            const notes = resultNotes(result)
            if (notes) await deps.showError('Promoted, with notes', notes)
            return { outcome: 'promoted', worktreeId: result.worktreeId }
          } catch (err) {
            if (asked && (stackName || part) && errorCode(err) === 'NOT_FOUND' && /promote request/i.test(errorText(err))) {
              const error = PROMOTE_REQUEST_ENDED_IN_TEARDOWN
              await deps.showError(PROMOTE_FAILED, error)
              return { outcome: 'failed', error }
            }
            return failed(err, tornDownNote(!!stackName, !!part))
          }
        } finally {
          stopHolding()
          release()
        }
      },
      demote: async (info) => {
        const repoId = info.repoId
        if (!repoId) {
          await deps.showError(DEMOTE_FAILED, 'This checkout is no longer in the project.')
          return
        }
        // 2c-2b: a worker's main checkout is demoted on that worker
        const server = info.worker ? { server: info.worker.id } : {}
        let plan: PromotePlan
        try {
          plan = (await request('worktree.demote', { projectId, repoId, ...server, dryRun: true })) as PromotePlan
        } catch (err) {
          await deps.showError(DEMOTE_FAILED, promoteErrorText(err))
          return
        }
        if (!(await deps.confirm(demotePrompt(plan)))) return
        try {
          const result = (await request('worktree.demote', { projectId, repoId, ...server }, { timeoutMs: SLOW_MS })) as PromoteResult
          const notes = resultNotes(result)
          if (notes) await deps.showError('Moved, with notes', notes)
        } catch (err) {
          await deps.showError(DEMOTE_FAILED, promoteErrorText(err))
        }
      },
      // One follower per backend: it lives until the window leaves the project (a reconnect, or a
      // new welcome, keeps it and its open dialog), and says `promote.listen` again on every connect.
      followPromoteRequests: () => {
        if (promoteFollower || deps.left()) return
        const listen = (): void => {
          if (deps.left() || !currentFeatures().promote) return
          request('promote.listen', { projectId }).catch((err: unknown) => {
            if (errorCode(err) !== 'NOT_CONNECTED') deps.log('promote.listen failed: agents cannot ask this window to promote', err)
          })
        }
        const follower: PromoteFollower = followPromoteRequests({
          onRequest: (listener) =>
            deps.onEvent('promote.request', (event) => {
              if (event.projectId === projectId) listener(event)
            }),
          onSettled: (listener) =>
            deps.onEvent('promote.settled', (event) => {
              if (event.projectId === projectId) listener(event)
            }),
          run: async (event, asked) => {
            const legacyId = ids().legacyByWorktree[event.worktreeId]
            // By id: a worker's row at home's path is another row (same path)
            const info = legacyId === undefined ? undefined : Object.values(deps.state().hostWorktrees).flat().find((w) => w.worktreeId === event.worktreeId)
            // A window that can't find it says so, silently: another one answers (or, when none
            // lists it, the server ends the request).
            if (!info || legacyId === undefined) {
              await asked.answer({ outcome: 'unknown-worktree' })
              return
            }
            const instance = deps.state().project?.repositories.flatMap((r) => r.worktrees).find((w) => w.id === legacyId)
            await backend.worktrees.promote(info, instance, asked)
          },
          claim: async (requestId, claimToken) => {
            const result = await request('promote.claim', { projectId, requestId, ...(claimToken ? { claimToken } : {}) })
            return { accepted: result.accepted, ...(result.accepted && result.claimToken ? { claimToken: result.claimToken } : {}) }
          },
          answer: async (requestId, outcome, claimToken) =>
            (await request('promote.answer', { projectId, requestId, ...outcome, ...(claimToken ? { claimToken } : {}) })).accepted,
          onConnected: deps.onConnected,
          closeDialog: deps.closeDialog,
          showError: deps.showError,
          log: deps.log,
          left: deps.left
        })
        const offConnected = deps.onConnected(listen)
        listen()
        promoteFollower = follower
        deps.onLeave(() => {
          offConnected()
          follower.stop()
          request('promote.listen', { projectId, listen: false }).catch(() => {})
        })
      },
      // One per backend, as the promote follower: until the window leaves the project. The server
      // drops a connection's reports when it closes, so each connect says the selection again.
      followSelection: () => {
        if (followingSelection || deps.left()) return
        followingSelection = true
        let logged = false
        const reporter = selectionReporter((selection) => {
          // Active only from the window in use: a background window's selection changes too (an agent
          // closes its tab, a worktree is removed) and it reconnects, without being the one last used.
          request('ui.report', { projectId, ...selection, active: deps.windowFocused() }).catch((err: unknown) => {
            if (errorCode(err) === 'NOT_CONNECTED' || logged) return
            logged = true
            deps.log('ui.report failed: agents cannot see what this window shows', err)
          })
        })
        // Nothing is sent, nor remembered as sent, to a server without `ui`.
        const report = (force: boolean): void => {
          if (deps.left() || !currentFeatures().ui) return
          reporter.report(selectionOf(deps.state(), deps.ids()), force)
        }
        const offs = [
          deps.onConnected(() => report(true)),
          // The store changes often (a patch, a terminal's status): only a new selection is sent.
          deps.onStateChange(() => report(false)),
          // A window used again is the project's most recently used client.
          deps.onWindowFocus(() => report(true)),
          // focus_session: the worktree and the tab only. The window is not raised, the terminal takes
          // no keyboard focus and the session is not marked seen: the user may not be looking.
          deps.onEvent('ui.focus', (event) => {
            if (deps.left() || event.projectId !== projectId) return
            deps.selectSession({ projectId, sessionId: event.sessionId, worktreeId: event.worktreeId }, { revealOnly: true })
          })
        ]
        report(true)
        deps.onLeave(() => {
          for (const off of offs) off()
        })
      },
      moveRef: (worktreeId) => {
        const legacyId = legacyOf(worktreeId)
        const ref = legacyId === undefined ? undefined : ids().worktrees[legacyId]
        return ref ? { projectId, worktreeId: ref.worktreeId } : null
      },
      // The settings writes a server window makes (settings are read-only in v2): this and writeOrder.
      // No keys clears the order; keys none of which map (a stale drag) send nothing. The server's entries no row
      // matches now (a worker not connected yet) keep their places (mergeDraggedOrder).
      setOrder: async (keys) => {
        const dragged = keys.length === 0 ? null : v2WorktreeOrder(keys, ids())
        if (dragged !== null && dragged.length === 0) return
        const order = dragged === null ? null : mergeDraggedOrder(dragged, ids())
        await request('project.updateSettings', { projectId, settings: { worktreeOrder: order } })
      },
      // A migrated order as it is (applyProjection.ts): its unmatched entries are kept, not dropped.
      writeOrder: async (order) => {
        await request('project.updateSettings', { projectId, settings: { worktreeOrder: order } })
      }
    },
    git: {
      // The mirror already has them: no request.
      listWorktrees: async (repoId) => deps.state().hostWorktrees[`${repoId} ${hostKey()}`] ?? [],
      listBranches: (repoId) => request('repo.listBranches', { projectId, repoId }),
      // A source only when one is asked for: an older server's params are the same as before.
      changes: async (loc, source) => request('worktree.changes', { projectId, worktreeId: worktreeAt(loc), ...(source ? { source } : {}) }),
      diff: async (loc, source) => request('worktree.diff', { projectId, worktreeId: worktreeAt(loc), ...(source ? { source } : {}) }),
      commits: async (loc) => request('worktree.commits', { projectId, worktreeId: worktreeAt(loc) }),
      pull: async (loc) => {
        await request('worktree.pull', { projectId, worktreeId: worktreeAt(loc) })
      },
      // Always with -u.
      push: async (loc) => {
        await request('worktree.push', { projectId, worktreeId: worktreeAt(loc), setUpstream: true })
      },
      dirty: async (loc) => request('worktree.dirty', { projectId, worktreeId: worktreeAt(loc) }),
      discard: async (loc, paths) => {
        await request('worktree.discard', { projectId, worktreeId: worktreeAt(loc), ...(paths ? { paths } : {}) })
      }
    },
    // Every path the server needs it finds itself, from the ids: a worktree by the store's path,
    // a repository by its id. Nothing else of this machine's goes over.
    docker: {
      list: () => request('docker.list', {}),
      container: async (action, id) => {
        await request('docker.container', { action, id }, { timeoutMs: CONTAINER_MS })
      },
      compose: (repoId, action) => request('docker.compose', { projectId, repoId, action }, { timeoutMs: LONG_MS }),
      onLog: (listener) => deps.onEvent('docker.log', listener)
    },
    stacks: {
      status: async (loc) => request('stack.status', { projectId, worktreeId: worktreeAt(loc) }),
      up: async (loc, starter) => {
        await request('stack.up', { projectId, worktreeId: worktreeAt(loc), starter })
      },
      down: async (loc) => request('stack.down', { projectId, worktreeId: worktreeAt(loc) }, { timeoutMs: SLOW_MS }),
      destroy: async (loc) => request('stack.destroy', { projectId, worktreeId: worktreeAt(loc) }, { timeoutMs: SLOW_MS }),
      log: async (loc, fileId, offset) => request('stack.log', { projectId, worktreeId: worktreeAt(loc), fileId, offset }),
      usage: async (server) => request('stack.usage', { projectId, ...(server ? { server } : {}) })
    },
    tunnel: {
      ports: async (loc) => (await request('tunnel.ports', { projectId, worktreeId: worktreeAt(loc) })).ports
    },
    skills: {
      list: async (loc) => request('skills.list', { projectId, worktreeId: worktreeAt(loc) })
    },
    agents: {
      models: async (provider) => (await request('agents.models', { projectId, provider })).models,
      usage: async () => (await request('agents.usage', { projectId })).agents
    },
    workers: {
      setAccepting: (workerId, accepting) => request('project.setWorker', { projectId, workerId, accepting }).then(() => undefined),
      detach: (workerId) => request('project.detachWorker', { projectId, workerId }).then(() => undefined)
    },
    servers: {
      labels: () => request('server.labels', {}),
      setTags: (serverId, tags) => (serverId === 'home' ? request('server.setTags', { tags }) : request('project.setWorkerTags', { projectId, workerId: serverId, tags })),
      detect: (serverId) => (serverId === 'home' ? request('server.detectLabels', {}) : request('project.detectWorkerLabels', { projectId, workerId: serverId }))
    },
    // The draft is the worktree's `review` in the project topic: the patch is the answer.
    review: {
      add: async (worktreeId, comment) => (await request('review.add', { projectId, worktreeId: worktreeAt({ worktreeId }), ...comment })).commentId,
      edit: async (worktreeId, commentId, body, expected) => {
        await request('review.edit', { projectId, worktreeId: worktreeAt({ worktreeId }), commentId, body, expected })
      },
      remove: async (worktreeId, commentId) => {
        await request('review.remove', { projectId, worktreeId: worktreeAt({ worktreeId }), commentId })
      },
      clear: async (worktreeId, revision) => {
        await request('review.clear', { projectId, worktreeId: worktreeAt({ worktreeId }), revision })
      },
      send: async (worktreeId, terminalId, revision) => {
        await request('review.send', { projectId, worktreeId: worktreeAt({ worktreeId }), sessionId: terminalId, revision })
      }
    },
    branch: {
      setTag: async (repoId, branch, tagId) => {
        await request('branch.setTag', { ...branchRef(repoId, branch), tag: tagId })
      },
      // The whole list, from the slice: no compare-and-set (accepted, Notes for 3c-2 #4).
      setCustomTag: async (repoId, branch, tagId, enabled) => {
        const current = repoOf(repoId)?.branchCustomTags?.[branch] ?? []
        const next = enabled ? [...current.filter((t) => t !== tagId), tagId] : current.filter((t) => t !== tagId)
        await request('branch.setCustomTags', { ...branchRef(repoId, branch), customTags: next.length > 0 ? next : null })
      },
      // Resolves once the mirror holds the save (its rev), so the notes draft settles on exactly that state.
      setNote: async (repoId, branch, text, expected) => {
        const { rev } = await requestWithRev('branch.setNote', {
          ...branchRef(repoId, branch),
          note: text || null,
          ...(expected !== undefined ? { expected: expected || null } : {})
        })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      setTicket: async (repoId, branch, ticketId) => {
        await request('branch.setTicket', { ...branchRef(repoId, branch), ticket: ticketId })
      },
      setPullRequest: async (repoId, branch, url) => {
        await request('branch.setPr', { ...branchRef(repoId, branch), pr: url })
      },
      setPrWatch: async (repoId, branch, watch) => {
        await request('branch.setPrWatch', { ...branchRef(repoId, branch), watch })
      },
      dismissPrNotice: async (worktreeId) => {
        await request('prWatch.dismiss', { projectId, worktreeId: worktreeAt({ worktreeId }) })
      }
    },
    pullRequests: {
      resolve: async (repoId, input) => request('pr.resolve', { projectId, repoId, input })
    },
    automations: {
      save: async (automation) => {
        const { result, rev } = await requestWithRev('automation.save', { projectId, automation })
        if (rev) await deps.whenProjected(() => true, rev)
        return result.id
      },
      remove: async (automationId) => {
        const { rev } = await requestWithRev('automation.delete', { projectId, automationId })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      runNow: async (automationId) => {
        const { result, rev } = await requestWithRev('automation.runNow', { projectId, automationId })
        // A workflow automation's run: the caller shows it on the Workflows page
        if (typeof result.workflowRunId === 'string') return { workflowRunId: result.workflowRunId }
        // Wait for the run's tab so the caller can focus it.
        await deps.whenProjected(() => deps.state().terminals[result.sessionId], rev)
        return { sessionId: result.sessionId }
      },
      resolveMissed: async (run, dismiss) => {
        const { started } = await request('automation.resolveMissed', { projectId, run, dismiss })
        return started
      }
    },
    tasks: {
      save: async (task, expectedUpdatedAt) => {
        const { result, rev } = await requestWithRev('task.save', { projectId, task, ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}) })
        if (rev) await deps.whenProjected(() => true, rev)
        return result
      },
      setCompleted: async (taskId, completed) => {
        const { rev } = await requestWithRev('task.setCompleted', { projectId, taskId, completed })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      setArchived: async (taskId, archived) => {
        const { rev } = await requestWithRev('task.setArchived', { projectId, taskId, archived })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      remove: async (taskId) => {
        const { rev } = await requestWithRev('task.delete', { projectId, taskId })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      reorder: async (taskIds) => {
        const { rev } = await requestWithRev('task.reorder', { projectId, taskIds })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      start: async (taskId, repositoryId, workflowId) => {
        if (workflowId) needTriggers()
        const { result, rev } = await requestWithRev('task.start', { projectId, taskId, repositoryId, ...(workflowId ? { workflowId } : {}) })
        const warnings = result.linkWarnings?.length ? { linkWarnings: result.linkWarnings } : {}
        if (workflowId) {
          // A workflow start (W3a): no session. Once the rev is projected the project holds the run's summary
          // and the new worktree, whose window id the caller can reveal.
          const windowWorktreeId = await deps.whenProjected(() => ids().legacyByWorktree[result.worktreeId], rev)
          return {
            ...(windowWorktreeId !== undefined ? { windowWorktreeId } : {}),
            branch: result.branch,
            ...(result.runId ? { runId: result.runId } : {}),
            ...(result.runError ? { runError: result.runError } : {}),
            ...warnings
          }
        }
        const sessionId = result.sessionId
        // Without a workflowId the server always starts a session
        if (sessionId === undefined) throw new Error('the server started no session for the task')
        // Wait for the session's tab so the caller can show it.
        const meta = await deps.whenProjected(() => deps.state().terminals[sessionId], rev)
        return { sessionId, ...(meta ? { windowWorktreeId: meta.worktreeId } : {}), ...warnings }
      }
    },
    workflows: {
      save: async (workflow, options) => {
        const expectedVersion = options?.expectedVersion
        const { result, rev } = await requestWithRev('workflow.save', { projectId, workflow, ...(expectedVersion !== undefined ? { expectedVersion } : {}) })
        if (rev) await deps.whenProjected(() => true, rev)
        return result
      },
      remove: async (workflowId) => {
        const { rev } = await requestWithRev('workflow.delete', { projectId, workflowId })
        if (rev) await deps.whenProjected(() => true, rev)
      },
      run: async (workflowId, { worktreeId: row, inputs, trigger, stepApproval }) => {
        if (trigger) needTriggers()
        // The window's row → the server's worktree; a row the projection does not know is refused here, nothing sent.
        const worktreeId = row ? worktreeAt({ worktreeId: row }) : null
        const { result, rev } = await requestWithRev('workflow.run', { projectId, workflowId, worktreeId, inputs, ...(trigger ? { trigger } : {}), ...(stepApproval !== undefined ? { stepApproval } : {}) })
        // The run's summary is then in the project, so Runs mode lists it at once.
        if (rev) await deps.whenProjected(() => true, rev)
        return result
      },
      decideStatus: async () => request('workflow.decideStatus', { projectId }),
      resolveMissed: async (workflowId, action) => {
        needTriggers()
        const { rev } = await requestWithRev('workflow.resolveMissed', { projectId, workflowId, action })
        // The workflow's `missed` is cleared in the mirror, so the missed-runs modal closes on it
        if (rev) await deps.whenProjected(() => true, rev)
      },
      ticketStatuses: async () => {
        // An older server has no workflow.ticketStatuses: the inspector shows why instead of an error
        if (!can(CAPABILITY.workflowWrites)) return { unsupported: NO_WRITES }
        return request('workflow.ticketStatuses', { projectId })
      },
      ticketSearchProviders: async () => {
        // An older server has no workflow.ticketSearchProviders: the inspector shows why instead of an error
        if (!can(CAPABILITY.workflowExtras)) return { unsupported: NO_SEARCH }
        return request('workflow.ticketSearchProviders', { projectId })
      },
      runs: {
        list: async (workflowId, limit) =>
          (await request('workflowRun.list', { projectId, ...(workflowId ? { workflowId } : {}), ...(limit !== undefined ? { limit } : {}) })).runs,
        get: async (runId) => (await request('workflowRun.get', { projectId, runId })).run,
        cancel: async (runId) => {
          await request('workflowRun.cancel', { projectId, runId })
        },
        answer: async (runId, nodeId, step, key) => {
          await request('workflowRun.answer', { projectId, runId, nodeId, step, key })
        },
        pause: async (runId) => (await request('workflowRun.pause', { projectId, runId })).run,
        resume: async (runId) => (await request('workflowRun.resume', { projectId, runId })).run,
        completeStep: async (runId, step, port) => (await request('workflowRun.completeStep', { projectId, runId, step, ...(port !== undefined ? { port } : {}) })).run,
        failStep: async (runId, step) => (await request('workflowRun.failStep', { projectId, runId, step })).run,
        retryStep: async (runId, step) => (await request('workflowRun.retryStep', { projectId, runId, step })).run,
        runFrom: async (runId, step) => (await request('workflowRun.runFrom', { projectId, runId, step })).run
      }
    },
    history: {
      list: async (repoId, branch, before) => request('history.list', { ...branchRef(repoId, branch), ...(before ? { before } : {}) }),
      feed: async (q) =>
        request('history.list', {
          projectId,
          ...(q.level ? { level: q.level } : {}),
          ...(q.types ? { types: q.types } : {}),
          ...(q.repoId ? { repoId: q.repoId } : {}),
          ...(q.repoId && q.branch ? { scope: 'feed' as const, branch: q.branch } : {}),
          ...(q.actor ? { actor: q.actor } : {}),
          ...(q.before ? { before: q.before } : {}),
          ...(q.limit ? { limit: q.limit } : {})
        }),
      onRecorded: (listener) =>
        deps.onEvent('history.added', (event) => {
          if (event.projectId === projectId) listener(event.event)
        })
    },
    mcpTools: {
      // Starting the other servers can take a while: their own timeout is 20 s each.
      list: async (refresh) => request('mcpTools.list', { projectId, ...(refresh ? { refresh: true } : {}) }, { timeoutMs: 90_000 }),
      trek: async () => request('mcpTools.list', { projectId, servers: false })
    },
    repos: {
      // repo.add only takes a path the server has registered, so register it first.
      add: async () => {
        const path = await deps.promptRepoPath()
        if (!path) return
        try {
          const { repoId } = await request('server.addRepo', { path })
          const registered = await deps.registeredRepoPath(repoId)
          if (registered === null) {
            await deps.showError('Could not add the repository', NOT_REGISTERED)
            return
          }
          await request('repo.add', { projectId, path: registered })
        } catch (err) {
          await deps.showError('Could not add the repository', errorText(err))
        }
      },
      remove: async (repo) => {
        const block = deps.removalBlock(repo)
        if (block) {
          await deps.showError(`Can't remove ${repo.name}`, block)
          return
        }
        const confirmed = await deps.confirm({
          title: 'Remove Repository',
          message: `Remove “${repo.name}” from this project?`,
          detail:
            'Its tags, notes, ticket links, pull request links and saved session lists are ' +
            'deleted from the project on the server. ' +
            `Nothing is changed on disk at ${repo.path}.`,
          confirmLabel: 'Remove from Project'
        })
        if (!confirmed) return
        try {
          await request('repo.remove', { projectId, repoId: repo.id })
        } catch (err) {
          await deps.showError(`Can't remove ${repo.name}`, errorText(err))
        }
      }
    },
    // deps.showError and deps.report already show nothing once the window left.
    errors: {
      show: (title, message) => void deps.showError(title, message),
      report,
      promptFailed: (title, err, text) => {
        if (errorCode(err) === 'NOT_CONNECTED') deps.reportEdit(title, err, withPromptText(PROMPT_NOT_CONFIRMED, text))
        else void deps.showError(title, withPromptText(errorText(err), text))
      },
      inline: (err) => (deps.left() || errorCode(err) === 'NOT_CONNECTED' ? null : errorText(err))
    },
    // Each plugin types its own methods and events; here they are the wire's names, untyped.
    plugins: {
      projectId,
      welcome: () => {
        const capabilities = deps.capabilities()
        if (!capabilities) return undefined
        const plugins = deps.welcomePlugins()
        const serverName = deps.welcomeServerName?.()
        return { ...(plugins ? { plugins } : {}), capabilities, ...(serverName ? { serverName } : {}) }
      },
      request: (method, params, options) =>
        (deps.request as unknown as (m: string, p: Record<string, unknown>, o?: { timeoutMs?: number }) => Promise<unknown>)(method, params, options),
      // D4: the plugins' channel still names a row by path. Home's row when several share it (a worker's clone at home's
      // path), as MCP does; a repository's stored path names its main checkout's row.
      worktreeId: (path) => {
        const rows = Object.values(deps.state().hostWorktrees).flat()
        const at = rows.filter((w) => w.path === path)
        const found = at.find((w) => !w.worker) ?? at[0]
        if (found) return found.worktreeId
        const repo = deps.state().project?.repositories.find((r) => r.path === path)
        return repo ? rows.find((w) => w.repoId === repo.id && w.isMain && !w.worker)?.worktreeId : undefined
      },
      onEvent: (event, listener) => (deps.onEvent as unknown as (e: string, l: (payload: unknown) => void) => () => void)(event, listener),
      onConnected: (listener) => deps.onConnected(listener),
      // Closed (silently) when the window leaves the project: their plugin components unmount with it.
      openStream: (pluginId, name, query) =>
        deps.left() || !deps.openStream ? unavailableStream('The window is not connected to a server') : streams.track(deps.openStream(pluginId, name, query))
    }
  }
  return backend
}
