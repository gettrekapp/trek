// The server half of a Trek plugin (plugin system phase 1): what trek-server hands it (the host)
// and what it gives back (its instance). A plugin's server code imports only this module, the
// shared types and its own folder; never server/src (scripts/pluginBoundaries.test.mjs).
import type { ActivityEvent } from './activity.ts'
import type { AgentProvider } from './agents.ts'
import type { DecisionProvider } from './decisions.ts'
import type { PluginManifest, PluginSettingValues } from './manifest.ts'
import type { TicketProvider, TicketStatusChoice } from './tickets.ts'
import type { ParsedPr, PromptHint, PrProvider, PrView } from './pullRequests.ts'
import type { TeardownItem, WorktreeOp } from '../teardown.ts'
import type { TicketDetails, TicketPriority, TicketStatusKind } from '../model/workflows.ts'

/** The ticket status kinds and priorities a plugin's TicketDetails may name (Workflows W5), for plugins' use */
export { TICKET_PRIORITIES, TICKET_STATUS_KINDS, TICKET_PR_STATES } from '../model/workflows.ts'
export type { TicketDetails, TicketPriority, TicketPrState, TicketPullRequest, TicketStatusKind } from '../model/workflows.ts'
export type { TeardownItem, WorktreeOp } from '../teardown.ts'
export type { TicketStatusChoice } from './tickets.ts'

export { readBodyCapped, MAX_AUDIO_BYTES, MAX_ERROR_BYTES, MAX_JSON_BYTES } from '../../host/httpBody.ts'
export { writeFileAtomic } from '../../host/atomicWrite.ts'
export { isInside } from '../../host/pathContainment.ts'

/** Where a key lives (a name in the server's secrets file); it never leaves the server. */
export interface KeySlot {
  get(): string | null
  set(value: string | null): void
  setIfAbsent(value: string): boolean
}

/** A `setKey { ifAbsent }` that found a key already stored. */
export const PRESENT_ERROR = 'This server already has a key; it was kept'

/**
 * The wire error codes a plugin may throw; anything else reaches the client as TOOL_ERROR. PATH_DENIED and GIT_ERROR (plugins E2): the host's checked lookups throw them.
 * NOT_CONFIGURED and UPSTREAM (Workflows W3b): a ticket writer's or a PR comment's failures for core's workflow steps (no key; the
 * tracker or host failed). Like NOT_SIGNED_IN they are for the server itself: a plugin method that throws one reaches a client as TOOL_ERROR.
 */
export type PluginErrorCode = 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'TOOL_ERROR' | 'NOT_SIGNED_IN' | 'PATH_DENIED' | 'GIT_ERROR' | 'NOT_CONFIGURED' | 'UPSTREAM'

/** What an error tells a client beside its code (plugins E2): `reason`, as core's own TOOL_ERRORs do (`missing`, `registry`). */
export interface PluginErrorDetails {
  reason?: string
}

/** An error that reaches the client with `code` (as the server's own codedError), and `details` when given. */
export function pluginError(code: PluginErrorCode, message: string, details?: PluginErrorDetails): Error {
  return Object.assign(new Error(message), { code }, details ? { details } : {})
}

const bad = (message: string): Error => pluginError('BAD_REQUEST', message)
const MAX_KEY = 1024

/** An API key: trimmed, not empty, printable, no whitespace inside (it goes into an HTTP header). */
export function requireApiKey(value: unknown): string {
  if (typeof value !== 'string') throw bad('apiKey must be a string')
  const key = value.trim()
  if (!key) throw bad('apiKey is required')
  if (key.length > MAX_KEY) throw bad(`apiKey must be at most ${MAX_KEY} characters`)
  if (!/^[\x21-\x7e]+$/.test(key)) throw bad('apiKey must be printable ASCII with no spaces')
  return key
}

/** An optional boolean parameter (false when absent). */
export function optionalFlag(value: unknown, field: string): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw bad(`${field} must be a boolean`)
  return value
}

export interface RunOptions {
  /** Default 30 s, at most 120 s */
  timeoutMs?: number
  /** stdout or stderr (each) past this fails the call; default 1 MiB, at most 16 MiB */
  maxBytes?: number
  signal?: AbortSignal
  /** Added to the program's env (the server's env plus these); PATH (in any case) is dropped, so it doesn't change how the program is found */
  env?: Record<string, string>
  /**
   * Where it runs (plugins E2), under `spawn`'s rule for `cwd` (a project's repository or present
   * worktree inside the server's allowed paths, or the plugin's data directory). Absent: the
   * server's own directory, as before.
   */
  cwd?: string
  /**
   * Written to the program's stdin, which is then closed (Workflows W3b: `gh pr comment --body-file -`).
   * At most 1 MiB of UTF-8. Absent: stdin is left as before.
   */
  input?: string
}

export interface SpawnOptions {
  /**
   * A repository's main checkout or one of its present worktrees, in one of the server's projects
   * and inside the server's allowed paths (PATH_DENIED otherwise, plugins E2), or the plugin's data
   * directory (dataFile's); anything else is refused
   */
  cwd: string
  /** Added to the server's env; PATH (in any case) is dropped, as for `run` */
  env?: Record<string, string>
  /** Kills the program when it aborts */
  signal?: AbortSignal
  /** Each chunk of its output as it comes (UTF-8); not with `detached`. A throw is warned once (per handler) and the output keeps coming. */
  onOutput?(stream: 'stdout' | 'stderr', chunk: string): void
  /**
   * Outlives the plugin and the server (no stdio): keep its pid yourself (a data file) to end it
   * later. Default false: killed by the plugin's dispose.
   */
  detached?: boolean
  /**
   * Only for a built-in plugin (plugins E2: the Colima plugin's `colima start` and `docker compose
   * up -d`, which a server Stop, Restart or Update must not cut off). The plugin's dispose neither
   * signals it nor waits for it; its output still streams (onOutput) while the server runs. On POSIX
   * it leads its own process group, as every spawned program does, so a Ctrl-C at the server's
   * terminal doesn't reach it. `signal` and kill() still end it. Default false.
   */
  outlive?: boolean
  /**
   * Only for a built-in plugin (iOS Simulator S1a: trek-sim's framed protocol). Its stdin is a pipe
   * (SpawnedProgram.stdin) and its stdout comes as Buffers to `onStdout`, not as text to onOutput
   * (stderr still goes to onOutput as text). Not with `detached`. Default false.
   */
  binaryStdio?: boolean
  /** With binaryStdio: each chunk of its stdout, as bytes. A throw is warned once (per handler) and the output keeps coming. */
  onStdout?(chunk: Uint8Array): void
}

export interface SpawnedProgram {
  pid: number
  /** How it ended: its exit code, or the signal that ended it (once it exits, though a grandchild keeps its output open) */
  done: Promise<{ code: number | null; signal: string | null }>
  /** POSIX: SIGTERM to its whole process group, SIGKILL 3 s later if it is still there. Windows: the program only. */
  kill(): void
  /**
   * With binaryStdio: its stdin. write() returns false when the pipe is full or closed; once the
   * program has exited (`done`) writes are dropped silently and never throw. end() twice is harmless.
   * There is no drain hook: keep writes small, and see a dead program through `done`.
   */
  stdin?: { write(data: Uint8Array): boolean; end(): void }
}

/** A pull request host's server half (plugins P3): what the core's watch, `pr.resolve` and the MCP tools ask it. */
export interface PrServerProvider extends PrProvider {
  /** Signed in and usable now (gh: `gh auth status`); never rejects */
  available(signal?: AbortSignal): Promise<boolean>
  /** The pull request now. Rejects on any failure; with `code: 'NOT_SIGNED_IN'` when the sign-in is the problem */
  read(pr: ParsedPr, signal?: AbortSignal): Promise<PrView>
  /** The PR's head branch; null when it can't be told */
  headBranch(pr: ParsedPr, signal?: AbortSignal): Promise<string | null>
  /** The ref `git fetch origin` takes for PR `n`'s head ('refs/pull/12/head') */
  fetchRef(n: number): string
  /** How an agent reads a PR's checks and comments itself, for the watch's prompt; `{url}` is replaced with the PR's link */
  promptHint: PromptHint
  /**
   * Posts a comment on the PR as the provider's signed-in user (Workflows W3b: Comment on PR); the
   * comment's URL when the provider gives one. Rejects with the step's text as the message:
   * `NOT_SIGNED_IN`, `NOT_FOUND`, `UPSTREAM`, `BAD_REQUEST` for a link that isn't its own; an abort as it came.
   */
  comment?(pr: ParsedPr, body: string, signal?: AbortSignal): Promise<{ url?: string }>
}

/** A ticket's status as its tracker reports it now (Workflows W3c: the ticket watcher's read) */
export interface TicketStatusOf {
  /** The status's name, as the tracker spells it ('In Review') */
  status: string
  /** The status's own id, when the tracker has one: a renamed status keeps it, so the watcher reads a rename as no change */
  statusId?: string
}

/** Workflows W7c: what a ticket search asks (`TicketWriter.search`) */
export interface TicketSearchFilter {
  /** Status names, exact (as the tracker spells them); a ticket in any of them matches. None: nothing matches */
  statuses: string[]
  /** Only tickets assigned to the tracker's signed-in user (the key's owner) */
  assignedToMe?: boolean
  /** Only tickets updated at or after this time (ms since 1970) */
  updatedSince?: number
}

/** Workflows W7c: one ticket a search found */
export interface TicketSummary {
  /** The id a worktree would link (`ENG-12`) */
  id: string
  status: string
  statusKind: TicketStatusKind
  /** '' when it has none */
  title: string
  /** Its browser link; '' when there is none */
  url: string
}

/** Workflows W7c: a search answers at most this many tickets (the most recently updated first) */
export const MAX_TICKET_SEARCH = 100

/** Who a Set ticket assignee step assigns (TicketWriter.setAssignee); `person` is a name or email, trimmed, never empty */
export type TicketAssigneeTarget = { to: 'me' } | { to: 'nobody' } | { to: 'person'; person: string }

/**
 * A ticket provider's server-side writes for workflows (Workflows W3b) and its status read for the ticket
 * trigger's watch (W3c: `statusesOf`), and (W7c: `search`) its ticket search for the any-ticket trigger, beside its TicketProvider on the same plugin; every method optional. Rejects with the step's text as the message: `NOT_CONFIGURED`
 * (no key), `NOT_FOUND` (no such ticket; "ENG has no status named In Review"), `UPSTREAM` (the tracker
 * failed: "Linear: …", never a key), `BAD_REQUEST` (an id that isn't its own); an abort as it came.
 */
export interface TicketWriter {
  /** The provider id: its plugin's, and its TicketProvider's */
  id: string
  /** Every status name a step may pick, deduped across teams, in the tracker's order */
  listStatuses?(signal?: AbortSignal): Promise<TicketStatusChoice[]>
  /** Sets the ticket's status by exact name, within the ticket's own team; the status before and after (`changed: false`: it already had it, nothing was written) */
  setStatus?(ticketId: string, status: string, signal?: AbortSignal): Promise<{ previous: string; status: string; changed: boolean }>
  /**
   * Sets the ticket's assignee (Set ticket assignee): `me` the key's own user, `nobody` none, `person` a member of the
   * ticket's own team matched by email, then display name, then name (case ignored). Names before and after, `''` for
   * nobody (`changed: false`: it already had them, nothing was written). NOT_FOUND for no such person, BAD_REQUEST for a
   * name several members share.
   */
  setAssignee?(ticketId: string, to: TicketAssigneeTarget, signal?: AbortSignal): Promise<{ previous: string; assignee: string; changed: boolean }>
  /**
   * The tickets' current statuses (Workflows W3c: the ticket watcher polls the tickets linked to worktrees), keyed by
   * the ids as asked; a ticket the provider can't see (or that isn't its own) is left out. NOT_CONFIGURED without a
   * key, UPSTREAM when the tracker fails; an abort as it came. Reads only: never writes, never caches.
   */
  statusesOf?(ids: string[], signal?: AbortSignal): Promise<Record<string, TicketStatusOf>>
  /**
   * The tickets' details now (Workflows W5: a step reading `ticket.*`), keyed by the ids asked; a ticket the provider
   * can't see (or that isn't its own) is left out. NOT_CONFIGURED without a key, UPSTREAM when the tracker fails (or
   * sends a status kind outside TICKET_STATUS_KINDS); an abort as it came. Reads only, never caches the ticket.
   */
  detailsOf?(ids: string[], signal?: AbortSignal): Promise<Record<string, TicketDetails>>
  /**
   * The tickets matching the filter now (Workflows W7c: the ticket trigger for any ticket polls it every minute), at most
   * MAX_TICKET_SEARCH, the most recently updated first. NOT_CONFIGURED without a key, UPSTREAM when the tracker fails (or
   * sends a status kind outside TICKET_STATUS_KINDS), BAD_REQUEST for a filter that isn't one; an abort as it came. Reads
   * only: never writes, never caches. A provider without it can't back an any-ticket trigger.
   */
  search?(filter: TicketSearchFilter, signal?: AbortSignal): Promise<TicketSummary[]>
}

/** A worktree as a plugin sees it (plugins E1): host.worktree(s) and the worktree lifecycle's hooks. Read only. */
export interface PluginWorktree {
  id: string
  repoId: string
  /** The repository's main checkout */
  repoPath: string
  path: string
  /** Null when detached */
  branch: string | null
  /** False once git no longer lists it (a `missing` row) */
  present: boolean
}

/** One agent session of a worktree, live or ended (learn plugin) */
export interface PluginWorktreeSession {
  /** Trek's session id ($TREK_TERMINAL_ID) */
  terminalId: string
  /**
   * The agent's own id: known for a live session; for an ended one, null (try terminalId). Known limit:
   * for a session restarted with a fresh agent id, terminalId finds only its first segment's transcript.
   */
  agentSessionId: string | null
  /** The agent provider's id; null for an ended session (history doesn't say) */
  provider: string | null
  title: string
  /** ISO time of its session.started history entry, or null */
  startedAt: string | null
  live: boolean
}

/** A found transcript: its file, the provider that found it and that provider's digest */
export interface PluginTranscript {
  provider: string
  file: string
  digest(text: string): string
}

/** A repository as a plugin sees it (plugins E1). */
export interface PluginRepo {
  id: string
  path: string
  name: string
}

/**
 * A plugin's part in a worktree's teardown (plugins E1): before a remove, promote or move, the
 * server asks each set-up plugin for its items, whether the plugin is on in the project or not,
 * shows them in the client's confirm, and runs the chosen ones before the operation. Plugins E3: a
 * plugin switched off for a project still tears down what it made there, and still vetoes
 * (`beforeRepoRemove`).
 */
export interface WorktreeLifecycle {
  /**
   * What it would tear down (`id`: lowercase, digits, `.`, `_`, `-`; the server namespaces it as
   * `<plugin id>:<id>`). Left out of the plan when it throws or takes over 10 s.
   */
  plan(ctx: PluginCallContext, worktree: PluginWorktree, op: WorktreeOp): Promise<TeardownItem[]>
  /** Tears down the chosen items (its own ids, un-namespaced); a throw stops the operation, its message shown */
  teardown(ctx: PluginCallContext, worktree: PluginWorktree, op: WorktreeOp, ids: readonly string[]): Promise<void>
  /** Why the repository can't be removed from its project now; null (or undefined) when it can */
  beforeRepoRemove?(ctx: PluginCallContext, repo: PluginRepo): Promise<string | null | undefined>
}

/** A plugin's pty (shell terminals): where and what it runs. Core picks the cwd: the worktree's path, or the Global cwd for null. */
export interface PluginPtyStart {
  /** null: the project's Global directory (its first repository's main checkout) */
  worktreeId: string | null
  /** An absolute path or a bare name on the server's PATH */
  file: string
  args: string[]
  cols: number
  rows: number
  /** Added to the env core builds (the server's, without any TREK_* variable); TREK_* names here are dropped */
  env?: Record<string, string>
  /**
   * false: an unloaded worktree is not loaded (loading resumes its agent sessions); spawn throws BAD_REQUEST with
   * `details.reason` 'unloaded' (PTY_UNLOADED) instead. Default true. Ignored for the Global directory.
   */
  load?: boolean
}

/** `details.reason` of the BAD_REQUEST host.terminals.spawn throws for an unloaded worktree with `load: false` */
export const PTY_UNLOADED = 'unloaded'

/** How a plugin pty ended: its process exited by itself, or core (or the plugin) killed it */
export type PluginPtyEnd = { exitCode: number } | { killed: true }

/**
 * Ptys a built-in plugin owns (shell terminals). They are no session's: no MCP tool, workflow, history,
 * activity event or agent sees them. A client attaches with the ptyId through pty.attach.
 * Core kills them when their worktree unloads, their repository or project goes, the Global directory
 * changes, or the plugin is turned off in the project. `onEnd` is then called with `{ killed: true }`.
 * Server shutdown kills them too but calls no onEnd.
 */
export interface PluginTerminals {
  /** Starts one; returns its ptyId. Throws as session.start would (CAPACITY, IN_USE, PATH_DENIED, NOT_FOUND, BAD_REQUEST); BAD_REQUEST where the plugin is off or the worktree is on a worker server. Loads an unloaded worktree first, unless `load` is false. */
  spawn(projectId: string, start: PluginPtyStart, onEnd: (end: PluginPtyEnd) => void): string
  /** Kills one of this plugin's ptys (onEnd gets `{ killed: true }`); anything else is a no-op */
  kill(ptyId: string): void
  /** Whether it is one of this plugin's live ptys */
  has(ptyId: string): boolean
}

/** A project's Trek setup as plugins read it (learn plugin's Suggest improvements): summaries, not the stored records */
export interface PluginProjectFlow {
  quickButtons: { worktree: { label: string; text: string }[]; global: { label: string; text: string }[] }
  sessionTypes: { name: string; systemPrompt: string; initialMessage?: string }[]
  automations: { name: string; cron: string; enabled: boolean; runsWorkflow: boolean }[]
  /** `trigger`: its trigger step's kind (trigger.manual, trigger.schedule, …), null without one */
  workflows: { name: string; enabled: boolean; trigger: string | null; steps: number }[]
  /** Open tasks: neither completed nor archived */
  tasks: { title: string }[]
}

/** addWorkflow's answer: the workflow saved (off) and its problems (Workflows page's) */
export interface PluginAddedWorkflow {
  id: string
  name: string
  steps: number
  problems: { severity: string; message: string }[]
}

export interface ServerPluginHost {
  readonly id: string
  /** A name its manifest lists in `secrets`; any other throws */
  secret(name: string): KeySlot
  /** `<dataDir>/plugins/<id>/<name>` (`name` one path segment, else it throws); the directory is made (0700) on first use */
  dataFile(name: string): string
  /**
   * `<dataDir>/<name>` (one path segment): only for a built-in plugin's one-time move of a file it
   * kept there before plugins (the voice plugin's voice.json). Not for installable plugins.
   */
  legacyDataFile(name: string): string
  /** A test endpoint from the server's environment (`envName`), taken only as http(s) on loopback */
  testEndpoint(envName: string): string | undefined
  /** Runs a program (a bare name on PATH, or an absolute path) with no shell; resolves with stdout, rejects with stderr's first line (`code: 'ENOENT'` when it is not installed; `exitCode` the program's exit status when it ran and failed). Aborted by the plugin's dispose. */
  run(command: string, args: readonly string[], options?: RunOptions): Promise<string>
  /**
   * Starts a program (plugins E1) under `run`'s rules (no shell; a bare name on PATH or an absolute
   * path; a Windows .js/.mjs stub through Node), with no timeout. Resolves once it has started;
   * rejects for a refused command or `cwd`, or `code: 'ENOENT'` when it is not installed.
   */
  spawn(command: string, args: readonly string[], options: SpawnOptions): Promise<SpawnedProgram>
  /** A test stub from the server's environment: `fallback` when `envName` is unset, its value when it is an absolute path, null otherwise (fail closed) */
  testCommand(envName: string, fallback: string): string | null
  /**
   * `<id>.<event>` to the project's subscribers (its open windows); the number reached. 0, sending
   * nothing, where the plugin is off for the project.
   */
  emit(projectId: string, event: string, data: unknown): number
  /**
   * `<id>.<event>` to the open windows of every project where the plugin is on; the number reached.
   * Meant for low-rate broadcasts: each call checks every project.
   */
  emitAll(event: string, data: unknown): number
  /**
   * What happens on the server (campsite part 2): sessions, pull requests, worktrees, as they
   * happen, from the projects where the plugin is on. The listener is called synchronously beside
   * core's change: return quickly and defer any I/O. A throw is logged (naming the plugin) and
   * goes no further. Returns the unsubscribe; the plugin's dispose unsubscribes it too, and after
   * it this subscribes nothing.
   */
  onActivity(listener: (event: ActivityEvent) => void): () => void
  /**
   * `event` (its full name, which must start with `<id>.`) to one connection only (plugins E1),
   * through that connection's event sink: past its high-water mark a chunk is dropped and said so,
   * one with `done: true` never is. An unknown or closed caller is a no-op.
   *
   * Four payload fields carry the sink's meaning (any other payload, an object without them or not
   * an object at all, is an ordinary chunk: sent as given, or dropped while congested):
   * - `done: true`: the run's last event, never dropped.
   * - `step` (any value): a step, never dropped; a pending dropped notice waits for the next non-step event.
   * - `profile` (a string): with the event name, which run a chunk belongs to.
   * - `data`: the chunk's text, where the dropped notice puts its own.
   * After chunks were dropped, the run's next non-step event is preceded by one notice of the same event:
   * `{ data: '[output dropped: the connection fell behind]\n' }`, plus `profile` when the run has one.
   */
  emitTo(caller: string, event: string, payload: unknown): void
  /** The project's open windows: what `emit` could reach */
  subscriberCount(projectId: string): number
  /** On for the project (its `plugins` setting, or the manifest's default); false for a project that is not there */
  isEnabled(projectId: string): boolean
  /** Tells every connection the plugin's server-wide state changed (a key, its config): `plugins.changed { id }` */
  changed(): void
  /**
   * The session `terminalId` names in the project, with its worktree's id (null for a Global session;
   * iOS Simulator S4); BAD_REQUEST without one, NOT_FOUND when there is none
   */
  session(projectId: string, terminalId: unknown): { sessionId: string; global: boolean; worktreeId: string | null }
  /**
   * Ptys this plugin owns (shell terminals; PluginTerminals). Undefined on a server without sessions. Installed plugins
   * get it too (the same full trust as the built-ins).
   */
  readonly terminals?: PluginTerminals
  /** The project's values of this plugin's manifest `projectSettings` keys that hold a string; NOT_FOUND for a project that is not there */
  projectSettings(projectId: string): PluginSettingValues
  /** The worktree's agent sessions: its live ones, then ended ones from the history, newest first, no terminalId twice. [] without history. */
  worktreeSessions(projectId: string, worktreeId: string): PluginWorktreeSession[]
  /**
   * The session's transcript: the provider's (when given) `transcript.file`, else each provider's in
   * registry order; null when none finds one. Never throws for a missing file.
   */
  agentTranscript(provider: string | null, cwd: string, agentSessionId: string): Promise<PluginTranscript | null>
  /**
   * Starts a Global session in the project, `prompt` as its first message, recorded in the history as
   * Trek's. It runs `provider` when that agent is on and has Trek's MCP tools, else the project's Global
   * agent when it has them, else throws TOOL_ERROR. `addDirs`: more folders the agent may read (outside the
   * project too, such as the plugin's data folder), for its first launch only (a restart or resume loses
   * them); for agents that take extra folders. Throws NOT_CONFIGURED on a server without sessions: not a
   * wire code (it reaches a client as TOOL_ERROR), so callers map it to their own answer.
   */
  startGlobalSession(projectId: string, p: { title: string; prompt: string; provider?: string; addDirs?: string[] }): { terminalId: string }
  /** The project's quick buttons, session types, automations, workflows and open tasks (learn plugin); NOT_FOUND for a project that is not there */
  projectFlow(projectId: string): PluginProjectFlow
  /**
   * Add to the project's Trek setup as Trek (learn plugin's Accept): each runs the server's own command, so it is
   * checked (BAD_REQUEST, CONFLICT… with its message), stored, shown in every window and recorded in the history as
   * the app's saves are. An automation is made off and a workflow is stored off: only the user turns them on.
   * Throw TOOL_ERROR before the server is ready, NOT_CONFIGURED on a server without project setup.
   */
  addQuickButton(projectId: string, p: { list: 'worktree' | 'global'; label: string; text: string }): Promise<{ id: string }>
  addAutomation(projectId: string, p: { name: string; prompt: string; cron: string; timezone?: string }): Promise<{ id: string }>
  addSessionType(projectId: string, p: { name: string; systemPrompt: string; initialMessage?: string }): Promise<{ id: string }>
  addTask(projectId: string, p: { title: string; details: string }): Promise<{ id: string }>
  addWorkflow(projectId: string, workflow: Record<string, unknown>): Promise<PluginAddedWorkflow>
  /** The project's name (campsite part 3b); NOT_FOUND for a project that is not there */
  projectName(projectId: string): string
  /** The project's worktrees, every repository's, in order (plugins E1); NOT_FOUND for a project that is not there */
  worktrees(projectId: string): PluginWorktree[]
  /** One of them; NOT_FOUND when there is none */
  worktree(projectId: string, worktreeId: string): PluginWorktree
  /** The project's repositories */
  repos(projectId: string): PluginRepo[]
  /** This plugin's settings for the repository (its manifest's `repoSettings`), a copy; {} when none are set */
  repoSettings(projectId: string, repoId: string): PluginSettingValues
  /** This plugin's settings for the branch (its manifest's `branchSettings`), a copy; {} when none are set */
  branchSettings(projectId: string, repoId: string, branch: string): PluginSettingValues
  /**
   * A repository a program may run in (plugins E2), checked as core's own machine methods check one:
   * in the project, still registered on this server, inside its allowed paths. Throws NOT_FOUND,
   * BAD_REQUEST or PATH_DENIED as those methods answer.
   */
  checkedRepo(projectId: unknown, repoId: unknown): PluginRepo
  /**
   * A worktree a program may run in (plugins E2), checked as core's own machine methods check one:
   * present (a `missing` row is BAD_REQUEST), its repository registered, inside the allowed paths
   * (PATH_DENIED). `refresh`: git's worktrees are re-read first (GIT_ERROR when git can't be read)
   * and the branch checked out now must be a branch name (BAD_REQUEST when detached).
   */
  checkedWorktree(projectId: unknown, worktreeId: unknown, options?: { refresh?: boolean }): Promise<PluginWorktree>
  /** The worktrees, in every project, the server is tearing down or holding for a remove, promote or move now (plugins E2), with the CONFLICT message for each */
  busyWorktrees(): { projectId: string; worktree: PluginWorktree; reason: string }[]
  /**
   * The same data file (`name`, one path segment) of the other Local profiles on this machine
   * (plugins E2), to read, never write: each one's `<its dataDir>/plugins/<id>/<name>` where it has
   * one, else its `<its dataDir>/<name>` from before plugins. [] on a server that is not Local.
   * Only for a built-in plugin's files from before plugins (the Colima registry).
   */
  legacySiblingDataFiles(name: string): string[]
  /**
   * `<app data dir>/<name>` on a Local server started with `--import-env-from <app data dir>`
   * (plugins E2): a file the app kept before 5a, for a built-in plugin's one-time take-over.
   * Undefined otherwise.
   */
  legacyImportFile(name: string): string | undefined
  readonly log: { info(message: string): void; warn(message: string): void }
}

export interface PluginCallContext {
  /** The request's `projectId`, when it names one */
  projectId?: string
  /**
   * The connection that sent the request (plugins E1): opaque, one per connection, never on the
   * wire; '' for a call from no connection (an MCP tool, an automation). `host.emitTo`'s address.
   */
  caller: string
}

export type PluginHandler = (params: Record<string, unknown>, ctx: PluginCallContext) => unknown

export interface PluginToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpContentItem = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' | 'image/jpeg' }
const MCP_CONTENT = Symbol.for('trek.mcpContent')
export interface McpContent {
  readonly [MCP_CONTENT]: true
  readonly content: readonly McpContentItem[]
}
/**
 * A tool result sent as MCP content items (an image, say) instead of JSON text (iOS Simulator S4):
 * 1 to 8 items, each text or a base64 PNG/JPEG image; anything else is the error result "bad tool content".
 */
export const mcpContent = (content: McpContentItem[]): McpContent => ({ [MCP_CONTENT]: true, content })
export const isMcpContent = (v: unknown): v is McpContent => typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[MCP_CONTENT] === true

export interface PluginMcpTool {
  definition: PluginToolDefinition
  /** Runs in a project where the plugin is on; a throw is the tool's error result; `mcpContent(...)` sends content items, anything else goes as JSON text */
  call(args: Record<string, unknown>, ctx: { projectId: string; signal?: AbortSignal }): unknown
}

/** The longest text a Speaker says, and the text a Speak step says (W6a; their own pure module, for clients) */
export { MAX_SPOKEN_CHARS, spokenText } from './speech.ts'

/** Says text aloud in the windows that have the project open (Workflows W6a: the Speak step) */
export interface Speaker {
  /**
   * played false with a reason when nobody would hear it (no window has the project open). Rejects with a coded
   * error: NOT_CONFIGURED when speech isn't set up, UPSTREAM when the provider fails (its message, never a key).
   * `source` names who speaks for the windows' bubble ('Workflow: Ship ticket').
   */
  speak(projectId: string, text: string, source: string, signal?: AbortSignal): Promise<{ played: boolean; windows: number; reason?: string }>
}

export interface PluginInstance {
  /** `<id>.<name>` on the wire; they answer whatever a project's enablement (setup is per server) */
  handlers: Record<string, PluginHandler>
  /** Listed and callable only in the projects where the plugin is on */
  mcpTools?: PluginMcpTool[]
  /** Appended to the trek-dev MCP instructions in those projects */
  mcpInstructions?: string
  /** Added to the launch prompt of an agent session with the MCP tools, in those projects */
  sessionPrompt?(projectId: string): string | undefined
  /**
   * Variables for the environment of an agent session in one of the project's worktrees, in the projects where the
   * plugin is on (iOS Simulator S3: TREK_SIM_UDID). Names must be TREK_<ID>_<NAME> (<ID> the plugin id upper-cased,
   * anything not a letter or digit as _; [A-Z0-9_] after it), values strings; any other name (PATH, NODE_OPTIONS,
   * core's TREK_*) is dropped with a warning. Core's TREK_SESSION_ID, TREK_TERMINAL_ID and TREK_WORKTREE_* win, then
   * the agent provider's own env, then plugins in registration order. Called at each launch, synchronously: keep it
   * cheap. A throw is logged and skipped.
   */
  sessionEnv?(projectId: string, worktree: PluginWorktree): Record<string, string> | undefined
  /** A ticket tracker (phase 2): `set_worktree_ticket` parses through it in the projects where the plugin is on */
  ticketProvider?: TicketProvider
  /** Its ticket writes for workflows (Workflows W3b): needs `ticketProvider`, with the same id */
  ticketWriter?: TicketWriter
  /** A pull request host (plugins P3): the watch, `pr.resolve` and the PR tools go through it in the projects where the plugin is on */
  prProvider?: PrServerProvider
  /** It answers workflow Decide steps (Workflows W2a: the typesafe plugin) in the projects where the plugin is on */
  decisionProvider?: DecisionProvider
  /** It says a Speak step's text aloud (Workflows W6a: the voice plugin) in the projects where the plugin is on */
  speaker?: Speaker
  /**
   * Its part in a worktree's teardown (plugins E1). It takes part in every project, on or off there
   * (plugins E3), so keep `plan` and `beforeRepoRemove` cheap where the plugin has made nothing.
   */
  worktreeLifecycle?: WorktreeLifecycle
  /**
   * The coding agents it offers (plugins A1): a built-in plugin's only, each id unique across the
   * server's plugins. Core launches them in session ptys and asks them what is agent-specific.
   */
  agentProviders?: AgentProvider[]
  /** A value for one of the manifest's `projectSettings` keys (already the declared kind): its problem, or null */
  checkProjectSetting?(key: string, value: string): string | null
  /**
   * Server labels (L): labels this machine has because of the plugin (the sim plugin: `ios-simulator`).
   * Run with the server's detection passes (at start and on `server.detectLabels`), 10 s at most; a
   * throw adds nothing. Each label is `name` or `name:version`, lowercase; others are dropped. A plugin
   * installed while the server runs adds its labels at the next detection pass (`server.detectLabels`, the
   * Re-detect button); no timer re-runs the pass.
   */
  labels?(): string[] | Promise<string[]>
  /**
   * WebSocket endpoints at `/<id>/<name>` on the server's HTTP listener(s), with the same hello and token check as
   * the main socket (PROTOCOL.md, "Plugin streams"). Not gated: an installed plugin, run with
   * the built-ins' full trust, may serve them too (like `outlive` and `binaryStdio`). The
   * server doesn't check that the plugin is on for any project: `query` is client-supplied, so a handler that serves
   * project data checks host.isEnabled(projectId) and the worktree itself.
   */
  streams?: Record<string, PluginStreamHandler>
  dispose?(): void
}

/**
 * A WebSocket a plugin serves (plugins: iOS Simulator S1a), already past the hello and token check. A handler or
 * listener that throws is logged; a throwing handler closes the socket with 1011. Register listeners synchronously in
 * the handler (onClose registered after the socket closed never fires). close() twice is harmless.
 */
export interface PluginStreamSocket {
  /** A binary message (Uint8Array) or a text one (string). Dropped once the socket is closed. */
  send(data: Uint8Array | string): void
  /**
   * `code`: 1000, 1001 or 3000-4999; `reason`: at most 123 bytes of UTF-8. A bad one is logged and the socket closes with
   * 1011 instead.
   */
  close(code?: number, reason?: string): void
  /** Text messages from the client (binary ones close the socket with 1003) */
  onMessage(listener: (text: string) => void): void
  onClose(listener: () => void): void
  /** Bytes queued but not yet sent */
  bufferedAmount(): number
}

export interface PluginStreamContext {
  /** The connection id, as PluginCallContext.caller */
  caller: string
  /**
   * The URL's query. The server doesn't check that the plugin is on for any project: `query` is client-supplied, so a
   * handler that serves project data checks host.isEnabled(projectId) and the worktree itself.
   */
  query: URLSearchParams
}

export type PluginStreamHandler = (socket: PluginStreamSocket, ctx: PluginStreamContext) => void

export interface ServerPlugin {
  manifest: PluginManifest
  setup(host: ServerPluginHost): PluginInstance
}

/** Types a plugin's server half. */
export const defineServerPlugin = (plugin: ServerPlugin): ServerPlugin => plugin
