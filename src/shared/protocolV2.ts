// Protocol v2, the wire protocol between clients (the desktop app, a future mobile app) and
// trek-server: JSON text frames over WebSocket. The server owns all project state; clients send
// domain commands and subscribe to topics (snapshot + JSON patches). See PROTOCOL.md. This file is
// the single source of truth for frame shapes. (Protocol v1, the per-call git and pty methods of
// the file windows, was retired in phase 4e: a v1 hello is refused with UPGRADE_CLIENT.)
import type { ServerLabels } from './serverLabels.ts'
export type { ServerLabels } from './serverLabels.ts'
import type { MoveBranchData, MoveCandidate, MoveExport, MoveHistoryChunk, MovePlan, MoveReceived, MoveSession } from './move.ts'
import type {
  AttentionTopic,
  ProjectTopic,
  ServerTopic,
  Topic,
  TopicSnapshot
} from './model/topics.ts'
import type { AutomationInput, ProjectSettings, ProjectSummary, Project, ServerLoad, TaskInput } from './model/types.ts'
import type { LlmProviderId, LlmSelection } from './providers/types.ts'
import type { PrimaryBlock, RunStatus, TicketSearchProvider, TicketStatuses, WorkflowInputDraft, WorkflowProblem, WorkflowRun, WorkflowRunSummary } from './model/workflows.ts'
import type { StackUsage } from './stacks.ts'
import type { TunnelPort } from './tunnel.ts'
import type { DecideAvailability } from './workflows/validate.ts'
import type { StatePatch } from './sync/topicState.ts'
import type { PushKinds } from './push.ts'
import type { PluginPresence, PluginSettingValues } from './plugins/manifest.ts'
import type { AgentApprovalMode, AgentCapabilities, AgentModel, AgentUsage } from './plugins/agents.ts'
import type { HistoryAddedEvent, HistoryEvent, HistoryPage } from './model/history.ts'
import type { PromoteClaimResult, PromotePlan, PromoteRequestEvent, PromoteResult, PromoteSettledEvent } from './promote.ts'
import type { UiFocusEvent, UiReportParams } from './ui.ts'
import type { McpToolCatalog } from './mcpTools.ts'
import type { TeardownItem, WorktreeOp } from './teardown.ts'
import type {
  ComposeAction,
  ContainerAction,
  ContainerInfo,
  DockerLogEvent,
  EnvironmentSettings,
  SkillInfo,
  StackLogChunk,
  StackStatus,
  ChangesSource,
  CommitInfo,
  WorktreeChanges
} from './types.ts'

export const PROTOCOL_VERSION_V2 = 2

/** Versions the server accepts in `hello`: v2 only since phase 4e. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [2]

/** Close reason sent with code 4002 when the client is older than the server allows. */
export const CLOSE_REASON_UPGRADE_CLIENT = 'UPGRADE_CLIENT'

/** Default server port (loopback; TLS is terminated by a reverse proxy). */
export const DEFAULT_DAEMON_PORT = 7345
/** The Local server's port for phones (`phoneAccess`), unless its config names another */
export const DEFAULT_PHONE_PORT = 7346

// WebSocket close codes (4000-range = application-defined)
export const CLOSE_HELLO_TIMEOUT = 4001
export const CLOSE_UNSUPPORTED_VERSION = 4002
export const CLOSE_UNAUTHORIZED = 4003

export type WireErrorCode =
  | 'UNAUTHORIZED'
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'PATH_DENIED'
  | 'GIT_ERROR'
  | 'PTY_NOT_FOUND'
  | 'INTERNAL'
  | 'UNSUPPORTED_VERSION'
  /** An `expected` guard failed because the field changed since the client read it. */
  | 'CONFLICT'
  /** `server.addRepo` was given a path that is not inside a git repository. */
  | 'NOT_A_REPO'
  /** The server is at a session limit (`maxSessions` or the per-project session-record cap). */
  | 'CAPACITY'
  /** `server.removeRepo` on a repo that projects still use. */
  | 'IN_USE'
  /**
   * `pty.attach` from a connection that already has a large backlog unsent
   * (over 4 MiB). Nothing was replayed or attached; retry once the backlog drains.
   */
  | 'CONGESTED'
  /**
   * A docker, colima or stack.sh command on the server's machine failed. `details.reason`
   * `missing`: the tool is not on the server's PATH (not installed there); `registry`: the
   * server's environments registry cannot be read (env.list only: env.up and env.destroy resolve -1 instead; nothing written).
   * Also what the server answers when something else it reaches for the caller fails: a plugin's
   * service (Linear, ElevenLabs), a PR provider's command (GitHub: gh), and `update.check` when the release feed cannot be read or verified.
   */
  | 'TOOL_ERROR'
  /**
   * Worker servers: home could not reach the worker a call was for (offline, or not bound yet).
   * The same code the client SDK uses for its own lost connection.
   */
  | 'NOT_CONNECTED'
  /** Worker servers: home's call to the worker timed out (the SDK's own code, passed through) */
  | 'TIMEOUT'
  /** `worktree.create`'s `requires` (server labels L): no server that could take it has those labels; `details.missing` says what each lacks */
  | 'NO_MATCHING_SERVER'

export interface WireError {
  code: WireErrorCode
  message: string
  /** A machine-readable detail of the refusal; clients ignore keys they don't know */
  details?: WireErrorDetails
}

/** What `WireError.details` may say. */
export interface WireErrorDetails {
  /**
   * `dirty`: `worktree.remove` refused a worktree with modified or untracked files.
   * `missing`: a TOOL_ERROR's tool is not installed on the server.
   * `registry`: a TOOL_ERROR's environments registry cannot be read on the server.
   * `disabled`, `busy`, `stale`: why `update.apply` was refused (CONFLICT); `busy` also refuses an
   * `update.check` while an update is running.
   * `teardown`: a `TOOL_ERROR` from a worktree's teardown before its remove, promote or move (plugins E1);
   * the operation itself was not done. `tornDown` lists what was torn down before the failure.
   * The client SDK's own `TOPIC_ENDED` errors carry the `topic.ended` reason here.
   */
  reason?: string
  /**
   * With reason `teardown`: the labels of the items already torn down before the one that failed.
   * On any other failure of `worktree.remove`, `worktree.promote` or `move.finish` that comes after
   * its teardown ran (a git error, a CONFLICT, `dirty` from git itself): the labels of what was torn
   * down; those stay torn down though the operation was not done. Absent when nothing was (plugins E1).
   */
  tornDown?: string[]
  /** NO_MATCHING_SERVER (server labels L): per server id ('home' or a worker id), the requirements it doesn't meet, or [why] when it couldn't be checked ('offline') */
  missing?: Record<string, string[]>
}

/** One folder in a `server.listDirs` listing. */
export interface DirEntry {
  name: string
  /** Its absolute path on the server */
  path: string
  /** A repository's main checkout: its `.git` is a folder (a linked worktree's is a file, and is not marked) */
  repo: boolean
}

/** `server.listDirs`' answer. */
export interface DirListing {
  /** The folder listed, resolved (links followed) */
  path: string
  /** The folder above, while it is still under an allowed root; null at the top */
  parent: string | null
  /** Where browsing can start: the allowed roots, outermost only (the home folder on the local server) */
  roots: string[]
  /** Its folders, hidden ones left out, A to Z */
  entries: DirEntry[]
  /** It has more folders than one listing returns (1000) */
  truncated: boolean
}

/** A repository the server has registered (`trek-server add`, `server.addRepo`). */
export interface RemoteRepo {
  id: string
  name: string
  path: string
}

// ---------- client → server ----------

export interface HelloFrame {
  type: 'hello'
  protocolVersion: number
  /** Bearer token; may be omitted when sent via the Authorization header. */
  token?: string
  client: string
  clientVersion: string
  /**
   * A phone pairing (6a): a one-time code from `pairing.create`, redeemed in place of a token (with
   * no token). The server mints the phone's own named token and sends it once in the welcome.
   */
  pairingCode?: string
  /** With `pairingCode`: the device's name, for the token's name (`phone-<deviceName>`) */
  deviceName?: string
  /**
   * What this client can do that a server cannot otherwise tell (`CLIENT_CAPABILITY` values; at most 64,
   * each at most 64 characters). A server older than them ignores the field.
   */
  capabilities?: string[]
}

/** `hello.capabilities` values: what a client declares it can do (the reverse of `welcome.capabilities`). */
export const CLIENT_CAPABILITY = {
  /**
   * Worker servers, same path: the client keys worktree rows by id, not by path, so it can show a worker's row at one
   * of home's paths (a second Mac with the same folder layout). Without it, the server leaves out of its project topics
   * (and of its attention topic) every worker row at one of home's repository or worktree paths, or at a path a worker
   * row before it already has: such a client maps a path to one row and would send home's row's calls to the worker.
   */
  rowsById: 'rowsById'
} as const

/** The capabilities this repository's clients (the desktop, its main process, the phone, home's worker links) declare. */
export const CLIENT_CAPABILITIES: readonly string[] = [CLIENT_CAPABILITY.rowsById]

export interface ReqFrame {
  type: 'req'
  id: number
  method: string
  params?: unknown
}

export type ClientFrame = HelloFrame | ReqFrame

// ---------- server → client ----------

export interface EventFrame {
  type: 'event'
  event: string
  payload: unknown
}

/** A pty as `pty.attach` reports it. */
export interface PtyInfo {
  ptyId: string
  cwd: string
  cols: number
  rows: number
  /** Byte offset of the next output chunk (total bytes emitted so far). */
  seq: number
  /**
   * The pty runs on Windows (ConPTY): pass it to xterm.js's `windowsPty` option, which turns on
   * the reflow and wrapping behaviour ConPTY output needs. Absent on macOS and Linux.
   */
  windowsPty?: WindowsPtyInfo
}

export interface WindowsPtyInfo {
  backend: 'conpty'
  /** The Windows build (the third part of os.release(): 22631 for 10.0.22631) */
  buildNumber: number
}

export interface PtyDataEventWire {
  ptyId: string
  /** Byte offset of this chunk's start within the pty's lifetime output. */
  seq: number
  data: string
  /** Set on chunks re-sent from the ring buffer during attach. */
  replay?: true
}

export interface PtyExitEventWire {
  ptyId: string
  exitCode: number
}

/** The pty's new size, after a `pty.resize` that changed it (6a). */
export interface PtyResizedEventWire {
  ptyId: string
  cols: number
  rows: number
}

/**
 * `welcome.capabilities` values: the features a client cannot otherwise tell a
 * server has (a method or an event). Clients hide or work around what is missing.
 */
export const CAPABILITY = {
  /** The server's MCP listener is up, so sessions get the trek-dev tools (the Global panel needs them) */
  mcp: 'mcp',
  /** The server sends `topic.ended` before a topic stops (a deleted project) */
  topicEnd: 'topicEnd',
  /** Sessions carry `decision` (MCP request_decision), and `session.dismissDecision` clears it */
  decisions: 'decisions',
  /** `session.dequeue` removes one queued prompt, compare-and-set */
  dequeue: 'dequeue',
  /** `server.agents` lists the agents the server can launch */
  agents: 'agents',
  /**
   * `server.agents` also says each agent's glyph, plugin, capabilities, models, efforts, approval
   * modes and whether its models come from `agents.models`, and with a `projectId` whether it is on
   * there; `agents.models` lists an agent's models (plugins A1b)
   */
  agentInfo: 'agentInfo',
  /** `agents.usage`: each agent's plan limits and tokens by model on the server's machine (AI usage page) */
  agentUsage: 'agentUsage',
  /** Worker servers: `server.load`, `server.mintWorkerToken`, `worker.bind`, `project.attachWorker` / `detachWorker` / `reattachWorker` / `setWorker`, `worktree.create`'s `server`, `Worktree.server` rows */
  worker: 'worker',
  /** Worker servers 2a: agents on this worker reach home's MCP over home's link (`worker.toolCall` / `worker.toolResult`) */
  workerTools: 'workerTools',
  /** Server labels (L): `welcome.labels`, `server.labels` / `server.setTags` / `server.detectLabels`, the `server.labelsChanged` event, `worktree.create`'s `requires`, `project.setWorkerTags` / `project.detectWorkerLabels`, `WorkerStatus.labels`, `Project.homeLabels` */
  serverLabels: 'serverLabels',
  /** Worker servers 2c-1: `session.requestDecision` (a session's decision set by a client; home asks it of a worker for its MCP tool) */
  sessionRequestDecision: 'sessionRequestDecision',
  /** Worker servers 2c-1: workflows run on worker worktrees (Run workflow on worker rows, Create worktree's Server and Needs labels) */
  workerWorkflows: 'workerWorkflows',
  /** Worker servers 2c-2a: `worktree.exec` / `worktree.execCancel`: home's Run command steps run in this worker's worktrees (home's link token only) */
  worktreeExec: 'worktreeExec',
  /** Worker servers 2c-2a: `worktree.create {fromPrRef}`: a pull request's worktree on this worker, from the ref home resolved */
  prRefCreate: 'prRefCreate',
  /**
   * Worker servers 2c-2b: this worker runs its worktrees' dev stacks for home (`stack.*` forwarded by worktree,
   * `stack.usageInternal` from home's link token only)
   */
  workerStacks: 'workerStacks',
  /**
   * Worker servers 2c-2b: this worker promotes into, and returns from, its own main checkout for home (`worktree.promote`
   * forwarded, `worktree.demote {server}`, `worktree.primaryFree` from home's link token only)
   */
  workerPromote: 'workerPromote',
  /** This is the machine's own local server (`trek-server start --local`): it takes any path the user picks */
  local: 'local',
  /** `server.listDirs` lists the folders inside a path on the server's machine (Add repository's folder browser) */
  listDirs: 'listDirs',
  /** `docker.list`, `docker.container` and `docker.compose` run docker on the server's machine */
  docker: 'docker',
  /**
   * The Colima plugin's legacy capability (plugins E2; a core `env.*` before it): listed while the
   * plugin is registered and available, so never on a Windows server. `env.*` run the per-worktree
   * Colima environments on the server's machine, and `env.log` streams their output
   * (plugins/colima/shared).
   */
  env: 'env',
  /** `stack.*` run the worktrees' docker/stack/stack.sh dev stacks on the server's machine */
  stacks: 'stacks',
  /**
   * The Linear plugin's legacy capability (plugin system phase 2; a core `linear.*` in 5b): listed
   * while the plugin is registered, for clients older than plugins. Its methods are the plugin's
   * (plugins/linear/shared/types.ts).
   */
  linear: 'linear',
  /**
   * The voice plugin's legacy capability (plugin system phase 1; a core `voice.*` in 5b): listed
   * while the plugin is registered, for clients older than plugins. Its methods and events are the
   * plugin's (plugins/voice/shared/types.ts).
   */
  voice: 'voice',
  /** `skills.list` lists a worktree's Claude Code skills and commands on the server's disk */
  skills: 'skills',
  /**
   * A PR provider is signed in on the server's machine (GitHub: gh), so `branch.setPrWatch` can turn a branch's
   * pull request watch on (5c-1). Checked at start, every ~10 minutes after that (listed or not), and
   * after a poll fails like a sign-in error; a change is pushed to every authenticated connection as
   * `integrations.changed` `{prWatch}`, which the client SDK applies to `welcome.capabilities`.
   */
  prWatch: 'prWatch',
  /**
   * The Changes tab's review (5c-2): `worktree.changes` and `worktree.diff` take a `source`,
   * `worktree.commits` lists the newest commits, and `review.*` keep a worktree's draft line
   * comments and send them to one of its sessions as one queued prompt
   */
  review: 'review',
  /**
   * Moving a worktree between servers (5d): `move.prepare`, `move.export`, `move.history` and
   * `move.finish` on the source, `move.candidates`, `move.begin`, `move.upload`, `move.abort`,
   * `move.receive` and `move.unreceive` on the target; the app relays between them
   */
  move: 'move',
  /**
   * Promote to primary and its reverse (5e): `worktree.promote` and `worktree.demote` (each with
   * `dryRun`), and the trek-dev tool promote_to_primary's confirmation: `promote.request` to the
   * windows that listen (`promote.listen`), claimed by the first that confirms (`promote.claim`)
   * and settled by its `worktree.promote {requestId}`, or declined (`promote.answer`); then
   * `promote.settled`
   */
  promote: 'promote',
  /** Worktree history: `history.list`, and the `history.added` event on the project topic */
  history: 'history',
  /** Project history (All History): `history.list` without a branch (or with `scope: 'feed'`) is the project feed, and automation, task and session entries are recorded */
  projectHistory: 'projectHistory',
  /** Clients say what they show (`ui.report`) and can be asked to show a session (`ui.focus`): the MCP tools get_selected_worktree and focus_session */
  ui: 'ui',
  /** `mcpTools.list`: Trek's MCP tools and the other servers' configured for Claude Code on the server's machine */
  mcpTools: 'mcpTools',
  /**
   * Phone pairing (6a): `pairing.create` gives a signed-in client a one-time code (5 minutes) that
   * a phone redeems once at hello (`pairingCode`) for its own named token (`welcome.pairedToken`)
   */
  pairing: 'pairing',
  /**
   * The Local server only: `phoneAccess.get`, `phoneAccess.set` and `phoneAccess.revoke` (for its
   * own `local` token), and the `phoneAccess.changed` event: a second listener, for phones, on
   * this machine's Tailscale address.
   */
  phoneAccess: 'phoneAccess',
  /**
   * Background push (6b): a phone hands the server its relay grant (`push.setGrant`, write-only),
   * and the server posts the kinds it switched on to the relay while the phone isn't connected
   */
  push: 'push',
  /**
   * This server can update itself (a release tarball install on macOS or Linux): `update.status`,
   * `update.check` and `update.apply`, and the `update.changed` event to every signed-in
   * connection. Never listed by the local server (it is updated with the app) or by a server
   * that has nothing to replace.
   */
  update: 'update',
  /** Automations: `automation.save`, `automation.delete`, `automation.runNow`, `automation.resolveMissed`, and `Project.automations` */
  automations: 'automations',
  /** Workflows: `workflow.save`, `workflow.delete`, `workflow.run`, `workflowRun.list`, `workflowRun.get`, `workflowRun.cancel`, `Project.workflows` and `Project.workflowRuns` */
  workflows: 'workflows',
  /** Workflows' Decide steps (W2a): the `decide.ask` node kind, `settings.decideProvider`, `StepRecord.decision`, `workflow.decideStatus`, and `AgentInfo.decide` */
  workflowDecide: 'workflowDecide',
  /** Workflows' Request decision steps (W2b): the `decide.request` node kind, `workflowRun.answer`, `Project.pendingDecisions`, and `workflowDecision` attention entries */
  workflowRequest: 'workflowRequest',
  /**
   * Workflows' event triggers (W3a): the `trigger.schedule`, `trigger.pr` and `trigger.task` node kinds,
   * `workflow.run`'s `trigger` (a test event), `workflow.resolveMissed`, `task.start`'s `workflowId`, and
   * `Workflow.nextRunAt` / `lastTriggerProblem` / `missed`
   */
  workflowTriggers: 'workflowTriggers',
  /**
   * Workflows' writes (W3b): the `action.setTicketStatus` and `action.commentOnPr` node kinds,
   * `workflow.ticketStatuses`, the PR trigger's `approved` and `changesRequested` events, and the
   * `ticket.status` and `pr.comment` history kinds
   */
  workflowWrites: 'workflowWrites',
  /**
   * Workflows' ticket trigger (W3c): the `trigger.ticket` node kind (a linked ticket's status change, read
   * by the server every minute), `by: 'ticket'` runs with `trigger.from` / `to` / `byWorkflow`, and
   * `workflow.run`'s ticket test event
   */
  workflowTicketTrigger: 'workflowTicketTrigger',
  /**
   * Workflows' ticket and PR data (W5): `ticket.*` / `pr.*` beyond their ids (read by the server just before a step
   * that uses them), `StepRecord.reads`, and the PR trigger's `opened` event
   */
  workflowData: 'workflowData',
  /**
   * Workflows' Trek steps (W6a): the `action.quickButton`, `action.customTags` and `action.speak` node kinds, and
   * Start agent's `sessionTypeId` / `where`
   */
  workflowTrekSteps: 'workflowTrekSteps',
  /**
   * Workflows' Promote and Return from primary (W6b): the `action.promote` and `action.returnFromPrimary` node kinds, the
   * `primary` wait, `WorkflowRun.primary` and `WorkflowRun.notes`
   */
  workflowPrimary: 'workflowPrimary',
  /**
   * Workflows' Start agents (W7a): the `action.startAgents` node kind, the `sessions` wait, and `agent` on Send prompt and
   * Run quick button
   */
  workflowAgents: 'workflowAgents',
  /**
   * Workflows' findings (W7b): the MCP tool report_finding, `WorkflowRun.findings`, Start agent's and Start agents' `findings`
   * output, the `action.workFindings` node kind and `StepRecord.progress`
   */
  workflowFindings: 'workflowFindings',
  /**
   * Workflows' extras (W7c): Run quick button into an open Global tab (`where: 'globalTab'`), the ticket trigger for any
   * ticket (`scope: 'any'`, the server's search watch, `trigger.event` / `trigger.ticket` on its runs and its test event),
   * and `workflow.ticketSearchProviders`
   */
  workflowExtras: 'workflowExtras',
  /**
   * Workflows' review loops (W8): Create worktree's `source` (`'branch'`: an existing branch is used, never a failure;
   * `'pr'` with `pr`) and its `created` / `pr` outputs, `steps.<id>.passes`, agent waits that hold while the session has
   * an open decision, and the findings note on Start agent / Start agents' first messages
   */
  workflowReviewLoops: 'workflowReviewLoops',
  /**
   * Workflows' Read ticket: the `action.readTicket` node kind, and `ticket.*`'s url, branchName, pullRequests, prCount and
   * pr (also the plugin contract's optional TicketDetails url / branchName / pullRequests)
   */
  workflowReadTicket: 'workflowReadTicket',
  /** Workflows' Set ticket assignee: the `action.setTicketAssignee` node kind and the `ticket.assignee` history kind */
  workflowTicketAssignee: 'workflowTicketAssignee',
  /** Approve each step: `settings.stepApproval`, `workflow.run`'s `stepApproval`, `WorkflowRun.stepApproval`, the decision wait's `gate` and `StepRecord.approval` */
  workflowStepApproval: 'workflowStepApproval',
  /**
   * Run handling: `workflowRun.pause` / `resume` / `completeStep` / `failStep` / `retryStep` / `runFrom`, `WorkflowRun.paused`
   * and `startAt`, `WorkflowRunSummary.paused`, `StepRecord.manual` and `setAside`, and the `paused` wait
   */
  workflowRunHandling: 'workflowRunHandling',
  /**
   * Workflows' session reuse: Start agent's and Start agents' `reuse` and `reusePrompt` (a later pass prompts the sessions
   * the step started before) and the `action.closeSessions` node kind
   */
  workflowSessionReuse: 'workflowSessionReuse',
  /** Automations that run a workflow: `Automation.workflow`, `AutomationRun.workflowRunId`, `automation.runNow`'s `workflowRunId`, runs' `by: 'automation'` */
  automationWorkflows: 'automationWorkflows',
  /** The edit canvas's board: `Workflow.notes` and `Workflow.frames`, kept by `workflow.save` (left out: the stored ones) */
  workflowBoard: 'workflowBoard',
  /** Run workflow steps (`action.runWorkflow`, the `run` wait, `WorkflowRun.startedByRun`, `trigger.by` `workflow`) */
  workflowSubruns: 'workflowSubruns',
  /**
   * Stack slots: `stack.usage`, the `maxRunningStacks` setting, the `action.startStack` / `action.stopStack` node kinds,
   * the `stackSlot` wait and `WorkflowRun.stacks`; MCP start_stack refuses at the limit
   */
  stackLimit: 'stackLimit',
  /** Remote stack port forwarding: `tunnel.ports` and the `/_tunnel` socket route */
  portForward: 'portForward',
  /** Tasks: `task.save`, `task.setCompleted`, `task.setArchived`, `task.delete`, `task.reorder`, `task.start`, `Project.tasks` and the `tasksEnabled` setting */
  tasks: 'tasks',
  /** `plugins.install` and `plugins.remove`: a client may install a plugin on the server, or remove one (theme plugins) */
  pluginInstall: 'pluginInstall',
  /** `pr.resolve` reads a pull request link or number through the project's PR providers, with its head branch; `worktree.create` takes `prUrl` (plugins P3) */
  prResolve: 'prResolve',
  /**
   * Worktree teardown on the server (plugins E1): `worktree.teardownPlan`, and `teardown` on
   * `worktree.remove`, `worktree.promote` and `move.finish`; `repo.remove` asks the participants first
   */
  worktreeTeardown: 'worktreeTeardown'
} as const

/**
 * Worker servers: the project settings home sends with each `worker.bind`, the ones a session start
 * reads (the server's WORKER_SETTINGS: session types, the default agent, the shared session prompt and
 * which agents' plugins are on). The worker keeps them in its hidden project, replaced on every bind.
 */
export type WorkerSettings = Partial<ProjectSettings>

/** A tool home's agents see, as `tools/list` gives it (worker servers 2a) */
export interface BridgedToolWire {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** worker → home event: an agent in the hidden project `projectId` called `tool` */
export interface WorkerToolCallEventWire {
  projectId: string
  callId: string
  tool: string
  args: Record<string, unknown>
}

/** Close reasons for a refused pairing hello (sent with CLOSE_UNAUTHORIZED, 4003). */
export const PAIRING_CLOSE_REASON = {
  expired: 'pairing code expired',
  used: 'pairing code already used',
  unknown: 'pairing code not recognised',
  limited: 'too many pairing attempts',
  /** The desktop withdrew the code (New code) before it was used */
  withdrawn: 'pairing code was withdrawn on the desktop',
  /** The code was good, and is spent, but the server could not write the new token to its config */
  unsaved: 'the server could not save the new token'
} as const

/** Why a topic ended (`topic.ended`). */
export type TopicEndReason = 'deleted'

export interface TopicEndedPayload {
  topic: Topic
  reason: TopicEndReason
}

export interface WelcomeFrameV2 {
  type: 'welcome'
  protocolVersion: 2
  daemonVersion: string
  /** Stable UUID of this server */
  serverId: string
  serverName: string
  /** Optional features, e.g. "mcp", "bot", "docker"; clients hide what is missing */
  capabilities: string[]
  /** The server's OS (process.platform: win32, darwin, linux); absent from older servers */
  platform?: string
  /** On Windows: its build number (see WindowsPtyInfo) */
  windowsBuild?: number
  /** Server labels (L): this server's detected labels and custom tags; absent from older servers */
  labels?: ServerLabels
  /**
   * The server's plugins (plugin system phase 1), on or off per project in its `plugins` setting;
   * absent from a server older than plugins. A plugin's methods and events are `<id>.*`.
   */
  plugins?: PluginPresence[]
  /** Only to a hello that redeemed a `pairingCode` (6a): the phone's new token, sent this once */
  pairedToken?: string
  /** With `pairedToken`: the name the server gave it (`phone-<device>`) */
  pairedTokenName?: string
}

interface ProjectRef {
  projectId: string
}
/** `workflow.ticketSearchProviders` (W7c) */
export interface WorkflowTicketSearchProvidersParams { projectId: string }
/** The ticket providers on in the project, and whether each can search (a ticket trigger for any ticket can use it) */
export interface WorkflowTicketSearchProvidersResult { providers: TicketSearchProvider[] }
interface RepoRef extends ProjectRef {
  repoId: string
}
interface WorktreeRef extends ProjectRef {
  worktreeId: string
}
interface SessionRef extends ProjectRef {
  sessionId: string
}
interface BranchRef extends RepoRef {
  branch: string
}

/** A shallow settings patch: a key set to null is removed. */
type SettingsPatch = { [K in keyof ProjectSettings]?: ProjectSettings[K] | null }

/**
 * Edit commands that take `expected` are compare-and-set: the server fails with
 * CONFLICT only if the field's current value differs (deep equality, null = absent).
 */
export interface MethodParamsV2 {
  // Projects
  'project.list': Record<string, never>
  'project.create': { name: string; repositories: { path: string; name?: string }[] }
  /** A project from importProjectFile(). The server assigns the project's id; nested ids are kept. */
  'project.import': { project: Project }
  'project.rename': ProjectRef & { name: string; expected?: string }
  'project.delete': ProjectRef
  /** Shallow merge into the project's settings; a key set to null is removed */
  'project.updateSettings': ProjectRef & {
    settings: SettingsPatch
    /** Only the keys listed here are compared */
    expected?: SettingsPatch
  }
  // Repositories
  'repo.add': ProjectRef & { path: string; name?: string }
  'repo.remove': RepoRef
  'repo.update': RepoRef & {
    name?: string
    linkedDirs?: string[] | null
    environments?: EnvironmentSettings | null
    expected?: {
      name?: string
      linkedDirs?: string[] | null
      environments?: EnvironmentSettings | null
    }
  }
  /**
   * A plugin's per-repository settings (plugins E1): `values` (its manifest's `repoSettings`) replaces the plugin's; `{}` clears them.
   * `expected` (plugins E3): the plugin's values as read (null: none); CONFLICT when they changed
   */
  'repo.setPluginSettings': RepoRef & { pluginId: string; values: PluginSettingValues; expected?: PluginSettingValues | null }
  'repo.listBranches': RepoRef
  // Worktrees
  /**
   * `path` defaults to `<repo>-<branch>` next to the repository, each `/` in the
   * branch replaced by `-`. `fromPr`: fetch pull request #n's head (the ref its provider names:
   * `prUrl`'s owner, else the project's only PR provider) into `branch` and check it out; needs
   * `createBranch: false`. A local `branch` that is not the PR's (neither at its head nor at
   * origin's same-named branch, when that is the head) is refused, never moved; `pr/<n>` is the PR's own.
   * Not atomic: if git creates the worktree but the list cannot be re-read, the
   * call fails with GIT_ERROR and the worktree stays on disk.
   */
  'worktree.create': RepoRef & {
    branch: string
    createBranch: boolean
    path?: string
    /** Not with `path`: the new folder's name, next to the repo; one already there falls back to <repo>-<branch> */
    name?: string
    fromPr?: number
    /** The PR's link: its provider names the ref `fromPr` fetches (`prResolve`) */
    prUrl?: string
    /**
     * Worker servers 2c-2a (`prRefCreate`): on a worker, the pull request home resolved: its number and the ref to fetch
     * from origin (home's provider's `fetchRef`). Only the home server's link token (UNAUTHORIZED otherwise); not with `fromPr`.
     * A client never sends it: home's hub turns `fromPr` into it for a worker target
     */
    fromPrRef?: { number: number; ref: string }
    /** Worker servers (`worker`): where to create it; absent is 'home' */
    server?: 'auto' | 'home' | string
    /** Server labels (L): labels the server must have (`name`, `name:ver`, `name>=ver`, up to 16); with no `server` this is Auto */
    requires?: string[]
  }
  /** What would be torn down first (plugins E1, `worktreeTeardown`): every participant's items, ids `<participant>:<item>` */
  'worktree.teardownPlan': WorktreeRef & { op: WorktreeOp }
  /**
   * Without `force`, a dirty worktree fails with GIT_ERROR; a loaded one is IN_USE. `teardown`
   * (`worktreeTeardown`): ids from the plan, run before the removal; absent: nothing is torn down
   */
  'worktree.remove': WorktreeRef & { force?: boolean; teardown?: string[] }
  /** Marks the worktree loaded and resumes its sessions that are not running */
  'worktree.load': WorktreeRef
  /** Ends the worktree's ptys and marks it unloaded; its sessions stay, idle */
  'worktree.unload': WorktreeRef
  'worktree.pull': WorktreeRef
  'worktree.push': WorktreeRef & { setUpstream: boolean }
  /** `source` (5c-2, capability `review`) defaults to the branch against its base */
  'worktree.changes': WorktreeRef & { source?: ChangesSource }
  'worktree.diff': WorktreeRef & {
    source?: ChangesSource
    /** Only these files' patches (5c-2, at most MAX_REVIEW_COMMENTS = 100, as a review comment names them); without it, every changed file */
    paths?: string[]
  }
  /** The newest 100 commits on the worktree's HEAD, newest first (5c-2) */
  'worktree.commits': WorktreeRef
  /** A fresh `git status --porcelain` of the worktree (the status poll's `dirty` may be up to 30 s old) */
  'worktree.dirty': WorktreeRef
  /**
   * Worker servers 2c-2a (`worktreeExec`): runs `sh -c command` in a worker project's worktree with `env` (TREK_WF_<n> only)
   * added to the server's environment, `stdin` written then closed, for at most `timeoutMs` (1 to 120 minutes). Only the
   * home server's link token (UNAUTHORIZED otherwise). `callId` names the call for `worktree.execCancel`
   */
  'worktree.exec': WorktreeRef & { command: string; env: Record<string, string>; timeoutMs: number; stdin?: string; callId: string }
  /** 2c-2a: stops a running `worktree.exec` of the same connection (an unknown or finished call is ignored) */
  'worktree.execCancel': WorktreeRef & { callId: string }
  /**
   * Throws away uncommitted work (ignored files stay). `paths` (at most 100, relative, literal;
   * a rename's old name too): those files go back to HEAD, staged and unstaged, and untracked ones
   * are deleted with the folders they leave empty. Without: every change against HEAD and every
   * untracked file and folder (`git clean -fd`). Refused while the repository is being promoted.
   * Files the Changes tab can offer it for carry `uncommitted`.
   */
  'worktree.discard': WorktreeRef & { paths?: string[] }
  /**
   * 5e: a worktree's branch into the main checkout (which must be clean), its uncommitted work
   * carried, the worktree removed last; its Claude and Local sessions move and resume there.
   * `dryRun` answers the plan. One request: any failure before the commitment puts everything back.
   * `requestId`: the promote_to_primary request this answers (claimed by this connection, or
   * claimed now, or by an earlier connection of the claimant: `claimToken`); the server settles it
   * with this promote's result.
   */
  'worktree.promote': WorktreeRef & {
    dryRun?: boolean
    requestId?: string
    claimToken?: string
    /**
     * Ids from `worktree.teardownPlan {op: 'promote'}`, run before the promote (`worktreeTeardown`); BAD_REQUEST with
     * `dryRun`. 2c-2b: `'default'`, the items the plan ticks by default (a workflow's unattended promote)
     */
    teardown?: string[] | 'default'
    /** 2c-2b: also refuse a main checkout off its default branch, and hidden changes in the worktree (a workflow's promote) */
    strict?: boolean
  }
  /**
   * 5e ("Promote branch to worktree"): the main checkout's branch, and its uncommitted work, into a
   * new worktree at the default path; the main checkout goes back to the default branch.
   * 2c-2b: `server` (absent: home) names whose main checkout; `expectBranch` refuses (CONFLICT, details.reason
   * `primaryMoved`) a main checkout not on it; `carry` (session ids, at most 1000): only those sessions follow the branch
   */
  'worktree.demote': RepoRef & { dryRun?: boolean; server?: string; expectBranch?: string; carry?: string[] }
  /**
   * Worker servers 2c-2b (`workerPromote`): whether the repository's main checkout is free for a workflow's Promote (on
   * its default branch, clean, nothing changing or blocking it). Home's link token only on a worker; INTERNAL_ONLY at
   * home's hub (`server` names the worker)
   */
  'worktree.primaryFree': RepoRef & { server?: string }
  /**
   * 5e: a window declines a `promote.request` (while nobody claimed it), or its claimant says it
   * failed before its promote could start (a teardown). `promoted` is refused (BAD_REQUEST): the
   * claimant's `worktree.promote {requestId}` settles it. `unknown-worktree`: this window doesn't
   * list the worktree (once every listener says so, the request fails). `accepted` false if late
   * or not the claimant's.
   */
  'promote.answer': { projectId: string; requestId: string; outcome: 'declined' | 'failed' | 'unknown-worktree'; error?: string; claimToken?: string }
  /** 5e: this connection can confirm promote_to_primary's requests for the project (`listen: false`: no longer) */
  'promote.listen': { projectId: string; listen?: boolean }
  /** This client's selection in the project, for get_selected_worktree and focus_session */
  'ui.report': UiReportParams
  'pairing.create': { name?: string }
  /** 6a: drops a waiting code (the desktop's New code, or its panel closing); it is then refused as expired */
  'pairing.cancel': { code: string }
  'phoneAccess.get': Record<string, never>
  /** `url`: the address a pairing QR carries, in place of ws://<Tailscale address>:<port>; null or '' goes back to that */
  'phoneAccess.set': { enabled?: boolean; port?: number; url?: string | null }
  'phoneAccess.revoke': { name: string }
  /** 6b: this token's relay grant (replaces the one before); `kinds` defaults to all on, `paused` to false */
  'push.setGrant': { relayUrl: string; grantSecret: string; kinds?: Partial<PushKinds>; paused?: boolean }
  /** 6b: forget this token's relay grant */
  'push.clearGrant': Record<string, never>
  /** 6b: this token's grant, without its secret */
  'push.status': Record<string, never>
  'update.status': Record<string, never>
  'update.check': Record<string, never>
  /** `version`: the release the user was shown; refused (CONFLICT, reason `stale`) if the latest is another */
  'update.apply': { version: string }

  // Automations
  'automation.save': ProjectRef & { automation: AutomationInput }
  'automation.delete': ProjectRef & { automationId: string }
  'automation.runNow': ProjectRef & { automationId: string }
  'automation.resolveMissed': ProjectRef & { run: string[]; dismiss: string[] }
  'workflow.save': ProjectRef & { workflow: WorkflowInputDraft; expectedVersion?: number }
  'workflow.delete': ProjectRef & { workflowId: string }
  'workflow.run': ProjectRef & { workflowId: string; worktreeId?: string | null; inputs?: Record<string, unknown>; trigger?: Record<string, unknown>; stepApproval?: boolean }
  'workflow.resolveMissed': ProjectRef & { workflowId: string; action: 'runOnce' | 'skip' }
  'workflowRun.list': ProjectRef & { workflowId?: string; limit?: number }
  'workflowRun.get': ProjectRef & { runId: string }
  'workflowRun.cancel': ProjectRef & { runId: string }
  /** With `workflowRequest`: `step` is the waiting step's index in `run.steps` (`PendingWorkflowDecision.step`) */
  'workflowRun.answer': ProjectRef & { runId: string; nodeId: string; step: number; key: string }
  /** With `workflowRunHandling`: `step` is a record's index in `run.steps` (the current one, or for runFrom one the run reached) */
  'workflowRun.pause': ProjectRef & { runId: string }
  'workflowRun.resume': ProjectRef & { runId: string }
  'workflowRun.completeStep': ProjectRef & { runId: string; step: number; port?: string }
  'workflowRun.failStep': ProjectRef & { runId: string; step: number }
  'workflowRun.retryStep': ProjectRef & { runId: string; step: number }
  'workflowRun.runFrom': ProjectRef & { runId: string; step: number }
  'workflow.decideStatus': ProjectRef
  /** With `workflowWrites` (W3b) */
  'workflow.ticketStatuses': ProjectRef
  /** With `workflowExtras` (W7c) */
  'workflow.ticketSearchProviders': WorkflowTicketSearchProvidersParams
  // Tasks
  'task.save': ProjectRef & { task: TaskInput; expectedUpdatedAt?: number }
  'task.setCompleted': ProjectRef & { taskId: string; completed: boolean }
  'task.setArchived': ProjectRef & { taskId: string; archived: boolean }
  'task.delete': ProjectRef & { taskId: string }
  'task.reorder': ProjectRef & { taskIds: string[] }
  'task.start': ProjectRef & { taskId: string; repositoryId: string; llm?: LlmSelection; workflowId?: string }
  /**
   * 5e: the user confirmed a `promote.request`: the first claim wins; send it before any teardown.
   * Repeated by the claimant (or with its `claimToken` from a new connection) it refreshes the claim.
   */
  'promote.claim': { projectId: string; requestId: string; claimToken?: string }
  // Branch data (null clears)
  'branch.setTag': BranchRef & { tag: string | null }
  'branch.setCustomTags': BranchRef & { customTags: string[] | null }
  'branch.setNote': BranchRef & { note: string | null; expected?: string | null }
  'branch.setTicket': BranchRef & { ticket: string | null }
  'branch.setPr': BranchRef & { pr: string | null }
  /** Turns the branch's pull request watch on or off (5c-1); on needs `prWatch` and a linked pull request link owned by a PR provider on for the project */
  'branch.setPrWatch': BranchRef & { watch: boolean }
  /**
   * A pull request link or number (`12`, `#12`, from a link already stored in the repository)
   * through the project's PR providers, with its head branch (plugins P3, `prResolve`).
   */
  'pr.resolve': RepoRef & { input: string }
  /**
   * A branch's history (`repoId` + `branch`), or the project feed (`projectHistory`): no branch, or
   * `scope: 'feed'` with `repoId` + `branch` as a filter; `level`, `types`, `actor` narrow the feed.
   */
  'history.list':
    | (BranchRef & { before?: string; limit?: number })
    | (ProjectRef & {
        scope?: 'feed'
        repoId?: string
        branch?: string
        level?: 1 | 2 | 3
        types?: readonly ('worktree' | 'automation' | 'workflow' | 'task' | 'session')[]
        actor?: 'user' | 'mcp' | 'trek'
        before?: string
        limit?: number
      })
  'mcpTools.list': { projectId: string; refresh?: boolean; servers?: boolean }
  /** Clears the worktree's pull request notice */
  'prWatch.dismiss': WorktreeRef
  'branch.setEnv': BranchRef & { env: string | null; expected?: string | null }
  /**
   * A plugin's per-branch settings (plugins E1): `values` (its manifest's `branchSettings`) replaces the plugin's; `{}` clears them.
   * `expected` (plugins E3): the plugin's values for the branch as read (null: none); CONFLICT when they changed
   */
  'branch.setPluginSettings': BranchRef & { pluginId: string; values: PluginSettingValues; expected?: PluginSettingValues | null }
  // The Changes tab's review (5c-2): the draft is the worktree's `review` in the project topic
  /** A new line comment; `lineText` is the line as shown, without the diff's +, - or space */
  'review.add': WorktreeRef & {
    source: ChangesSource
    path: string
    side: 'old' | 'new'
    line: number
    lineText: string
    body: string
  }
  /** `expected`: the body the edit started from (compare-and-set) */
  'review.edit': WorktreeRef & { commentId: string; body: string; expected?: string }
  'review.remove': WorktreeRef & { commentId: string }
  /** Discards the draft; `revision`: the draft the client showed (compare-and-set) */
  'review.clear': WorktreeRef & { revision: number }
  /**
   * Queues the draft on `sessionId` (one of the worktree's sessions) as one prompt and clears it, in
   * one change; `revision`: the draft the client showed, so nothing unseen is sent (CONFLICT)
   */
  'review.send': WorktreeRef & { sessionId: string; revision: number }
  // Sessions
  /** `worktreeId: null` starts a Global panel session */
  'session.start': ProjectRef & {
    worktreeId: string | null
    title?: string
    llm?: LlmSelection
    sessionTypeId?: string
    initialMessage?: string
    cols: number
    rows: number
  }
  'session.restart': SessionRef & { cols: number; rows: number }
  'session.close': SessionRef
  'session.rename': SessionRef & { title: string; expected?: string }
  /** Types the text into the session now */
  'session.sendPrompt': SessionRef & { text: string }
  /** Appends to the session's queue. Stored for a client to send; the server never sends it on its own */
  'session.enqueue': SessionRef & { text: string }
  'session.setQueue': SessionRef & { queue: string[] }
  /** Removes one queued prompt; `expected` is the prompt the client saw at `index` */
  'session.dequeue': SessionRef & { index: number; expected?: string }
  /** true = fully complete (tracking paused); false = resume tracking */
  'session.markComplete': SessionRef & { complete: boolean }
  /** A client showed the session to the user; clears attention/done for everyone */
  'session.seen': SessionRef
  /** Clears the session's open decision (the user dismissed it) for everyone */
  'session.dismissDecision': SessionRef
  /** 2c-1: flags the session as waiting on a decision (as the request_decision MCP tool does); home sends it to a worker */
  'session.requestDecision': SessionRef & { question: string }
  // Terminal stream
  'pty.attach': { ptyId: string }
  'pty.detach': { ptyId: string }
  'pty.write': { ptyId: string; data: string }
  'pty.resize': { ptyId: string; cols: number; rows: number }
  // Server repo registry
  /** Registers the git repo containing `path`; it must be under an allowed root */
  'server.addRepo': { path: string; name?: string }
  /** Fails with IN_USE while a project uses the repo */
  'server.removeRepo': { repoId: string }
  /** The folders inside `path` (capability `listDirs`); no path opens the first root. PATH_DENIED outside the allowed roots */
  'server.listDirs': { path?: string }
  'project.attachWorker': ProjectRef & { url: string; token: string }
  'project.detachWorker': ProjectRef & { workerId: string }
  'project.setWorker': ProjectRef & { workerId: string; accepting: boolean }
  'project.reattachWorker': ProjectRef & { workerId: string; token: string }
  'server.load': Record<string, never>
  'server.labels': Record<string, never>
  'server.setTags': { tags: string[] }
  'server.detectLabels': Record<string, never>
  'project.setWorkerTags': ProjectRef & { workerId: string; tags: string[] }
  'project.detectWorkerLabels': ProjectRef & { workerId: string }
  'server.mintWorkerToken': { homeServerId: string; homeName: string }
  /** `settings`: home's project settings a worker's sessions start with (WorkerSettings); absent from an older home: none change */
  'worker.bind': { homeServerId: string; homeProjectId: string; homeProjectName: string; repos: { repoId: string; origin: string | null }[]; settings?: WorkerSettings; homeTools?: BridgedToolWire[]; homeInstructions?: string }
  /** Worker servers 2a: home's answer to a `worker.toolCall` (capability `workerTools`) */
  'worker.toolResult': { projectId: string; callId: string } & ({ result: unknown } | { error: { code: string; message: string } })
  /** The agents the server can launch; with `projectId`, Claude's command is that project's `claudeCommand` when it has one */
  'server.agents': { projectId?: string }
  /** An agent's models (capability `agentInfo`): its endpoint's (Local) or its static list; `projectId` reads that project's settings */
  'agents.models': { provider: string; projectId?: string }
  /** Each agent on in the project: its plan limits and tokens by model on the server's machine (capability `agentUsage`) */
  'agents.usage': { projectId: string }
  /** The local server only, from its own `local` token: answers, then shuts down as SIGTERM would (`trek-server stop --local`) */
  'server.stop': Record<string, never>
  // Docker on the server's machine (capability `docker`)
  /** `docker ps -a` */
  'docker.list': Record<string, never>
  /** `id`: a container id or name, as `docker.list` gave it */
  'docker.container': { action: ContainerAction; id: string }
  /** `docker compose <action's args>` in the repository's main checkout; its output streams to this connection as `docker.log` */
  'docker.compose': RepoRef & { action: ComposeAction }
  // The worktrees' Colima environments (`env.*`, capability `env`) are the env plugin's since plugins
  // E2, reached untyped through a plugin host since E3 (plugins/colima/shared/types.ts has their types).
  // The worktrees' dev stacks on the server's machine (capability `stacks`)
  'stack.status': WorktreeRef
  /** Remote stack port forwarding: the ports this worktree may tunnel to now (capability `portForward`) */
  'tunnel.ports': WorktreeRef
  /** Starts `stack.sh up` (detached; it outlives the request and the server) */
  'stack.up': WorktreeRef & { starter: boolean }
  /** `stack.sh down`, after Ctrl-C'ing a running `up`; resolves its exit code */
  'stack.down': WorktreeRef
  /** `stack.sh destroy`, after Ctrl-C'ing a running `up`; resolves its exit code */
  'stack.destroy': WorktreeRef
  /** The stack's log from `offset` of the file `fileId` names, or its last 64 KiB when that file is gone */
  'stack.log': WorktreeRef & { fileId: number; offset: number }
  /** The project's starting and running dev stacks and its limit. 2c-2b: `server` (absent: home), whose stacks are counted */
  'stack.usage': ProjectRef & { server?: string }
  /**
   * Worker servers 2c-2b (`workerStacks`): this server's starting and running stacks in the project (a worker's hidden
   * project). Home's link token only; INTERNAL_ONLY at home's hub
   */
  'stack.usageInternal': ProjectRef


  // Skills (capability `skills`)
  /** The worktree's `.claude/skills` and `.claude/commands`, then the server user's `~/.claude` ones */
  'skills.list': WorktreeRef

  // Moving a worktree between servers (capability `move`, 5d)
  /** Source, read only: what would move */
  'move.prepare': WorktreeRef
  /** Source: HEAD, the uncommitted work, the Claude histories and the branch data of an unloaded worktree */
  'move.export': WorktreeRef
  /** Source: one chunk of a carried session's history, from `offset` */
  'move.history': WorktreeRef & { agentSessionId: string; offset: number }
  /** Target: opens a transfer for one move's histories */
  'move.begin': RepoRef
  /** Target: appends a chunk (base64) to one history in the transfer, at `offset` (what is staged so far) */
  'move.upload': { transferId: string; agentSessionId: string; offset: number; data: string }
  /** Target: drops a transfer; an unknown one is fine */
  'move.abort': { transferId: string }
  /** Source: removes the worktree if it is unchanged since `move.export` (its `fingerprint`); else CONFLICT */
  'move.finish': WorktreeRef & {
    fingerprint: string
    verifyOnly?: boolean
    toServer?: string
    /** Ids from `worktree.teardownPlan {op: 'move'}`, run before the removal (`worktreeTeardown`); not with `verifyOnly` */
    teardown?: string[]
  }
  /** Target: where a branch of a repository with this origin can go, in every project */
  'move.candidates': { origin: string; branch: string }
  /** Target: builds the worktree from origin and the export, or undoes all of it */
  'move.receive': RepoRef & { branch: string; head: string; patch: string; sessions: MoveSession[]; branchData: MoveBranchData; transferId?: string; history?: HistoryEvent[]; fromServer?: string }
  /** Target: undoes a `move.receive` whole (its `undoToken`): the worktree, the branch it made, the branch data, the PR watch, the histories */
  'move.unreceive': RepoRef & { undoToken: string }

  // Subscriptions
  'sub.subscribe': { topic: Topic }
  'sub.unsubscribe': { topic: Topic }
  // Misc
  'sys.ping': { t: number }
}

/** One agent CLI the server can run (`server.agents`). */
export interface AgentInfo {
  provider: LlmProviderId
  label: string
  /**
   * Whether the program of the command the server would run for it resolves in
   * the server user's login shell (checked at most once a minute per program)
   */
  installed: boolean
  /** With `agentInfo`: its two-letter tab glyph */
  glyph?: string
  /** With `agentInfo`: the plugin that offers it */
  plugin?: string
  /** With `agentInfo` */
  capabilities?: AgentCapabilities
  /** With `agentInfo`: its static models (Local's come from `agents.models`) */
  models?: AgentModel[]
  /** With `agentInfo`: effort levels for its default model and custom model ids */
  efforts?: string[]
  /** With `agentInfo` */
  approvalModes?: AgentApprovalMode[]
  /** With `agentInfo` */
  defaultApprovalMode?: string
  /** With `agentInfo`: its models come from `agents.models` (an endpoint's), not `models` */
  listsModels?: boolean
  /** With `agentInfo`: it answers workflows' Decide steps (`workflowDecide`) */
  decide?: boolean
  /** With `agentInfo` and a `projectId`: its plugin is on in that project (an off agent is hidden for new sessions) */
  on?: boolean
}

/** One agent's usage (`agents.usage`, capability `agentUsage`): `usage` from its hook, `error` when the hook failed, neither when it has none */
export interface AgentUsageEntry {
  provider: LlmProviderId
  label: string
  usage?: AgentUsage
  error?: string
  /** ISO time the server's hook run finished (with `usage` or `error`); a kept answer keeps its original time */
  checkedAt?: string
}

export interface ServerAgents {
  /** The server config's default agent, used when neither the session, its type nor the project picks one */
  llmDefault: LlmSelection
  /** Every provider the server knows, installed or not, in the server's order */
  agents: AgentInfo[]
}

export interface SubscribeResult<S> {
  snapshot: S
  rev: number
}

export interface MethodResultsV2 {
  'project.list': ProjectSummary[]
  'project.create': { projectId: string }
  'project.import': { projectId: string }
  'project.rename': null
  'project.delete': null
  'project.updateSettings': null
  'repo.add': { repoId: string }
  'repo.remove': null
  'repo.update': null
  'repo.setPluginSettings': null
  'repo.listBranches': string[]
  /** linkWarnings: linkedDirs entries that could not be linked (Windows: a file copied instead) */
  'worktree.create': { worktreeId: string; linkWarnings?: string[]; server?: string }
  /** `unplanned` (plugins E3): the participants whose plan failed or took over 10 s; absent when none did */
  'worktree.teardownPlan': { items: TeardownItem[]; unplanned?: string[] }
  /** `tornDown`: the labels of the teardown items that ran first, in order (`[]` with no `teardown`) */
  'worktree.remove': { tornDown: string[] }
  'worktree.load': null
  'worktree.unload': null
  'worktree.pull': null
  'worktree.push': null
  'worktree.changes': WorktreeChanges
  /** Patch text per changed file (gitService's limits: no entry for binary or too-large files, 8 MiB in all) */
  'worktree.diff': Record<string, string>
  /** null when git cannot read the worktree's status */
  'worktree.dirty': boolean | null
  'worktree.exec': { exitCode: number; stdout: string; stderr: string; timedOut: boolean; stopped: boolean }
  'worktree.execCancel': null
  'worktree.discard': null
  'worktree.promote': PromotePlan | PromoteResult
  'worktree.demote': PromotePlan | PromoteResult
  'worktree.primaryFree': { free: boolean; blocked?: PrimaryBlock }
  'promote.answer': { accepted: boolean }
  'promote.listen': null
  'ui.report': null
  /** `expiresAt` by the server's clock; `expiresInMs` the code's lifetime, to count down by the client's own clock */
  'pairing.create': { code: string; expiresAt: number; expiresInMs: number }
  /** Whether a waiting code was dropped (false: unknown, spent or expired already) */
  'pairing.cancel': { cancelled: boolean }
  'phoneAccess.get': PhoneAccess
  'phoneAccess.set': PhoneAccess
  'phoneAccess.revoke': { revoked: boolean }
  'push.setGrant': null
  'push.clearGrant': null
  /** null: no grant. `active` false: the relay refused it (`lastError` says why): grant again */
  'push.status': PushStatusResult | null
  'update.status': UpdateStatus
  /** The status after a fresh read of the release feed */
  'update.check': UpdateStatus
  /** The update has begun; its progress and outcome arrive as `update.changed` */
  'update.apply': { started: true }
  'automation.save': { id: string }
  'automation.delete': null
  /** automationWorkflows: `{workflowRunId}` for an automation that runs a workflow */
  'automation.runNow': { sessionId: string; workflowRunId?: undefined } | { workflowRunId: string; sessionId?: undefined }
  'automation.resolveMissed': { started: { automationId: string; sessionId?: string; workflowRunId?: string; error?: string }[] }
  'workflow.save': { id: string; version: number; problems: WorkflowProblem[] }
  'workflow.delete': null
  'workflow.run': { runId: string; status: RunStatus }
  'workflow.resolveMissed': null
  'workflowRun.list': { runs: WorkflowRunSummary[] }
  'workflowRun.get': { run: WorkflowRun }
  'workflowRun.cancel': null
  'workflowRun.answer': null
  'workflowRun.pause': { run: WorkflowRun }
  'workflowRun.resume': { run: WorkflowRun }
  'workflowRun.completeStep': { run: WorkflowRun }
  'workflowRun.failStep': { run: WorkflowRun }
  'workflowRun.retryStep': { run: WorkflowRun }
  'workflowRun.runFrom': { run: WorkflowRun }
  'workflow.decideStatus': DecideAvailability
  'workflow.ticketStatuses': TicketStatuses
  'workflow.ticketSearchProviders': WorkflowTicketSearchProvidersResult
  'task.save': { id: string; updatedAt: number }
  'task.setCompleted': null
  'task.setArchived': null
  'task.delete': null
  'task.reorder': null
  /** `sessionId` without `workflowId`; with it, `runId` or `runError` (W3a) */
  'task.start': { worktreeId: string; sessionId?: string; branch: string; runId?: string; runError?: string; linkWarnings?: string[] }
  'promote.claim': PromoteClaimResult
  'worktree.commits': CommitInfo[]
  'branch.setTag': null
  'branch.setCustomTags': null
  'branch.setNote': null
  'branch.setTicket': null
  'branch.setPr': null
  'branch.setPrWatch': null
  /** `headBranch`: null when the provider can't tell, git would refuse the name, or a local branch of that name is not the PR's */
  'pr.resolve': { url: string; number: number; label: string; providerId: string; headBranch: string | null }
  'history.list': HistoryPage
  'mcpTools.list': McpToolCatalog
  'prWatch.dismiss': null
  'branch.setEnv': null
  'branch.setPluginSettings': null
  'review.add': { commentId: string }
  'review.edit': null
  'review.remove': null
  'review.clear': null
  'review.send': null
  'session.start': { sessionId: string; ptyId: string }
  'session.restart': { ptyId: string }
  'session.close': null
  'session.rename': null
  'session.sendPrompt': null
  'session.enqueue': null
  'session.setQueue': null
  'session.dequeue': null
  'session.markComplete': null
  'session.seen': null
  'session.dismissDecision': null
  'session.requestDecision': null
  'pty.attach': PtyInfo
  'pty.detach': null
  'pty.write': null
  'pty.resize': null
  /** The id of the new repo, or of the existing one if the path was already registered */
  'server.addRepo': { repoId: string }
  'server.removeRepo': null
  'server.listDirs': DirListing
  'project.attachWorker': { workerId: string }
  'project.detachWorker': null
  'project.setWorker': null
  'project.reattachWorker': null
  'server.load': ServerLoad
  'server.labels': ServerLabels
  'server.setTags': ServerLabels
  'server.detectLabels': ServerLabels
  'project.setWorkerTags': ServerLabels
  'project.detectWorkerLabels': ServerLabels
  'server.mintWorkerToken': { token: string; name: string }
  'worker.bind': { projectId: string; repos: { homeRepoId: string; repoId: string | null }[] }
  'worker.toolResult': null
  'server.agents': ServerAgents
  'agents.models': { models: AgentModel[] }
  'agents.usage': { agents: AgentUsageEntry[] }
  'server.stop': null
  'docker.list': ContainerInfo[]
  'docker.container': null
  /** docker compose's exit code; -1 when docker could not run */
  'docker.compose': number
  'stack.status': StackStatus
  'tunnel.ports': { ports: TunnelPort[] }
  'stack.up': null
  'stack.down': number
  'stack.destroy': number
  'stack.log': StackLogChunk
  'stack.usage': StackUsage
  'stack.usageInternal': { running: number }
  'skills.list': SkillInfo[]
  'move.prepare': MovePlan
  'move.export': MoveExport & { fingerprint: string }
  'move.history': MoveHistoryChunk
  'move.begin': { transferId: string }
  'move.upload': { size: number }
  'move.abort': null
  'move.finish': null
  'move.candidates': MoveCandidate[]
  'move.receive': MoveReceived
  'move.unreceive': null
  'sub.subscribe': SubscribeResult<ServerTopic | AttentionTopic | ProjectTopic>
  'sub.unsubscribe': null
  'sys.ping': { t: number }
}

export type MethodNameV2 = keyof MethodParamsV2

export type SubscribeResultFor<T extends Topic> = SubscribeResult<TopicSnapshot<T>>

type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never]
  ? true
  : false
/** Compile-time check: every method has both params and a result type. */
export const _catalogComplete: SameKeys<MethodParamsV2, MethodResultsV2> = true

/** A topic's rev, as a successful response reports it (PROTOCOL.md, "Revs"). */
export interface TopicRev {
  topic: Topic
  rev: number
}

/** A v2 response. A success may carry the rev its command left a topic at. */
export type ResFrameV2 =
  | { type: 'res'; id: number; ok: true; result: unknown; rev?: TopicRev }
  | { type: 'res'; id: number; ok: false; error: WireError }

export type ServerFrameV2 = WelcomeFrameV2 | ResFrameV2 | EventFrame

export interface StatePatchPayload extends StatePatch {
  topic: Topic
}

export interface EventPayloadsV2 {
  /** Worker servers 2a: an agent on this worker called a home tool (capability `workerTools`) */
  'worker.toolCall': WorkerToolCallEventWire
  'pty.data': PtyDataEventWire
  'pty.exit': PtyExitEventWire
  /** 6a: an attached connection's `pty.resize` changed the pty's size; to every connection attached to it */
  'pty.resized': PtyResizedEventWire
  /** `reason` is `update` when the server is restarting into a new version, which `version` names */
  'daemon.shutdown': { reason: string; version?: string }
  /** To every signed-in connection, whatever it subscribes to: the server's update state changed */
  'update.changed': UpdateStatus
  /** The Local server, to connections signed in with its `local` token: phone access changed (its state, its address, or the paired phones) */
  'phoneAccess.changed': PhoneAccess
  'state.patch': StatePatchPayload
  /** Sent to a topic's subscribers just before it stops; nothing more comes for it */
  'topic.ended': TopicEndedPayload
  /** A `docker.compose` run's output, to the connection that asked for it only */
  'docker.log': DockerLogEvent
  /**
   * For clients older than plugins: a plugin with a legacy capability's server-wide change (the
   * Linear or voice key or settings), as `{ <capability>: true }`, beside its `plugins.changed`; and
   * a PR provider's sign-in (`prWatch`). To every authenticated connection.
   */
  'integrations.changed': IntegrationsChangedEvent
  /** A plugin's server-wide state changed (a key, its config), by any client: its windows re-read it */
  'plugins.changed': PluginsChangedEvent
  /** The welcome's `plugins` as it is now, before the `plugins.changed` of each installed plugin added, replaced or removed. To every authenticated connection. */
  'plugins.list': { plugins: PluginPresence[] }
  /** Server labels (L): this server's labels changed (a tag edit, the config file, a detection pass). To every authenticated connection. */
  'server.labelsChanged': { labels: ServerLabels }
  /** 5e: promote_to_primary asks the project's listening windows to confirm (`promote.claim` / `promote.answer`) */
  'promote.request': PromoteRequestEvent
  /** 5e: the request ended, or another window claimed it (`claimed`): close its dialog (the claimant carries on) */
  'promote.settled': PromoteSettledEvent
  /** focus_session asks this connection's client to show a session */
  'ui.focus': UiFocusEvent
  'history.added': HistoryAddedEvent
}

export interface PluginsChangedEvent {
  id: string
}

export interface IntegrationsChangedEvent {
  /** The Linear plugin's legacy capability: its key changed */
  linear?: true
  /** The voice plugin's legacy capability: its key or settings changed */
  voice?: true
  /**
   * A PR provider's sign-in on the server's machine changed (5c-1; GitHub: gh): the `prWatch` capability is now listed
   * (true) or not (false). The client SDK applies it to `welcome.capabilities`.
   */
  prWatch?: boolean
}


/** How a server's last update went (`update.status`). */
export interface UpdateResultWire {
  ok: boolean
  from: string
  to: string
  /** When it was settled (ISO) */
  at: string
  error?: string
}

/** A server's update state: `update.status`'s answer and `update.changed`'s payload. */
export interface UpdateStatus {
  /** The version this server is running */
  current: string
  /** A newer release the last check found */
  latest?: string
  state: 'idle' | 'checking' | 'downloading' | 'installing' | 'restarting'
  /** 0-100, while downloading and the size is known */
  percent?: number
  /** Terminals running now: they close when the server restarts */
  sessions: number
  /** False when this server cannot restart itself into a new version (Node older than 22.15): an update then waits for a restart by hand */
  canRelaunch: boolean
  /** A newer version is installed and this process is still the old one: restart it to finish */
  restartNeeded: boolean
  /** False when the server's config leaves installing to `trek-server update` on its machine (`updates.remoteApply: false`): `update.apply` is refused */
  remoteApply: boolean
  /** When the release feed was last read (ISO) */
  checkedAt?: string
  lastResult?: UpdateResultWire
}

/** The Local server's phone access: `phoneAccess.get`/`set`'s answer and `phoneAccess.changed`'s payload. */
export interface PhoneAccess {
  enabled: boolean
  port: number
  /**
   * `listening`: on `address` (and loopback). `no-tailscale`: enabled, loopback listens, but this
   * machine has no Tailscale address yet. `port-in-use` and `error`: enabled, nothing listens (retried).
   */
  state: 'off' | 'listening' | 'no-tailscale' | 'port-in-use' | 'error'
  /** With `listening`: this machine's Tailscale address */
  address?: string
  /** With `error`: the listen error */
  error?: string
  /**
   * The address a pairing QR carries: `customUrl`, else ws://<address>:<port> while listening. With
   * a `customUrl` it is present even while `enabled` is false or nothing listens: whether to show a
   * QR is decided from `enabled` and `state`, not from `url` alone.
   */
  url?: string
  /** The address the user entered in place of the default */
  customUrl?: string
  /** Every token but `local`: the paired phones (and any token added by hand) */
  phones: { name: string; createdAt: string; pairedBy?: string }[]
}

/** `push.status`'s answer (6b) */
export interface PushStatusResult {
  relayUrl: string
  kinds: PushKinds
  paused: boolean
  active: boolean
  lastError?: string
  lastPushAt?: number
}
