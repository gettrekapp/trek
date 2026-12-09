// Server-side domain model (protocol v2). The server is the only writer; clients
// receive it as topic snapshots plus JSON patches (see ../sync/). Type-only, so
// it is safe for `node --test`, the daemon and a React Native client.
import type { ServerLabels } from '../serverLabels.ts'
import type { LlmSelection } from '../providers/types.ts'
import type { ChangesSource, EnvironmentSettings, ProjectFile } from '../types.ts'
import type { PluginSettingValues } from '../plugins/manifest.ts'
import type { PendingWorkflowDecision, Workflow, WorkflowRunSummary } from './workflows.ts'

/**
 * Computed on the server from the terminal's live output:
 * working = producing output; attention = rang the bell (waiting on the user);
 * done = went quiet after activity; complete = user marked it fully complete
 * (tracking paused); idle = seen, or not running; exited = the process ended.
 */
export type SessionStatus = 'working' | 'attention' | 'done' | 'complete' | 'idle' | 'exited'

export interface Session {
  /** Server-assigned handle; clients address the session by this id. */
  id: string
  /**
   * The agent CLI's own session id, used to resume. Equal to `id` when the agent
   * accepts a preset id; otherwise unset until it has been discovered (Codex).
   */
  agentSessionId?: string
  title: string
  /** Agent the session runs; resumes always use it. */
  llm: LlmSelection
  sessionTypeId?: string
  /** Session type's system prompt, re-appended on every resume */
  systemPrompt?: string
  /** Prompt blocks waiting to be sent, oldest first */
  queue: string[]
  status: SessionStatus
  /** Set while a pty runs the session */
  ptyId?: string
  /** Set once the session's process has exited */
  exitCode?: number
  /**
   * The agent asked the user to decide something (MCP `request_decision`).
   * Runtime only; cleared by input to the session or `session.dismissDecision`.
   */
  decision?: SessionDecision
  /** What the server opened the session for; set by the server only. Absent: a normal session. */
  context?: SessionContext
  /**
   * Main checkout sessions only, set by the server: the branch the session belongs to (the one the main checkout
   * was on when it started there, or the branch a promote brought it in with). A promote that switches the main
   * checkout off that branch, or a demote of it, takes the session along to the branch's worktree; a session on
   * the default branch stays. Absent (a worktree's session, or one from before): it goes with the main checkout's branch.
   */
  branch?: string
}

/**
 * Why a session exists beyond a user opening it. `automation`: the automation's run tab (a Global
 * session): its runs reuse it, renewing it as a new conversation (PROTOCOL.md, "Automations").
 * `workflow`: started by a workflow run's Start agent step (PROTOCOL.md, "Workflows").
 */
export type SessionContext =
  | { kind: 'automation'; automationId: string }
  | { kind: 'workflow'; workflowId: string; runId: string; nodeId: string }

export interface SessionDecision {
  /** One-line summary of the decision needed */
  question: string
  /** Epoch ms when it was asked */
  at: number
}

/** Data a project keeps per branch, so it survives the worktree being deleted and re-created. */
export interface BranchData {
  /** Workflow tag id */
  tag?: string
  /** Enabled custom tag ids */
  customTags?: string[]
  note?: string
  /** Linear issue identifier ("TOW-123") or Azure DevOps work item id */
  ticket?: string
  /** Pull request link: a PR provider's canonical form, or any http(s) link (generic chip, no watch) */
  pr?: string
  /** .env-style text for the branch's Docker environment */
  env?: string
  /** The server watches `pr` (5c-1): on while present; cleared with `pr`, and by the server after merged or closed */
  prWatch?: PrWatch
  /**
   * W5: the PR link `branch.setPr` set, until the watcher first reads it: open → the workflows' `opened` event, merged
   * or closed → nothing. Cleared with `pr`. A link from before W5 has none, so it never fires.
   */
  prOpenPending?: string
  /** W5: when `branch.setPr` set `prOpenPending` (ms); `opened` fires only within PR_OPENED_WINDOW_MS of it, and never without it */
  prOpenPendingAt?: number
  /** Each plugin's per-branch settings (plugins E1, its manifest's `branchSettings`), by plugin id; they move with the branch */
  pluginSettings?: Record<string, PluginSettingValues>
}

/** A pull request watch. `seen` is what the last poll saw; absent until the first poll (the baseline, which reports nothing). */
export interface PrWatch {
  seen?: PrSeen
}

/** What a watch remembers between polls, so a server restart reports nothing twice. */
export interface PrSeen {
  /** `<head commit> <checks state>`: a new push, or the same run settling, is a new moment */
  checks: string
  /** The PR's host last said it conflicts with its base (UNKNOWN keeps the previous answer) */
  conflict: boolean
  /** ISO time of the newest review or comment by someone other than the PR's author or the provider's signed-in user (GitHub: gh's) */
  commentsAt?: string
  /** How many of those were at `commentsAt` (times are to the second), so one more in the same second still counts */
  commentsAtCount?: number
  /**
   * The PR's review decision at the last poll that told it (Workflows W3b; prWatch.ts PrReview). Absent
   * (a watch saved before W3b): the next poll is a baseline for it, so no review event comes from it.
   */
  review?: 'approved' | 'changesRequested' | 'none'
}

/** What a watched pull request last reported (5c-1). Runtime only, like a session's status. */
export interface PrNotice {
  /** "PR #12" */
  title: string
  /** One line: what changed, and where its prompt went */
  text: string
  url: string
  /** Epoch ms, the server's clock */
  at: number
}

/** A worker server attached to a project on its home server (worker servers). Saved on home. */
export interface WorkerEntry {
  /** Home-assigned id */
  id: string
  /** ws:// or wss:// URL home connects to */
  url: string
  /** The worker's server name, refreshed on each welcome */
  name: string
  /** Whether Auto may place new worktrees there */
  accepting: boolean
}

/** One server's load, from `server.load`. `loadavg1` is null on Windows. */
export interface ServerLoad {
  runningAgents: number
  loadavg1: number | null
  cpus: number
}

/** A worker's link as home sees it. Runtime only. */
export interface WorkerStatus {
  state: 'connecting' | 'connected' | 'offline' | 'needs-auth' | 'incompatible'
  message?: string
  load?: ServerLoad
  /** Home repositories this worker has no clone of (no registered repo with the same origin) */
  unmatchedRepoIds?: string[]
  /** Server labels (L): the worker's labels as it last said; kept while offline */
  labels?: ServerLabels
  /** The worker is older than server labels: its OS label comes from its welcome, and its tags can't be edited */
  labelsReadOnly?: boolean
  /**
   * Worker servers 2c-2b: the worker capabilities clients gate on (workerRows.ts WORKER_CLIENT_CAPS: workerStacks,
   * workerPromote), from its last welcome; kept while offline. Absent before its first welcome
   */
  capabilities?: string[]
}

/** Which worker a worktree row lives on (absent: the home server itself). */
export interface WorktreeServer {
  id: string
  name: string
}

export interface Worktree {
  id: string
  /** Display name, defaults to branch or directory name */
  name: string
  /** Absolute path on the server's filesystem */
  path: string
  branch?: string
  head?: string
  /** The repository's main checkout */
  isMain: boolean
  /** Filled by the server's slower status poll; undefined until it has run */
  dirty?: boolean
  ahead?: number
  behind?: number
  /**
   * Git no longer lists this worktree, but it holds sessions or a review
   * draft, so the server keeps the row. Not polled for status; worktree.remove drops it.
   */
  missing?: boolean
  /** Whether the worktree's sessions are running (loaded) or only saved */
  loaded: boolean
  sessions: Session[]
  /** Its watched pull request's last report, until dismissed (`prWatch.dismiss`) or replaced. Runtime only. */
  prNotice?: PrNotice
  /** The Changes tab's draft review (5c-2): saved with the project, until sent or discarded */
  review?: ReviewDraft
  /**
   * The last review revision handed out on this worktree (5c-2), saved with the project and kept
   * once the draft is sent, discarded or emptied: the next draft's revision is above it, so a
   * revision never repeats on a worktree.
   */
  reviewRevision?: number
  /** Worker servers: the worker this row lives on; absent for the server's own worktrees. Set by the home server. */
  server?: WorktreeServer
  /** Worker servers: the worker is not connected; the row is its last known state. */
  serverOffline?: boolean
  /** Worker servers 2c-2a: on a worker's row, the path of that worker's clone of the repository (quick buttons' [repo_path]). Set by the home server. */
  serverRepoPath?: string
}

/** A worktree's draft review: line comments on its diffs, sent to a session as one prompt (5c-2). */
export interface ReviewDraft {
  /** Goes up by one on every change, never repeating on the worktree; `review.send` and `review.clear` compare it */
  revision: number
  /** In the order they were written */
  comments: ReviewComment[]
}

/** Who wrote a review comment when it was not the user: an agent, through the MCP tools. */
export interface ReviewAuthor {
  kind: 'mcp'
  /** Its session's title when the call named one of this project's sessions */
  sessionTitle?: string
}

/** One line comment. It keeps the line's text, so it can still be sent once the line has changed. */
export interface ReviewComment {
  /** Server-assigned */
  id: string
  /** The diff it was written on */
  source: ChangesSource
  /** The file's path in that diff (its new name for a rename) */
  path: string
  /** `old`: a removed line, numbered in the old file; `new`: an added or unchanged line, in the new file */
  side: 'old' | 'new'
  /** 1-based */
  line: number
  /** The line as it read when the comment was written, without the diff's +, - or space */
  lineText: string
  body: string
  /** Epoch ms, the server's clock: when it was written or last edited */
  at: number
  /** Set by the server for a comment an agent wrote (add_review_comment); absent: the user wrote it */
  by?: ReviewAuthor
}

export interface Repository {
  id: string
  /** Section title in the sidebar */
  name: string
  /** Absolute path of the main checkout on the server */
  path: string
  /** Repo-relative paths symlinked from the main checkout into new worktrees */
  linkedDirs?: string[]
  /** Per-worktree isolated Docker environments */
  environments?: EnvironmentSettings
  /** Each plugin's per-repository settings (plugins E1, its manifest's `repoSettings`), by plugin id */
  pluginSettings?: Record<string, PluginSettingValues>
  /** Keyed by branch name */
  branchData: Record<string, BranchData>
  worktrees: Worktree[]
}

/**
 * Today's project-file settings, minus what the model holds elsewhere.
 * `worktreeOrder` entries are worktreeIdOrderKey()s (`<repoId> id:<worktreeId>`), or legacy worktreeOrderKey()s
 * (`<repoId> <path>`) that clients migrate to the id form.
 */
export type ProjectSettings = Omit<
  ProjectFile,
  | 'version'
  | 'name'
  | 'repositories'
  | 'servers'
  | 'globalSessions'
  | 'automations'
  | 'tasks'
  | 'workflows'
  | 'workflowRuns'
  | 'pendingDecisions'
  // Worker servers: projected from home's topic, never settings
  | 'workers'
  | 'workerStatus'
  | 'homeLoad'
  | 'homeLabels'
>

/** An automation's schedule: a 5-field cron read as wall-clock time in `tz` (src/shared/cron.ts). */
export interface AutomationSchedule {
  cron: string
  /** IANA timezone, e.g. "America/New_York" */
  tz: string
}

export interface AutomationRun {
  /** When the run was started or recorded (ms since epoch) */
  at: number
  /** The slot it was for; absent for manual runs */
  slot?: number
  trigger: 'schedule' | 'manual' | 'missed'
  /** skipped: the run tab was still busy with the previous run, so nothing was started */
  outcome: 'ran' | 'failed' | 'skipped'
  /** The Global session it ran in (ran): the automation's run tab, new or renewed */
  sessionId?: string
  /** The workflow run it started (ran, for an automation that runs a workflow) */
  workflowRunId?: string
  /** Why it failed or was skipped, at most 200 characters */
  error?: string
}

/** Slots that passed while the server could not run them, waiting for the user's answer. */
export interface AutomationMissed {
  /** The first missed slot */
  since: number
  /** Slots missed since then */
  count: number
}

/**
 * What an automation that runs a workflow starts on each run: a Run by hand workflow, on the worktree that has
 * `worktree.branch` checked out in `worktree.repoId` (a schedule trigger's pin; absent for a workflow that allows
 * no worktree), with `inputs` (by input key).
 */
export interface AutomationWorkflow {
  workflowId: string
  worktree?: { repoId: string; branch: string }
  inputs?: Record<string, unknown>
}

/**
 * A project's scheduled prompt: each run starts its run tab (one Global session) anew with `prompt` as its first message.
 * With `workflow`, each run starts a run of that workflow instead (no run tab; `prompt` is unused and may be '').
 */
export interface Automation {
  id: string
  name: string
  prompt: string
  schedule: AutomationSchedule
  enabled: boolean
  /** Unset: the project's Global agent */
  llm?: LlmSelection
  /** Set: the automation runs this workflow instead of sending `prompt` */
  workflow?: AutomationWorkflow
  createdAt: number
  /** The latest slot handled (ran, failed or counted as missed); starts at createdAt */
  lastSlot: number
  missed?: AutomationMissed
  /** Newest first, at most 20 */
  history: AutomationRun[]
}

/** What `automation.save` takes: the user-editable fields (no `id` = create). */
export interface AutomationInput {
  id?: string
  name: string
  prompt: string
  schedule: AutomationSchedule
  enabled: boolean
  llm?: LlmSelection | null
  /** Absent: keeps the stored one (an older client's save never drops it); null: a prompt automation */
  workflow?: AutomationWorkflow | null
}

/** One time a task was started in a new worktree (task.start). */
export interface TaskStart {
  /** ms since epoch */
  at: number
  repositoryId: string
  worktreeId: string
  branch: string
  /** Absent when the worktree was made but its session failed to start */
  sessionId?: string
  /** W3a: the workflow the start ran instead of a session (`task.start { workflowId }`) */
  workflowId?: string
}

/** A project task (the Tasks page; PROTOCOL.md, "Tasks"). */
export interface Task {
  id: string
  /** 1–200 characters, one line */
  title: string
  /** Markdown, at most 20 000 characters; absent when empty */
  details?: string
  /** Free text, at most 80 characters, one line; absent when empty */
  status?: string
  createdAt: number
  /** Bumped by every change; `task.save`'s `expectedUpdatedAt` is checked against it */
  updatedAt: number
  completedAt?: number
  archivedAt?: number
  /** Newest last, at most 20 */
  starts?: TaskStart[]
}

/** `task.save`'s task: no id creates one. Empty or absent details/status clear them. */
export interface TaskInput {
  id?: string
  title: string
  details?: string | null
  status?: string | null
}

export interface Project {
  id: string
  name: string
  settings: ProjectSettings
  /** At least one. The first holds the Global panel's working directory. */
  repositories: Repository[]
  /** Tabs of the project-wide Global panel, in tab order */
  globalSessions: Session[]
  /** Scheduled prompts (absent = none) */
  automations?: Automation[]
  /** The project's tasks, in list order (absent = none) */
  tasks?: Task[]
  /** Workflows (PROTOCOL.md, "Workflows"); absent when none */
  workflows?: Workflow[]
  /** Runs queued, running or waiting; absent when none. Set by the server. */
  workflowRuns?: WorkflowRunSummary[]
  /** Request decision steps waiting for an answer (W2b), oldest first; absent when none. Set by the server. */
  pendingDecisions?: PendingWorkflowDecision[]
  /**
   * E3's switch (plugins): the old `environments`/`env` fields are retired, so an env plugin copy
   * without its old field is not read as one an older Trek cleared (server/src/projects/legacyEnv.ts).
   * Kept by a load, an import and a move; set by nothing yet: the release that stops writing the
   * old fields sets it (plugins E3, revision 2).
   */
  envFieldsRetired?: boolean
  /** Worker servers attached to this project (home side; saved) */
  workers?: WorkerEntry[]
  /** Each worker's link (runtime, published only while `workers` is non-empty) */
  workerStatus?: Record<string, WorkerStatus>
  /** The home server's own load (runtime, published only while `workers` is non-empty) */
  homeLoad?: ServerLoad
  /** Server labels (L): the home server's own labels (runtime, published only while `workers` is non-empty) */
  homeLabels?: ServerLabels
  /**
   * Worker side: this project exists to hold a home project's worktrees; hidden from lists and attention.
   * `bridged`: its last bind carried home's tools (worker servers 2a), so after a restart, until home
   * binds again, its agents get no tools rather than this server's own.
   */
  workerOf?: { serverId: string; projectId: string; bridged?: boolean }
}

export interface HealthWarning {
  code: 'PERSIST_FAILED' | 'LOAD_FAILED' | 'REPO_UNAVAILABLE' | 'HISTORY_FAILED'
  message: string
  /** Epoch ms when the condition started */
  since: number
}

export interface ServerInfo {
  /** Stable UUID, generated on the server's first start */
  serverId: string
  name: string
  version: string
  health: HealthWarning[]
}

export interface ProjectSummary {
  id: string
  name: string
}

/**
 * A session that needs the user, as listed by the `attention` topic: one in
 * `attention` or `done`, or one with an open decision (in any status). A
 * worktree's pull request notice (5c-1) is listed too: `sessionId` '', `title`
 * the notice's ("PR #12"), `status` 'attention', `since` its `at`, and
 * `pullRequest` set, so a client older than 5c-1 still lists it as needing attention.
 * A Request decision waiting in a workflow run (W2b) is listed too: `sessionId` '', `title` the
 * workflow's name, `status` 'attention', `since` when its step started, and `workflowDecision` set.
 */
export interface AttentionEntry {
  projectId: string
  /** null = a Global panel session */
  worktreeId: string | null
  sessionId: string
  title: string
  status: SessionStatus
  /** Epoch ms when the session entered `attention` or `done`; otherwise when its decision was asked */
  since: number
  /** The session's open decision */
  decision?: SessionDecision
  /** The project's name, so a client can label the entry without the project topic */
  projectName: string
  /** The project's `audioAlerts` setting, when on: the client plays its alert sound */
  audioAlerts?: true
  /** A worktree's pull request notice (5c-1): what changed. Its entry has no session (`sessionId` ''). */
  pullRequest?: { text: string; url: string }
  /** A workflow's Request decision waiting for an answer (W2b). Its entry has no session (`sessionId` ''); `worktreeId` is the run's subject. `step` is the waiting step's index, which an answer names */
  workflowDecision?: { runId: string; workflowId: string; workflowName: string; nodeId: string; step: number; question: string }
}
