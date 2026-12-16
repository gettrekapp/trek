import type { PluginSettingValues, ProjectPluginSettings } from './plugins/manifest.ts'
import type { RawProjectFile } from './migration'
import type { LlmSelection } from './providers/types'
import type { ConnectionStatus } from './client/connection'
import type { ServerLabels } from './serverLabels'
import type { Automation, ReviewDraft, ServerLoad, Task, WorkerEntry, WorkerStatus, WorktreeServer } from './model/types'
import type { PendingWorkflowDecision, Workflow, WorkflowRunSummary } from './model/workflows'
import type { UpdateStatus } from './protocolV2.ts'

/** A workflow tag assignable to a branch's worktree, configured per project. */
export interface WorktreeTag {
  id: string
  name: string
  /** Hex color, e.g. "#5dabef" — the chip's text, with a translucent background */
  color: string
}

/**
 * Tags a project starts with, in workflow order. Their ids are their names so
 * branchTags written before tags were configurable still resolve.
 */
export const DEFAULT_WORKTREE_TAGS: WorktreeTag[] = [
  { id: 'In Progress', name: 'In Progress', color: '#5dabef' },
  { id: 'In Review', name: 'In Review', color: '#b8a8f0' },
  { id: 'Changes Needed', name: 'Changes Needed', color: '#ff8589' },
  { id: 'Waiting for SQL', name: 'Waiting for SQL', color: '#e2a336' },
  { id: 'In Testing', name: 'In Testing', color: '#55c7e4' },
  { id: 'Ready for Dev', name: 'Ready for Dev', color: '#b8b8b8' },
  { id: 'Ready to Deploy', name: 'Ready to Deploy', color: '#5bb98b' },
  { id: 'Remove', name: 'Remove', color: '#ff7eb0' }
]

/** User-configured quick button shown under every terminal. */
export interface TerminalQuickButton {
  id: string
  /** Button caption */
  label: string
  /** Free-form text pasted into the terminal's input when clicked */
  text: string
}

/** User-configured kind of session, offered by the new-session (+) menu. */
export interface SessionType {
  id: string
  /** Menu label, and the new session's tab title */
  name: string
  /** Appended to the agent's system prompt (Claude: --append-system-prompt) */
  systemPrompt: string
  /** Sent as the first message when a session of this type starts */
  initialMessage?: string
  /** PNG data URL shown on the tabs of sessions of this type */
  icon?: string
  /** Provider/model/effort for sessions of this type; unset = the default */
  llm?: LlmSelection
}

/** @deprecated Use SessionType. */
export type ClaudeSessionType = SessionType

export interface PersistedTerminal {
  title: string
  /** Claude Code session UUID — relaunches resume this session via --resume */
  sessionId: string
  /**
   * Remote terminals only: the daemon-side pty id. If the pty is still
   * running on the server at restore time, the app reattaches to it instead
   * of spawning a fresh claude --resume.
   */
  ptyId?: string
  /** Queued prompt blocks waiting to be sent to this terminal, oldest first */
  queue?: string[]
  /** Session type's system prompt, re-appended on every resume */
  systemPrompt?: string
  /** Session type the session was started from — its icon shows on the tab */
  sessionTypeId?: string
  /** Agent the session runs; resumes always use it. Missing = Claude (older files). */
  llm?: LlmSelection
}

export interface WorktreeInstance {
  id: string
  /** Display name, defaults to branch or directory name */
  name: string
  /** Absolute path to the worktree checkout — on its host's filesystem */
  path: string
  /** Server this worktree lives on; undefined = the local machine */
  serverId?: string
  branch?: string
  /** Terminal sessions captured at save time, restored on open */
  terminals?: PersistedTerminal[]
}

/**
 * A remote machine running the companion daemon (server/). The access token
 * is deliberately NOT here — the .trekproj is plain JSON; tokens live in
 * Electron safeStorage keyed by server id.
 */
export interface ServerConfig {
  id: string
  /** Display name, e.g. "build-box" */
  name: string
  /** wss://host[:port] — plain ws:// is only accepted for loopback */
  url: string
}

export type HostStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'needs-auth' // no token stored on this machine for the server
  | 'error'

export interface ServerStatusEvent {
  serverId: string
  status: HostStatus
  error?: string
}

/** Whether main would send a v1 server's stored token to a URL, and if not, why (see serverTokenRules). Never the token. */
export type ServerTokenCheck =
  | { ok: true }
  | { ok: false; reason: 'none' | 'changed' | 'unbound' | 'invalid'; error: string }

export interface ServerTestResult {
  ok: boolean
  error?: string
  daemonVersion?: string
  /** Whether the tested repository path is in the daemon's allowlist */
  repoOk?: boolean
  claudeAvailable?: boolean
  claudeVersion?: string
}

/** An app-wide trek-server (protocol v2) as the renderer sees it: never the token. */
export interface AppServerInfo {
  /** Client-side id */
  id: string
  name: string
  url: string
  hasToken: boolean
}

/**
 * One entry of main's `appServers:changed` broadcast: the entry as the list
 * has it, and main's own connection to it. `status` is null without a token
 * (main does not connect). Never a token: only `hasToken`.
 */
export interface AppServerLink {
  id: string
  name: string
  url: string
  hasToken: boolean
  /** main's connection's status, or null with no connection */
  status: ConnectionStatus | null
  message: string
  /** From the connection's last welcome */
  serverName?: string
  capabilities?: string[]
  /** The server's version, from the connection's last welcome */
  version?: string
  /** A server that can update itself (the `update` capability): its last update status */
  update?: UpdateStatus
  /**
   * The server said it is restarting into a new version (`daemon.shutdown`, reason `update`):
   * until it is connected again, or RESTART_GRACE_MS passes, the row says so instead of "disconnected".
   */
  updateRestarting?: { version?: string }
  /**
   * main saw this server update to `version` since the app started (it went away to update and
   * came back running it): "Updated to X" is said only then, never for an update found already done.
   */
  updateWitnessed?: { version: string }
  /** The Local entry only: what the supervisor (src/main/localServer.ts) knows of the server */
  local?: LocalServerStatus
}

export type LocalServerState = 'starting' | 'running' | 'stopping' | 'stopped' | 'error'

/** The Local server as main's supervisor sees it; never a token or a port. */
export interface LocalServerStatus {
  state: LocalServerState
  /** Why it is stopped or failed; '' when running */
  message: string
  /** The error offers "Reset local server" (a lock no live server answers for) */
  canReset: boolean
  /** In the error state: what failed. Absent means a start */
  failed?: 'start' | 'stop' | 'restart'
  /** While running */
  pid?: number
  version?: string
  build?: string
  /** While running: it is not the build this Trek bundles */
  skew?: boolean
}

/** `appServers:changed`, and `appServers:links`' answer. `seq` grows with each one: a window keeps the highest. */
export interface AppServersChanged {
  seq: number
  servers: AppServerLink[]
}

/**
 * One session that needs the user, on one app-wide server, as main's attention
 * aggregator lists it (`attention:changed`). Built field by field from the
 * server's `attention` entry and the server list's name: no token, no URL.
 */
export interface AttentionItem {
  /** `JSON.stringify([serverEntryId, projectId, sessionId or 'worktree:<id>'])`: what a window sends back to open or dismiss it */
  key: string
  serverEntryId: string
  /** The user's name for the server entry */
  serverName: string
  projectId: string
  /** '' from a server older than 3d */
  projectName: string
  /** null = a Global panel session */
  worktreeId: string | null
  sessionId: string
  title: string
  status: string
  /** Epoch ms (the server's clock): when it entered attention or done, else when its decision was asked */
  since: number
  /** The open decision's question, shown as-is (the server sends one clean line) */
  question?: string
  /** When the decision was asked (epoch ms) */
  askedAt?: number
  /** A worktree's pull request notice (5c-1): what changed. The entry has no session (`sessionId` ''). */
  pullRequest?: string
  /** A workflow run waiting on the user's answer (W2b): no session (`sessionId` ''); `question` and `askedAt` hold its question and since */
  workflowDecision?: { runId: string; workflowId: string; workflowName: string; nodeId: string }
  /** main's connection to the server is down or failed: this is the last state it saw */
  stale?: true
}

/** `attention:changed`, and `attention:list`'s answer. `seq` grows with each one: a window keeps the highest. */
export interface AttentionChanged {
  seq: number
  /** Newest first */
  items: AttentionItem[]
}

/** Main asks a window to show one of its sessions (a click on a notification or a menu entry). */
export interface SessionSelect {
  projectId: string
  sessionId: string
  /** null = a Global panel session */
  worktreeId: string | null
  /** A workflow run to open instead (a workflow decision's notification or menu entry, W2b) */
  workflowRun?: { workflowId: string; runId: string }
}

/**
 * `v2socket:open`: the relay socket's id, or why there is none. `removed` means
 * the server entry is gone for good (terminal); any other refusal is transient.
 */
export type V2SocketOpenResult = { ok: true; socketId: string } | { ok: false; removed: boolean; reason: string }

/** A plugin stream socket the renderer asks main to open (src/main/v2stream.ts): `path` is `/<plugin id>/<name>`. */
export interface V2StreamOpenRequest {
  serverEntryId: string
  path: string
  /** URL-encoded, as streamQuery() makes it */
  query: string
}

export type V2StreamOpenResult = V2SocketOpenResult

/** Main → renderer on `v2stream:event`: `close` comes once, and never after the page closed the stream itself. */
export interface StreamRelayEvent {
  socketId: string
  type: 'open' | 'text' | 'binary' | 'close'
  data?: string | Uint8Array
  code?: number
  reason?: string
}

/**
 * The renderer's plugin stream surface (window.api.v2Stream): the desktop relay through main, or browserStream on the
 * web and in the phone's simulator page. Here, not in the preload, so code outside Electron can name it.
 */
export interface V2StreamApi {
  open(req: V2StreamOpenRequest): Promise<V2StreamOpenResult>
  send(socketId: string, text: string): void
  /** The bytes of binary frames the page has consumed, so main keeps sending */
  ack(socketId: string, bytes: number): void
  close(socketId: string): void
  /** Returns the unsubscribe */
  onEvent(callback: (event: StreamRelayEvent) => void): () => void
}

/** Remote stack port forwarding: which worktree, on which server entry, and its ports */
export interface PortForwardRequest {
  serverEntryId: string
  projectId: string
  worktreeId: string
  ports: number[]
  /**
   * Which panel forwards ('stack', 'docker'): each scope is its own forward with its own key, so one panel's Stop
   * leaves the other's ports alone. Lowercase letters, at most 16 (PORT_FORWARD_SCOPE_RE).
   */
  scope?: string
}
export type PortForwardPortState =
  | { port: number; state: 'forwarding' }
  | { port: number; state: 'busy'; message: string }
  | { port: number; state: 'refused'; message: string }
  | { port: number; state: 'error'; message: string }
export interface PortForwardEvent {
  /** `${serverEntryId}:${projectId}:${worktreeId}`, then `:${scope}` when the request has one */
  key: string
  ports: PortForwardPortState[]
}

/**
 * The renderer's port forwarding surface (window.api.portForward): main listens on this computer and tunnels to the
 * window's server (src/main/portForward.ts). The web client has none to give (src/web/webApi.ts refuses).
 */
export interface PortForwardApi {
  forward(req: PortForwardRequest): Promise<PortForwardEvent>
  /** `key` is the forward's event key (forwardKey) */
  stop(key: string): void
  /** Later changes (a port the server refused); returns the unsubscribe */
  onEvent(callback: (event: PortForwardEvent) => void): () => void
}

/** The result of a one-shot v2 connection test. */
export interface AppServerTest {
  status: string
  message: string
  serverName?: string
  daemonVersion?: string
  capabilities?: string[]
  /** The welcome's serverId (the Local supervisor checks it against the profile's config) */
  serverId?: string
}

/**
 * "Pair a phone…" (6a): a one-time code from the server, for the QR. Never a token: the phone
 * redeems the code for its own. `url` is the address this app uses for the server.
 */
export interface AppServerPairing {
  url: string
  code: string
  /** ms since the epoch */
  expiresAt: number
  /** `trek://pair?url=…&code=…`, what the QR holds */
  link: string
}

/** Identifies a worktree row: by its v2 id when it has one; else host and path (path alone is ambiguous across servers). */
export interface WorktreeLocator {
  worktreeId?: string
  serverId?: string
  path: string
}

export const hostKey = (serverId?: string): string => serverId ?? 'local'

/** The Sidebar's key for a row (its React key, drag key and saved-order key): `id:<worktreeId>`, else `<host> <path>` */
export const worktreeKey = (loc: WorktreeLocator): string =>
  loc.worktreeId !== undefined ? `id:${loc.worktreeId}` : `${hostKey(loc.serverId)} ${loc.path}`

/** Two locators name one worktree: by id when both have one, else by server and path */
export const sameWorktree = (a: WorktreeLocator, b: WorktreeLocator): boolean =>
  a.worktreeId !== undefined && b.worktreeId !== undefined
    ? a.worktreeId === b.worktreeId
    : a.path === b.path && (a.serverId ?? undefined) === (b.serverId ?? undefined)

/** One git repository in a project, with the data that belongs to it. */
export interface Repository {
  id: string
  /** Section title in the sidebar, defaults to the directory name */
  name: string
  /** Absolute path to the main checkout on the local machine */
  path: string
  /** Server id → absolute path of this repository's clone on that server */
  serverPaths?: Record<string, string>
  worktrees: WorktreeInstance[]
  /** Terminal sessions of the primary (main repo) tab, captured at save time */
  primaryTerminals?: PersistedTerminal[]
  /** Free-form notes, keyed by branch name */
  branchNotes?: Record<string, string>
  /**
   * Workflow tag ids, keyed by branch name — so a tag survives the worktree
   * being promoted to primary, deleted and re-created, etc.
   */
  branchTags?: Record<string, string>
  /** Enabled custom tag ids, keyed by branch name */
  branchCustomTags?: Record<string, string[]>
  /**
   * Linked tickets, keyed by branch name (survives promote/delete): a Linear
   * issue identifier ("TOW-123") or a numeric Azure DevOps work item id.
   */
  branchTickets?: Record<string, string>
  /** Pull request links (a PR provider's canonical form, or any http(s) link), keyed by branch name (survives promote/delete) */
  branchPullRequests?: Record<string, string>
  /** Branches whose linked PR the server watches (5c-1) */
  branchPrWatches?: Record<string, true>
  /** The watched PR's last report, by the id of the worktree that holds it (the row's `worktreeId`) (5c-1) */
  worktreePrNotices?: Record<string, string>
  /** The Changes tab's draft reviews, by the id of the worktree that holds each (the row's `worktreeId`) (5c-2) */
  worktreeReviews?: Record<string, ReviewDraft>
  /**
   * Environment variables for the branch's Docker environment, keyed by branch
   * name (survives promote/delete). Raw .env-style text ("KEY=value" lines) —
   * injected into the docker compose process env for variable substitution.
   */
  branchEnvVars?: Record<string, string>
  /**
   * Repo-relative paths (e.g. ".trek") symlinked from the main repository
   * into every newly created worktree — for local-only folders like database
   * backups and secrets that aren't committed.
   */
  linkedDirs?: string[]
  /** Per-worktree Colima VMs: the old field (v1 files, the settings overlay); the window reads `pluginSettings.env` */
  environments?: EnvironmentSettings
  /** The plugins' settings for the repository, by plugin id (plugins E1; shown to their client halves since E3) */
  pluginSettings?: Record<string, PluginSettingValues>
  /** The plugins' settings for each branch: branch → plugin id → values (plugins E1, E3) */
  branchPluginSettings?: Record<string, Record<string, PluginSettingValues>>
}

export interface BotSettings {
  enabled: boolean
  /** Set when the user located the folder; otherwise it sits next to the project file. */
  folder?: string
}

export interface ProjectFile {
  version: 3
  name: string
  /** At least one entry. The first holds the Global sessions' working directory. */
  repositories: Repository[]
  /** Command launched in each terminal (defaults to "claude") */
  claudeCommand?: string
  /** Extra flags for every claude launch — overrides claudePermissionMode when set */
  claudeArgs?: string
  /** --permission-mode for new Claude sessions (defaults to "auto") */
  claudePermissionMode?: string
  /** Remote servers running the companion daemon */
  servers?: ServerConfig[]
  /** Favorited docker containers, by container name */
  dockerFavorites?: string[]
  /** The most worktree dev stacks that may run at once in the project (a workflow's Start stack waits for a slot); a whole number, 1 to 50; absent = no limit */
  maxRunningStacks?: number
  /** Azure DevOps org/project URL, e.g. https://dev.azure.com/org/Project (the azure-devops plugin's project setting) */
  azureDevOpsBaseUrl?: string
  /** Linear workspace slug (linear.app/<slug>/...) — turns issue identifiers into links (the linear plugin's project setting) */
  linearWorkspace?: string
  /** The shell a shell terminal runs instead of the server user's default (the shell plugin's project setting) */
  shellPath?: string
  /** Workflow tags offered for worktrees, in order (undefined = DEFAULT_WORKTREE_TAGS) */
  worktreeTags?: WorktreeTag[]
  /** Custom tags, any number of which can be toggled on per branch */
  customTags?: WorktreeTag[]
  /** Play a sound when Claude becomes ready for input (default off) */
  audioAlerts?: boolean
  /** Background of the window's top bar, #rrggbb (undefined = default) */
  titleBarColor?: string
  /** Shown beside the project name in the top bar, as a data:image/ URL */
  logoImage?: string
  /** Shown at the top of the sidebar, as a data:image/ URL */
  bannerImage?: string
  /** Quick buttons shown under every terminal — clicking pastes the text into the input */
  terminalButtons?: TerminalQuickButton[]
  /** Quick buttons shown under the global Claude terminal instead of terminalButtons */
  globalTerminalButtons?: TerminalQuickButton[]
  /** Appended to the global Claude session's built-in system prompt */
  globalSystemPrompt?: string
  /** Project bot. Saved with the project; `saveProject` spreads the whole object. */
  bot?: BotSettings
  /** Appended to every worktree Claude session's system prompt (not the global session) */
  sessionSystemPrompt?: string
  /** Session types offered by the new-session (+) menu */
  sessionTypes?: SessionType[]
  /** Default provider/model/effort for new sessions — overrides the app-wide default */
  llmDefault?: LlmSelection
  /** Provider for new Global panel tabs (must support MCP); falls back to the session default */
  globalLlm?: LlmSelection
  /** Sidebar order, as worktreeKey()s (`id:<worktreeId>` in a server window) — worktrees not listed sort after these */
  worktreeOrder?: string[]
  /** Tabs of the global (project-wide) Claude panel, in tab order */
  globalSessions?: GlobalSession[]
  /** The server's automations for the project (projected; never saved in a project file) */
  automations?: Automation[]
  /** The server's tasks for the project (projected; never saved in a project file) */
  tasks?: Task[]
  /** The server's workflows for the project (projected; never saved in a project file) */
  workflows?: Workflow[]
  /** The project's queued, running and waiting runs (projected; set by the server) */
  workflowRuns?: WorkflowRunSummary[]
  /** The project's Request decision steps waiting for an answer, oldest first (projected; set by the server; absent when none) */
  pendingDecisions?: PendingWorkflowDecision[]
  /** The Tasks page and the Tasks MCP tools (absent = on) */
  tasksEnabled?: boolean
  /** Each plugin's on/off for this project (plugin system phase 1); a plugin not named uses its default */
  plugins?: ProjectPluginSettings
  /** Worker servers (runtime, from home's topic): the project's attached workers; absent when none */
  workers?: WorkerEntry[]
  /** Worker servers (runtime, from home's topic): each worker's link, by worker id */
  workerStatus?: Record<string, WorkerStatus>
  /** Worker servers (runtime, from home's topic): the home server's own load */
  homeLoad?: ServerLoad
  /** Server labels (L, runtime, from home's topic): the home server's labels; absent until the topic has them */
  homeLabels?: ServerLabels
}

export interface GlobalSession {
  /** Claude session UUID */
  sessionId: string
  title: string
  /** Agent the tab runs. Missing = Claude. */
  llm?: LlmSelection
}

/** What a new window starts with. */
export interface InitialWindowState {
  /** The start screen's view to show first (File → New Project… or Open on Server… with no empty window) */
  menu: 'new-project' | 'open-on-server' | null
  /** Set when the window holds a server project. */
  server: { serverEntryId: string; projectId: string } | null
  /** A session to show once the project is in (asked for before the window was listening) */
  select: SessionSelect | null
  /** The window's sidebar is hidden (View → Toggle Sidebar): remembered per window by main. */
  sidebarHidden: boolean
}

/** One entry in recent-projects.json: a project file, or a project on an app-wide trek-server. */
export type RecentEntry =
  | { kind: 'file'; path: string }
  | { kind: 'server'; serverEntryId: string; projectId: string; name: string; serverName: string }

export interface OpenedProject {
  filePath: string
  /** As read from disk: setProject migrates it, so it may still be an older version. */
  project: RawProjectFile
}

export interface GitWorktreeInfo {
  /**
   * The v2 worktree id, set by the desktop projector. Rows are told apart by it, never by path: two servers' rows can
   * share one (a worker's clone at home's path).
   */
  worktreeId: string
  path: string
  /** Stamped by the multi-host aggregation layer; undefined = local */
  serverId?: string
  /** Stamped by the same layer as serverId: the repository this row belongs to */
  repoId?: string
  branch?: string
  head?: string
  isMain: boolean
  /**
   * git reports the worktree's directory as gone (`prunable` in the porcelain
   * listing): it is registered but cannot be used until pruned.
   */
  prunable?: boolean
  /**
   * Dirty/ahead/behind are NOT filled in by listWorktrees — that would cost
   * two git processes per worktree on every poll. They are merged in from the
   * slower worktreeStatuses sweep, and stay undefined until it has run.
   */
  dirty?: boolean
  /** Commits ahead of upstream (undefined when there is no upstream) */
  ahead?: number
  /** Commits behind upstream (undefined when there is no upstream) */
  behind?: number
  /** The worker server this row lives on (worker servers); absent: the window's own server */
  worker?: WorktreeServer
  /** Worker servers: the row's worker is not connected; the row is its last known state */
  workerOffline?: boolean
}

/** A row as `git worktree list` gives it, before it has an id (the host's and the server's git listings) */
export type ListedWorktree = Omit<GitWorktreeInfo, 'worktreeId'>

/**
 * Per-worktree git state, polled separately from the worktree list: reading it
 * costs a `git status` and a `git rev-list` in every worktree, so with many
 * worktrees this is the expensive half and runs on a much slower cadence.
 */
export interface WorktreeStatus {
  path: string
  /** Uncommitted changes present (undefined when unreadable) */
  dirty?: boolean
  ahead?: number
  behind?: number
}

export type ChangedFileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export interface ChangedFile {
  path: string
  /** Previous path, for renames */
  oldPath?: string
  status: ChangedFileStatus
  added: number
  deleted: number
  binary: boolean
  /** Untracked file too large to read on each poll; no line counts */
  tooLarge?: boolean
  /** Untracked file that could not be read (e.g. permissions); no line counts */
  unreadable?: boolean
  /**
   * It has staged, unstaged or untracked work against HEAD that `worktree.discard` can throw
   * away: every file of the uncommitted source, those of the branch that have some; never a
   * commit's. Absent from servers older than discard.
   */
  uncommitted?: boolean
}

/**
 * What the Changes tab compares (5c-2): the branch against its base (what it would add to the
 * default branch, uncommitted work included; the default), the uncommitted work alone (staged,
 * unstaged and untracked, against HEAD), or one commit against its first parent.
 */
export type ChangesSource = { kind: 'branch' } | { kind: 'uncommitted' } | { kind: 'commit'; sha: string }

/** One of the newest commits on a worktree's HEAD (`worktree.commits`, 5c-2). */
export interface CommitInfo {
  /** The full hex object id */
  sha: string
  /** The first line of its message, at most 200 characters */
  subject: string
  author: string
  /** Author time, epoch ms */
  at: number
}

/** What a worktree would add to the default branch, uncommitted work included. */
export interface WorktreeChanges {
  /** The default branch compared against; null when comparing to HEAD */
  base: string | null
  files: ChangedFile[]
}

export interface SkillInfo {
  /** Slash-command name, without the leading "/" */
  name: string
  description?: string
  source: 'project' | 'user'
  /** skill = .claude/skills/<name>/SKILL.md, command = .claude/commands/<name>.md */
  kind: 'skill' | 'command'
}

export interface ContainerInfo {
  id: string
  name: string
  image: string
  /** docker state: running, exited, paused, restarting, created, dead */
  state: string
  /** human status line, e.g. "Up 2 hours (healthy)" */
  status: string
  ports: string
}

export type ContainerAction = 'start' | 'stop' | 'restart'

/** The docker compose runs the Docker tab's menu offers (`docker.compose`); the server owns their arguments. */
export type ComposeAction = 'up' | 'upBuild' | 'restart' | 'stop' | 'down' | 'pull'

export interface DockerLogEvent {
  data: string
  /** true on the final event of a compose run */
  done?: boolean
}

/** Settings for per-worktree isolated Docker environments (Colima VMs). */
export interface EnvironmentSettings {
  /** Feature opt-in (default off) */
  enabled: boolean
  /** VM CPUs (default 2) */
  cpu?: number
  /** VM memory in GiB (default 4) */
  memory?: number
  /** VM disk in GiB (default 20) */
  disk?: number
  /**
   * Give each VM its own reachable IP via --network-address (default on).
   * Needs Colima's vmnet sudo helper; when off, ports forward to localhost
   * and fixed host ports collide across worktrees again.
   */
  networkAddress?: boolean
  /**
   * Run x86_64 images via Rosetta 2 (default off). Switches new VMs to
   * Apple's VZ runtime (--vm-type vz --vz-rosetta); Apple Silicon only.
   */
  rosetta?: boolean
  /**
   * Compose file path relative to the worktree (default "docker-compose.yml").
   * May be a comma-separated list — each file becomes a -f flag, layered in
   * order (e.g. "docker-compose.yml,docker-compose.override.yml").
   */
  composeFile?: string
  /**
   * The repository path this repository's VM names hash, when it is not `path`: set by
   * a .trekproj import whose file had another spelling of the path (a symlink, `/var`
   * for `/private/var`, a trailing slash). See envRepoKey.
   */
  profileKey?: string
}

/**
 * A worktree's dev stack from the repo's docker/stack/stack.sh (one compose
 * project per checkout on the shared Docker, ports from a registry block).
 */
export interface StackStatus {
  /** The worktree has docker/stack/stack.sh */
  available: boolean
  /** Stack slug — compose project is trek-<slug> */
  slug?: string
  /** First port of the stack's block; undefined until its first `up` */
  port?: number
  /** Running containers in the stack's compose project */
  containers: number
  /** A `stack.sh up` process is alive (it stays attached while the stack runs) */
  upRunning: boolean
  stopping: boolean
  /** trek/admin is cloned for this stack, so it serves on port + 5 */
  hasAdmin: boolean
  /** The stack has run here, so `stack.sh destroy` has a database and volumes to remove */
  created: boolean
}

export interface StackLogChunk {
  /** Identifies the log file; each start writes a new one */
  fileId: number
  text: string
  offset: number
}

export interface PtyDataEvent {
  id: string
  data: string
  /** Ring-buffer replay after a remote reattach — skip activity heuristics */
  replay?: true
}

export interface PtyExitEvent {
  id: string
  exitCode: number
}

/** Remote pty's connection dropped — the session is still running. */
export interface PtyDetachedEvent {
  id: string
}

/** Clear the terminal before a remote replay repaints it. */
export interface PtyResetEvent {
  id: string
}

export type TerminalStatus =
  | 'starting'
  | 'working'
  | 'attention' // claude asked a question / rang the bell
  | 'done' // output settled after activity
  | 'complete' // user marked it fully complete — status tracking paused
  | 'idle' // user has seen the latest state
  | 'exited'

/** A tool call from the MCP server, forwarded to the renderer to execute. */
export interface McpCallRequest {
  callId: string
  name: string
  args: Record<string, unknown>
}

export interface McpCallResponse {
  ok: boolean
  result?: unknown
  error?: string
}

