import { createServer, type IncomingMessage, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { LOCAL_TOKEN_NAME } from '../../src/shared/localServer.ts'
import { createPhoneAccess, phoneAccessOf, type PhoneAccessControl } from './phoneAccess.ts'
import { PhoneListener, type PhoneListenerState } from './phoneListener.ts'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import {
  CLOSE_HELLO_TIMEOUT,
  CLOSE_REASON_UPGRADE_CLIENT,
  CLOSE_UNAUTHORIZED,
  CLOSE_UNSUPPORTED_VERSION,
  CLIENT_CAPABILITIES,
  PAIRING_CLOSE_REASON,
  PROTOCOL_VERSION_V2,
  SUPPORTED_PROTOCOL_VERSIONS,
  type IntegrationsChangedEvent,
  type ServerFrameV2,
  type TopicRev,
  type UpdateStatus
} from '../../src/shared/protocolV2.ts'
import { welcomeCapabilities } from './capabilities.ts'
import { connectionView, helloCapabilities, registerClientViews } from './clientViews.ts'
import { legacyHiddenRows } from './workers/overlay.ts'
import type { Outcome } from './errors'
import { isRecord } from './validate.ts'
import type { ConfigStore } from './configStore'
import type { ProjectState } from './projects/state'
import type { ProjectStore } from './projects/store'
import { publishServerState } from './serverState.ts'
import { activeTokenHashes, listTokens, matchToken } from './tokens.ts'
import { authenticateHello, type HelloAuthDeps } from './streamAuth.ts'
import { PairingCodes, PairingLimiter, redeemForPhone } from './pairing.ts'
import { TopicHub, type Subscriber } from './topicHub.ts'
import { dispatchV2, isCoreMethod, responseRev } from './v2.ts'
import { GitPoller } from './git/poller.ts'
import { createActivityFeed } from './activity.ts'
import { SessionManager } from './sessions/manager.ts'
import { SINK_HIGH_WATER, type TerminalSink } from './sessions/terminalHost.ts'
import { McpAccessStore } from './mcp/access.ts'
import { startMcpListener, type McpListener } from './mcp/listener.ts'
import { coreTools, createToolCaller, toolContext, type ToolCall, MCP_INSTRUCTIONS, MCP_TOOLS } from './mcp/tools.ts'
import { createEventSink, worktreeTunnelPorts, type Machine } from './integrations/machineHandlers.ts'
import { pipeTunnel, rawBytes } from './tunnel/pipe.ts'
import { sharedLookup } from './tunnel/sharedLookup.ts'
import { TunnelPortsUnavailable } from './tunnel/ports.ts'
import {
  TUNNEL_CLOSE_BAD_REQUEST,
  TUNNEL_CLOSE_CONNECT_FAILED,
  TUNNEL_CLOSE_REFUSED,
  TUNNEL_HIGH_WATER,
  TUNNEL_MAX_FRAME,
  TUNNEL_PATH,
  parseTunnelQuery,
  type TunnelPort
} from '../../src/shared/tunnel.ts'
import { agentIntegrations, type Integrations } from './integrations/integrations.ts'
import type { PluginStreamHandler, ServerPlugin } from '../../src/shared/plugins/server.ts'
import { projectTopic } from '../../src/shared/model/topics.ts'
import { TICKET_SEARCH_FAILED } from '../../src/shared/model/workflows.ts'
import { legacyCapabilitiesOf, type PluginPresence } from '../../src/shared/plugins/manifest.ts'
import { createPluginRegistry, type PluginRegistry, type PluginTerminalBackend } from './plugins/registry.ts'
import { ServerLabelsService } from './serverLabels/service.ts'
import { detectLabels, realProbeDeps } from './serverLabels/detect.ts'
import { createSessionAccess } from './plugins/sessionAccess.ts'
import { createFlowAccess, type FlowDispatch } from './plugins/flowAccess.ts'
import { createAgentRegistry, type AgentRegistry } from './agents/registry.ts'
import { DEFAULT_AGENT_ID } from '../../src/shared/plugins/agents.ts'
import { pluginPathChecks } from './plugins/coreChecks.ts'
import { createInstalledPlugins, type InstalledPlugins } from './plugins/installed.ts'
import { createInstalledRuntime, type InstalledRuntime } from './plugins/installedRuntime.ts'
import { installedIdReserved } from './plugins/reserved.ts'
import { mcpContext } from './plugins/mcp.ts'
import { PrWatcher } from './prWatch/watcher.ts'
import { AutomationScheduler } from './automations/scheduler.ts'
import { migrateAutomationRuns } from './history/migrate.ts'
import { WorkflowEngine } from './workflows/engine.ts'
import { createWorkflowEnv } from './workflows/env.ts'
import { WorkflowRunStore } from './workflows/runStore.ts'
import { HeldEvents, heldMarkFile } from './workflows/heldEvents.ts'
import { recordHeldLine } from './workflows/history.ts'
import { createTriggerRouter, listeningWorkflowIds, prTriggerEventOf, ticketListeners, ticketTriggerEventOf, viewLookups, workflowsListening, type TriggerRouter } from './workflows/triggers.ts'
import { createTicketWatch, type TicketWatch } from './workflows/ticketWatch.ts'
import { createTicketSearch, type TicketSearchWatch } from './workflows/ticketSearch.ts'
import { createWorkflowSchedule } from './workflows/schedule.ts'
import { decisionRecorder, recordSessionStarted } from './history/sessionRecorder.ts'
import { HistoryStore } from './history/store.ts'
import { BY_TREK } from './history/record.ts'
import { PromoteRequests } from './promote/requests.ts'
import { UiSelections } from './ui/selections.ts'
import { ToolCatalog, agentMcpServers } from './mcp/toolCatalog.ts'
import type { UiClientKind } from '../../src/shared/ui.ts'
import type { Project } from '../../src/shared/model/types.ts'
import { LoginLimiter, parseCookies, sameOrigin, SESSION_COOKIE, WebSessions } from './web/auth.ts'
import { createWebHandler } from './web/http.ts'
import { sweepEvery, WebSocketSignIns } from './web/sockets.ts'
import type { WebBundle } from './web/bundle'
import { moveTransfers, sweepStaleMoveDirs } from './move/transfers.ts'
import { createSecretFile, secretsPathFor } from './secrets.ts'
import { WorkerHub } from './workers/hub.ts'
import { pullRequestRef } from './worktreeHandlers.ts'
import { routeWorkerEvent, workerTriggerEvent, WorkerSessionWatch } from './workers/sessionWatch.ts'
import { createWithoutHub, homeCreateAnswer } from './workers/forward.ts'
import { WorkerLink } from './workers/link.ts'
import { readOrigin } from './workers/bind.ts'
import { ToolBridges, type BridgedContext } from './workers/toolBridge.ts'
import { WorktreeExecs } from './workers/exec.ts'
import { serverLoad } from './workers/load.ts'
import { ServerConnection, globalSocketFactory } from '../../src/shared/client/index.ts'
import { PushGrants } from './push/grants.ts'
import { Pusher } from './push/pusher.ts'
import { release } from 'node:os'
import { join } from 'node:path'
import { windowsBuildNumber } from './sessions/terminalHost.ts'
import type { UpdateService } from './update/service.ts'

const HELLO_TIMEOUT_MS = 5000
const BAD_TOKEN_CLOSE_DELAY_MS = 500
const HEARTBEAT_INTERVAL_MS = 15_000
/** The hello `client` of the phone app (6a): only its sockets hold back its token's pushes (6b) */
export const PHONE_CLIENT = 'trek-mobile'
const REVOKE_TERMINATE_MS = 1000
/** Largest accepted WebSocket frame. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** Largest frame a client sends on a plugin stream (its hello and small text requests) */
const MAX_STREAM_FRAME_BYTES = 64 * 1024

export interface TrekServer {
  httpServer: Server
  hub: TopicHub
  projects: ProjectState
  poller: GitPoller
  sessions: SessionManager
  /** The trek-dev MCP endpoint, once it is listening (undefined if it is off or failed to start) */
  mcp?: McpListener
  /**
   * Settles once the MCP listener is up or has failed to start (at once without MCP), so
   * a welcome sent after it lists `mcp` if the server will have it. Never rejects.
   */
  ready: Promise<void>
  /**
   * Stops everything at once; settles when what it removes from disk (a move's staged histories)
   * is gone. `detail.version`: the version this server restarts into (`reason` is then `update`),
   * which its clients are told.
   */
  shutdown(reason: string, detail?: { version?: string }): Promise<void>
}

export interface ServerOptions {
  /** Where the MCP config files go (`<dataDir>/mcp`); without it, sessions get no MCP access */
  mcpDir?: string
  /** `trek-server start --local`: the welcome lists the `local` capability */
  local?: boolean
  /** Docker, the environments and the dev stacks on this machine, with their files in the data dir (machine.ts) */
  machine?: Machine
  /** Test-only: how the tunnel route connects to a port (default 127.0.0.1, then ::1) */
  tunnelConnect?: (port: number) => Socket
  /** Test-only: the tunnels' ping interval (default HEARTBEAT_INTERVAL_MS) */
  tunnelHeartbeatMs?: number
  /** Tests: stands in for the agents' skills (default: agentIntegrations of the server's agents) */
  integrations?: Integrations
  /** The pull request watch (5c-1): how often it polls through the plugins' PR providers; without it (or without `plugins`) no PR is watched */
  prWatch?: { pollMs?: number; recheckMs?: number }
  /** Automations' scheduler tweaks, for the smokes: a shorter tick, a controllable clock */
  automations?: { tickMs?: number; now?: () => number }
  /** Where a promote or demote saves a copy of the work it carries (5e, `<dataDir>/promote-recovery`; default: the temp dir) */
  promoteRecoveryDir?: string
  /** Where the worktree history goes (`<dataDir>/history`); without it nothing is recorded */
  historyDir?: string
  /** Where workflow runs go (`<dataDir>/workflow-runs`); without it workflows can be edited but not run */
  workflowRunsDir?: string
  /** Workflows' ticket watch (W3c): the time between its reads, for the smokes and tests (default TICKET_WATCH_MS, a minute) */
  ticketWatch?: { tickMs?: number }
  /**
   * The web client (5c-3, `start --web`): its built files, served over HTTP with the sign-in
   * form, and browser sessions signed in by cookie. Without it HTTP answers 426 as before.
   */
  web?: {
    bundle: WebBundle
  }
  /**
   * Background push (6b): the phones' relay grants, in the server's secrets file. Without it the
   * server answers `push.*` with NOT_FOUND and pushes nothing. `fetch` is for tests.
   */
  push?: { secretsFile: string; fetch?: typeof fetch }
  /**
   * The local server's shutdown, for `server.stop` (called after the response is sent). Only with
   * `local`; elsewhere `server.stop` answers NOT_FOUND.
   */
  onStopRequest?: () => void
  /**
   * The local server's listener for phones (only with `local`): where this machine's Tailscale
   * address is read from. Without it there is no `phoneAccess` capability and `phoneAccess.*`
   * answers NOT_FOUND.
   */
  phoneAccess?: { address: () => string | undefined; recheckMs?: number }
  /**
   * The plugins' server halves (plugin system phase 1: plugins/builtin.server.ts), with the secrets
   * file and data dir they keep their keys and files in. Without it the server has none.
   * Installed plugins (theme plugins) live in `<dataDir>/plugins-installed`; `fetch` reads one from a URL (default: the global).
   */
  plugins?: { list: readonly ServerPlugin[]; secretsFile: string; dataDir: string; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; siblingDataDirs?: () => string[]; importFrom?: string }
  /**
   * false: what a killed server left in the temp directory is left alone. For `trek-server selfcheck`,
   * which runs beside a server that is in use and must remove nothing but its own folder.
   */
  sweepStaleMoves?: boolean
  /**
   * Makes this server's update service (the `update` capability), given how a change reaches
   * every signed-in connection. Called once, as the server is made. Absent on a server that
   * cannot update itself: no capability, and `update.*` answers NOT_FOUND.
   */
  update?: (onChange: (status: UpdateStatus) => void) => Pick<UpdateService, 'status' | 'check' | 'apply'>
  /**
   * false: no worker hub (worker servers, home side): saved workers are not connected to and
   * `project.attachWorker` and the like answer NOT_FOUND. For tests and `trek-server selfcheck`.
   */
  workers?: false
  /**
   * Server labels (L): true runs the real detection probes (main.ts). A function stands in for a
   * pass (tests, smokes). Absent: no probes run and detected stays [] (custom tags still work).
   */
  detectLabels?: true | (() => Promise<string[]>)
}

export interface ProjectsSetup {
  /** Builds the project state on the server's hub; call onSummariesChange when names or ids change */
  create: (hub: TopicHub, onSummariesChange: () => void) => ProjectState
  /** Persistence, for health warnings */
  store: ProjectStore
}

export function startServer(
  store: ConfigStore,
  daemonVersion: string,
  projectsSetup: ProjectsSetup,
  options: ServerOptions = {}
): TrekServer {
  const hub = new TopicHub()
  // Core's activity feed (campsite part 2): sessions, pull requests and worktrees, for plugins' host.onActivity
  const activity = createActivityFeed()
  // What a killed server left in the temp directory: its moves' staged histories and throwaway indexes (5d).
  if (options.sweepStaleMoves !== false) void sweepStaleMoveDirs().catch(() => {})
  let refreshServerTopic = (): void => {}
  const history = options.historyDir
    ? new HistoryStore(options.historyDir, {
        onRecorded: (projectId, event) => hub.emit(projectTopic(projectId), 'history.added', { projectId, event }),
        onHealth: () => refreshServerTopic()
      })
    : undefined
  const projects = projectsSetup.create(hub, () => refreshServerTopic())
  // Each decision a session asks, in the project history as that session
  if (history) {
    activity.subscribe(decisionRecorder(history, (id) => {
      try {
        return projects.require(id)
      } catch {
        return undefined
      }
    }))
  }
  store.setUsage((repo) => projects.usage(repo.path))
  const poller = new GitPoller({
    projects,
    hub,
    registry: () => store.config.repos,
    onHealth: () => refreshServerTopic(),
    // The SessionManager is made below; a list only runs once the server is up.
    onAttentionChange: () => sessions.refreshAttention(),
    activity
  })
  // Plugins' session access (learn plugin): the SessionManager and agents are made below, read at call time.
  let sessionsLate: SessionManager | undefined
  let agentsLate: AgentRegistry | undefined
  const sessionAccess = createSessionAccess({
    projects,
    history,
    sessions: () => sessionsLate,
    providers: () => agentsLate?.all() ?? [],
    agentOn: (projectId, id) => agentsLate?.isOn(projectId, id) ?? false,
    recordStarted: (terminalId, projectId) => recordSessionStarted({ history, attribution: BY_TREK }, () => projects.require(projectId), terminalId)
  })
  // Plugins' reads and adds of a project's Trek setup (learn plugin): its commands run once their context exists (below).
  let flowDispatch: FlowDispatch | undefined
  const flowAccess = createFlowAccess({ projects, dispatch: () => flowDispatch })
  const plugins: PluginRegistry | undefined = options.plugins
    ? createPluginRegistry({
        plugins: options.plugins.list,
        secretsFile: options.plugins.secretsFile,
        dataDir: options.plugins.dataDir,
        env: options.plugins.env,
        hub,
        projects,
        isCoreMethod,
        coreToolNames: MCP_TOOLS.map((t) => t.name),
        paths: pluginPathChecks({ projects, store, poller }),
        siblingDataDirs: options.plugins.siblingDataDirs,
        importFrom: options.plugins.importFrom,
        activity,
        // The session manager is made below; host.terminals reads it only once a plugin handles a request.
        terminals: (): PluginTerminalBackend => sessions,
        // The worker hub is made below; read only when a plugin spawns a pty.
        workerOf: (projectId: string, worktreeId: string): string | undefined => {
          const workerId = workers ? workers.index(projectId)?.worktrees.get(worktreeId)?.workerId : undefined
          if (workerId === undefined) return undefined
          return projects.require(projectId).workers?.find((w) => w.id === workerId)?.name ?? workerId
        },
        sessionAccess,
        flowAccess
      })
    : undefined
  // Server labels (L): detected in memory (a pass now, not blocking start), custom tags in the config.
  const labels = new ServerLabelsService(store, {
    detect:
      typeof options.detectLabels === 'function'
        ? options.detectLabels
        : options.detectLabels === true
          ? () => detectLabels(realProbeDeps(plugins?.labelProviders() ?? [], (m) => console.warn(m)))
          : async () => []
  })
  void labels.detect()
  // The agents this server can launch (plugins A1): those its set-up plugins offer; none without plugins.
  const agents: AgentRegistry = createAgentRegistry({
    agents: plugins?.agentProviders() ?? [],
    serverConfig: (id) => store.agentServerConfig(id),
    enabled: (projectId, pluginId) => plugins?.enabled(projectId, pluginId) ?? true
  })
  agentsLate = agents
  if (!agents.has(DEFAULT_AGENT_ID)) console.warn(`[agents] no ${DEFAULT_AGENT_ID} agent: its plugin is not set up, so sessions cannot start`)
  // The core MCP tools with the server's agents in their enums (plugins A1): the agents are fixed for the server's life.
  const trekTools = coreTools(agents.all().map((a) => a.id), agents.all().filter((a) => a.capabilities.mcp).map((a) => a.id))
  let mcpAccess: McpAccessStore | undefined
  if (options.mcpDir !== undefined) {
    try {
      mcpAccess = new McpAccessStore(options.mcpDir, () => agents.mcpFiles())
    } catch (err) {
      console.warn(`[mcp] disabled: ${(err as Error).message}`)
    }
  }
  const access = mcpAccess
  // The installed plugins (theme plugins phase 1; feature plugins 0a): stored and handed to clients; a feature plugin's server.js runs here (installedRuntime.ts).
  const installedPlugins: InstalledPlugins | undefined = options.plugins
    ? createInstalledPlugins({ dir: join(options.plugins.dataDir, 'plugins-installed'), reserved: installedIdReserved(options.plugins.list), serverVersion: daemonVersion })
    : undefined
  const remoteInstall = (): boolean => store.config.plugins?.remoteInstall !== false
  /** The welcome's `plugins`: the built-ins, then the installed ones. */
  const pluginPresence = (): PluginPresence[] => [...(plugins?.presence() ?? []), ...(installedPlugins?.presence() ?? [])]
  const sessions = new SessionManager({
    agents,
    projects,
    store,
    hub,
    mcpAccess: access ? (projectId) => access.accessFor(projectId) : undefined,
    pluginPrompt: (projectId) => plugins?.sessionPrompt(projectId),
    pluginEnv: (projectId, worktreeId) => plugins?.sessionEnv(projectId, worktreeId) ?? {},
    onSessionExit: (p) => pusher?.notify({ kind: 'session-stopped', ...p }),
    activity
  })
  sessionsLate = sessions

  // Worker servers, home side: a link to each project's workers, their worktrees in its topic.
  // Tokens live in the server's secrets file (beside its config, as the plugins' and push's).
  // A link tells a worker home's serverId (main.ts sets it before starting): without one, no hub.
  const homeServerId = store.config.serverId ?? ''
  if (options.workers !== false && !homeServerId && [...projects.all()].some((p) => p.workers?.length)) {
    console.warn('[workers] this server has no serverId: its projects\' worker servers are not connected')
  }
  const workers = options.workers === false || !homeServerId
    ? undefined
    : new WorkerHub({
        projects,
        secrets: createSecretFile(secretsPathFor(store.path)),
        homeLoad: () => serverLoad(projects.all()),
        homeLabels: () => labels.current(),
        homeLabelsReady: () => labels.ready,
        homeName: () => store.config.name ?? '',
        // 2c-2a: a PR's worktree on a worker: home's providers resolve the ref
        prRef: (projectId, fromPr, prUrl) => pullRequestRef(plugins?.prProviders(projectId) ?? [], fromPr, prUrl),
        refreshAttention: () => sessions.refreshAttention(),
        newLink: (projectId, entry, index, token, hooks, noTokenMessage) =>
          new WorkerLink(entry, index, token, {
            homeServerId,
            homeProjectId: projectId,
            homeProject: () => projects.require(projectId),
            originOf: (repo) => readOrigin(repo.path),
            connect: (url, tk) => new ServerConnection({ url, token: tk, createSocket: globalSocketFactory, client: 'trek-server', clientVersion: daemonVersion, capabilities: CLIENT_CAPABILITIES }),
            onChange: hooks.onChange,
            onName: hooks.onName,
            duplicateOf: hooks.duplicateOf,
            homeTools: hooks.homeTools,
            onToolCall: hooks.onToolCall
          }, noTokenMessage)
      })
  // Home's attention lists its workers' sessions too (under the home project).
  if (workers) sessions.setAttentionProjects(() => workers.decoratedAll())
  // F1: a connection whose hello has no rowsById (a path-keyed client) gets the topics without worker rows at home's paths
  registerClientViews(hub, () => new Map(workers ? workers.decoratedAll().map((p) => [p.id, legacyHiddenRows(p)]) : []))
  // 2c-1: the project as workflows and MCP tools read it: home's rows plus its workers' rows
  const combined = (projectId: string): Project => {
    const saved = projects.require(projectId)
    return workers ? workers.decoratedFor(saved) : saved
  }
  // 2c-2a: the triggers' lookups on the combined view (a PR or ticket on a worker's row starts its runs)
  const lookups = viewLookups(combined, workers ? (projectId, workerId) => workers.workerState(projectId, workerId) : undefined)
  // 2c-1: a server-side call (workflow steps, MCP tools) routed as a wire call is, with no pty relay: a worker's
  // goes to it (forwarded, or refused); undefined for home's own
  const routeInternal = (method: string, params: unknown): Promise<Outcome> | Outcome | undefined =>
    workers ? workers.routeInternal(method, params) : createWithoutHub(method, params, labels.current(), labels.ready)
  // Worker servers 2a, worker side: a hidden worker project's agents use home's tools, each call
  // sent over the connection that bound the project. MCP tools never get it (they answer no bridge).
  const toolBridges = new ToolBridges()
  // Worker servers 2c-2a, worker side: home's Run command steps' commands, by connection (worktree.exec)
  const execs = new WorktreeExecs()

  // Workflows' event triggers (W3a): set below, once the engine exists. Declared before the PR watcher,
  // whose W3a hooks (quietTargets, onPrEvent) read it; undefined on a server that runs no workflows.
  let workflowTriggers: TriggerRouter | undefined

  // Set once the connections exist (below): the first sign-in answer comes after this function returns.
  let prWatchChanged = (_available: boolean): void => {}
  // No registry means no PR providers: nothing to watch through.
  const prWatch = options.prWatch && plugins
    ? new PrWatcher({
        projects,
        sessions,
        providers: { forProject: (id) => plugins.prProviders(id), all: () => plugins.allPrProviders() },
        history,
        pollMs: options.prWatch.pollMs,
        recheckMs: options.prWatch.recheckMs,
        onAvailability: (available) => prWatchChanged(available),
        onReport: (p) => pusher?.prReport(p),
        // W3a: while a PR-triggered workflow is on, every linked PR is polled; its events go to the router.
        // workflowTriggers is the `let` declared above the watcher, set once the engine exists.
        quietTargets: (projectId) => workflowTriggers !== undefined && workflowsListening(projects.require(projectId).workflows ?? [], 'pr'),
        onPrEvent: (e) => {
          void workflowTriggers?.fire(prTriggerEventOf(e)).catch((err: unknown) => console.error(`[workflows] a PR event for ${e.url}: ${(err as Error).message}`))
        },
        // 2c-2a: a branch checked out on a worker is polled for the triggers (its prompts and notices stay home's)
        view: combined,
        ...(workers ? { workerState: (projectId: string, workerId: string) => workers.workerState(projectId, workerId) } : {}),
        activity
      })
    : undefined
  prWatch?.start()
  // The automations' past runs, from before the project history kept them (each once: their ids are fixed)
  if (history) migrateAutomationRuns(history, projects.all())
  const automations = new AutomationScheduler({
    projects,
    sessions,
    history,
    tickMs: options.automations?.tickMs,
    now: options.automations?.now,
    log: (message) => console.error(message)
  })
  // Started once the MCP listener is up (below), so a run the first check starts has the trek-dev tools.
  // promote_to_primary's confirmations (5e): asked of the project's windows.
  const promoteRequests = new PromoteRequests(hub)
  // What each client shows (`ui.report`), for get_selected_worktree and focus_session.
  const selections = new UiSelections(hub)
  // Workflows' runs (W1a): the engine acts through the same context as MCP tool calls, as Trek
  const workflowRuns = options.workflowRunsDir ? new WorkflowRunStore(options.workflowRunsDir) : undefined
  // Workflows' ticket watch (W3c): set below, once the router exists. Declared before the env, whose
  // Set ticket status steps note their own changes in it (so the change it sees reads byWorkflow).
  let ticketWatch: TicketWatch | undefined
  const workflowEnv = workflowRuns
    ? createWorkflowEnv(
        // W6b: Promote and Return save their recovery files where worktree.promote's go
        { ...toolContext({ store, hub, projects, poller, sessions, machine: options.machine, prWatch, plugins, history, automations, activity, workflowRuns }), promoteRecoveryDir: options.promoteRecoveryDir },
        {
          now: options.automations?.now,
          agents,
          onTicketWrite: (projectId, ticketId, status) => ticketWatch?.noteWrite(projectId, ticketId, status),
          // 2c-1: steps on a worker's worktree go to it; lookups read the combined view; waits ask if a worker is up
          route: routeInternal,
          view: combined,
          ...(workers ? { workerState: (projectId: string, workerId: string) => workers.workerState(projectId, workerId) } : {})
        }
      )
    : undefined
  const workflows = workflowRuns && workflowEnv
    ? new WorkflowEngine({
        projects,
        // 2c-1: a run's subject and lookups may be a worker's row
        view: combined,
        runs: workflowRuns,
        history,
        env: workflowEnv,
        log: (message) => console.error(message),
        // A waiting Request decision is on the attention topic. Until recover() the topic lists the
        // projects' stored pendingDecisions; recover() rebuilds them and republishes if they differ.
        onDecisionsChange: () => sessions.refreshAttention()
      })
    : undefined
  // Workflow automations start their runs through the engine
  automations.setWorkflows(workflows)
  // Plugins' adds run the server's own commands as Trek, in the context MCP tools use (with the workflow engine)
  const flowContext = { ...toolContext({ store, hub, projects, poller, sessions, machine: options.machine, prWatch, plugins, history, automations, activity, workflows, workflowRuns }), attribution: BY_TREK }
  flowDispatch = (method, params) => dispatchV2(method, params, flowContext)
  if (workflows) {
    // Agent steps wait on their sessions' status; a session closed, or stopped by Trek, has ended. W6b: Promote steps
    // waiting for a main checkout look again when a worktree of its repository changes
    activity.subscribe((e) => {
      if (e.kind === 'session.status') workflows.onSessionStatus(e.projectId, e.terminalId, e.to)
      else if (e.kind === 'session.closed' || e.kind === 'session.stopped') workflows.onSessionStatus(e.projectId, e.terminalId, 'exited')
      // W8: a decision answered or dismissed: an agent step waiting on that session looks again
      else if (e.kind === 'session.decision' && e.state !== 'asked') workflows.onSessionDecision(e.projectId, e.terminalId, e.state)
      // W6b: a worktree's HEAD moved, or one was added or removed: runs waiting for that repository's main checkout look again
      else if (e.kind === 'worktree.head' || e.kind === 'worktree.created' || e.kind === 'worktree.removed') void workflows.onWorktreeChange(e.projectId, e.repoId)
      // Stack slots: a worktree that went took its stack's slot with it: runs waiting for a slot look again
      if (e.kind === 'worktree.removed') void workflows.onStackChange(e.projectId)
    })
    // 2c-1: a worker's sessions, from its mirrored snapshots (WorkerSessionWatch): the engine alone hears them, never
    // the activity feed (plugins, the campsite and the decision recorder know home's own sessions only)
    // A session event counts only from the worker the run started that session on (routeWorkerEvent)
    // 2c-2a: held trigger events start when their worker is back, and are dropped when their row goes (a detached
    // worker's sessions are closed for home first). workflowTriggers is set below; the watch's events come later
    workers?.setSessionWatch(new WorkerSessionWatch((e) => {
      routeWorkerEvent(workflows, e)
      workerTriggerEvent(workflowTriggers, e)
    }))
  }
  // Workflows' event triggers (W3a): the schedule, the PR watch and task.start start runs through it
  if (workflows) {
    const engine = workflows
    // 2c-2a: PR and ticket events for an offline worker's row wait here; the marks sit next to the runs directory
    // (never inside it: the run store reads every *.json there)
    const held = new HeldEvents({
      line: (mark, text) => recordHeldLine(history, mark, text, engine.now()),
      ...(options.workflowRunsDir ? { marks: heldMarkFile(`${options.workflowRunsDir}-held.json`) } : {})
    })
    held.recover()
    workflowTriggers = createTriggerRouter({
      engine,
      workflows: (projectId) => projects.require(projectId).workflows ?? [],
      worktreeFor: lookups.worktreeFor,
      rowOf: lookups.rowOf,
      held,
      now: () => engine.now(),
      log: (message) => console.error(message)
    })
  }
  // Workflows' ticket trigger (W3c): while a project has an enabled ticket-triggered workflow, its linked
  // tickets' statuses are read every minute through the plugins; a change goes to the router
  if (workflows && workflowTriggers && plugins) {
    const engine = workflows
    const router = workflowTriggers
    ticketWatch = createTicketWatch({
      // 2c-2a: a ticket linked on a worker's branch is read and starts runs on the worker's row
      projects: lookups.projects(() => projects.all()),
      plugins,
      listening: (projectId) => workflowsListening(projects.require(projectId).workflows ?? [], 'ticket'),
      listeners: (projectId) => ticketListeners(projects, projectId),
      onChange: (e) => {
        let event: ReturnType<typeof ticketTriggerEventOf>
        try {
          event = lookups.ticketEvent(e)
        } catch {
          return // the project is gone
        }
        void router.fire(event).catch((err: unknown) => console.error(`[workflows] a ticket change of ${e.ticketId}: ${(err as Error).message}`))
      },
      setProblem: (projectId, text) => {
        for (const id of listeningWorkflowIds(projects.require(projectId).workflows ?? [], 'ticket')) engine.noteTriggerProblem(projectId, id, text)
      },
      tickMs: options.ticketWatch?.tickMs,
      log: (message) => console.error(message)
    })
  }
  // Workflows' ticket trigger for any ticket (W7c): the trigger's provider is searched every minute (the ticket watch's
  // interval); a ticket that enters one of its statuses goes to the router, which starts that workflow with no worktree
  let ticketSearch: TicketSearchWatch | undefined
  if (workflows && workflowTriggers && plugins) {
    const engine = workflows
    const router = workflowTriggers
    ticketSearch = createTicketSearch({
      projects,
      plugins,
      onEntered: (e) => {
        void router.fire({ kind: 'ticketEntered', ...e }).catch((err: unknown) => console.error(`[workflows] ${e.ticket.id} entering: ${(err as Error).message}`))
      },
      setProblem: (projectId, workflowId, text) => engine.noteTriggerProblem(projectId, workflowId, text),
      // Called on every trigger's baseline too: only a stored search failure goes (a start refusal stays until a start
      // clears it), and nothing is saved when there is none
      clearProblem: (projectId, workflowId) => {
        const project = [...projects.all()].find((p) => p.id === projectId)
        const w = project?.workflows?.find((x) => x.id === workflowId)
        if (w?.lastTriggerProblem?.text.startsWith(TICKET_SEARCH_FAILED)) engine.clearTriggerProblem(projectId, workflowId)
      },
      tickMs: options.ticketWatch?.tickMs,
      log: (message) => console.error(message)
    })
  }
  // Schedule triggers tick with the automations' clock and interval (the smokes' TREK_SERVER_AUTOMATION_* hooks)
  const workflowSchedule = workflowTriggers
    ? createWorkflowSchedule({
        workflows: () => [...projects.all()].map((p) => ({ projectId: p.id, workflows: p.workflows ?? [] })),
        save: (projectId, change) => projects.apply(projectId, (d) => { if (d.workflows) change(d.workflows) }),
        router: workflowTriggers,
        now: options.automations?.now,
        tickMs: options.automations?.tickMs,
        log: (message) => console.error(message)
      })
    : undefined
  const toolCatalog = new ToolCatalog({ coreTools: trekTools, configured: (paths) => agentMcpServers(agents, paths) })

  // Background push (6b). A token counts as connected while one of its phone sockets (hello
  // `client: 'trek-mobile'`) is open: the phone already shows what would be pushed. A desktop window
  // or a web tab signed in with the same token doesn't count: it would silence the phone.
  const connectedTokens = new Map<WebSocket, string>()
  const pushGrants = options.push ? new PushGrants(createSecretFile(options.push.secretsFile), () => listTokens(store.config).map((t) => t.name)) : undefined
  const pusher: Pusher | undefined = pushGrants
    ? new Pusher({
        hub,
        grants: pushGrants,
        isConnected: (name) => [...connectedTokens.values()].includes(name),
        serverId: () => store.config.serverId ?? '',
        fetch: options.push?.fetch
      })
    : undefined

  /** The token hash each authenticated socket used, so revoking a token closes its sockets. */
  const authed = new Map<WebSocket, string>()
  /**
   * The token hash each authenticated plugin stream socket used: revoked like `authed`, kept apart so a stream never
   * hears the main socket's events.
   */
  const streamAuthed = new Map<WebSocket, string>()
  /** Revoked sockets that have not finished closing yet; terminated if the close handshake stalls. */
  const revokeTimers = new Map<WebSocket, NodeJS.Timeout>()
  /** Closes a socket whose sign-in ended (4003), terminating it if the close handshake stalls. */
  const closeRevoked = (ws: WebSocket, reason: string): void => {
    authed.delete(ws)
    streamAuthed.delete(ws)
    ws.close(CLOSE_UNAUTHORIZED, reason)
    revokeTimers.set(
      ws,
      setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
      }, REVOKE_TERMINATE_MS)
    )
  }
  /**
   * The web sign-in each browser socket used (its session's key): a session that ends (sign-out,
   * its token revoked, a new sign-in in its place, expiry, eviction) closes its sockets.
   */
  let webSignIns: WebSocketSignIns<WebSocket> | undefined
  const web = options.web
    ? {
        sessions: new WebSessions({ onExpire: (key) => webSignIns?.signedOut(key) }),
        limiter: new LoginLimiter(),
        bundle: options.web.bundle
      }
    : undefined
  if (web) webSignIns = new WebSocketSignIns(web.sessions, (ws) => closeRevoked(ws, 'signed out'))
  const signedOut = (key: string): void => webSignIns?.signedOut(key)
  /** The hello's token check, shared by the main socket and plugin streams (streamAuth.ts) */
  const authDeps: HelloAuthDeps = {
    matchToken: (token) => matchToken(store.config, token),
    webSessionLive: (key) => web?.sessions.has(key, Date.now()) === true,
    tokenByHash: (hash) => listTokens(store.config).find((t) => t.hash === hash),
    localTokenName: LOCAL_TOKEN_NAME
  }
  // Phone pairing (6a). Failed redeems have their own limit, per address (nothing shared with the
  // web sign-in's). On the local server a phone reaches it only through the phone listener below.
  const pairing = new PairingCodes()
  const pairingLimiter = new PairingLimiter()
  // Expired sessions end on the hour even if nothing looks them up, closing their sockets.
  const stopSweep = web ? sweepEvery(web.sessions) : () => {}
  const onConfigChange = (): void => {
    const active = activeTokenHashes(store.config)
    // A revoked token's browser sessions end with it (their sockets close in the loop below).
    for (const key of web?.sessions.prune(active) ?? []) signedOut(key)
    // A revoked token's push grant goes with it.
    if (pushGrants) {
      const droppedGrants = pushGrants.retain(new Set(listTokens(store.config).map((t) => t.name)))
      if (droppedGrants) console.warn(`[push] dropped ${droppedGrants} push grant(s) of a revoked token`)
    }
    // A revoked token's waiting pairing codes go with it: a code it asked for no longer pairs.
    const dropped = pairing.retainIssuedBy(new Set(listTokens(store.config).map((t) => t.name)), Date.now())
    if (dropped) console.warn(`[auth] dropped ${dropped} waiting pairing code(s) asked for by a revoked token`)
    for (const [ws, hash] of authed) {
      if (active.has(hash)) continue
      console.warn('[auth] token revoked; closing its connection')
      closeRevoked(ws, 'token revoked')
    }
    for (const [ws, hash] of streamAuthed) {
      if (active.has(hash)) continue
      const tunnel = tunnelSockets.has(ws)
      console.warn(`[auth] token revoked; closing its ${tunnel ? 'tunnel' : 'plugin stream'}`)
      // A tunnel paused for backpressure would not read the close handshake's answer
      if (tunnel) ws.resume()
      closeRevoked(ws, 'token revoked')
    }
  }
  // Registered before publishServerState's listener, so a revoked socket is
  // already closing (and gets no frames) when the new server state is published.
  store.on('change', onConfigChange)
  /** To every authenticated connection, whatever it subscribes to: each window re-reads its server's keys. */
  const integrationsChanged = (parts: IntegrationsChangedEvent): void => {
    for (const ws of authed.keys()) sendFrame(ws, { type: 'event', event: 'integrations.changed', payload: parts })
  }
  // An open window shows or hides the PR watch without reconnecting (5c-1).
  prWatchChanged = (available) => integrationsChanged({ prWatch: available })
  // A plugin's key or config set by one client: every window re-reads it. A client older than
  // plugins hears its legacy capability's integrations.changed instead.
  plugins?.onChanged((manifest) => {
    for (const ws of authed.keys()) sendFrame(ws, { type: 'event', event: 'plugins.changed', payload: { id: manifest.id } })
    const legacy = legacyCapabilitiesOf(manifest)
    if (legacy.length > 0) integrationsChanged(Object.fromEntries(legacy.map((c) => [c, true])) as IntegrationsChangedEvent)
  })
  // Server labels (L): a tag edit, the config file edited or a detection pass that found something new.
  labels.onChange((current) => {
    for (const ws of authed.keys()) sendFrame(ws, { type: 'event', event: 'server.labelsChanged', payload: { labels: current } })
    workers?.homeLabelsChanged()
  })
  // Installed feature plugins' server halves (installable feature plugins 0a): set up now (the
  // session manager exists, for host.terminals), and reloaded on each store change before the
  // listener below tells the clients.
  const installedRuntime: InstalledRuntime | undefined =
    installedPlugins && plugins
      ? createInstalledRuntime({
          store: installedPlugins,
          registry: plugins,
          changed: (id) => {
            for (const ws of authed.keys()) sendFrame(ws, { type: 'event', event: 'plugins.changed', payload: { id } })
          }
        })
      : undefined
  installedRuntime?.start()
  // The first labels pass (above) read the plugins' label hooks before the installed ones were set
  // up. A pass in flight is shared, so a second one waits for it to end, then runs with the full list.
  if (installedRuntime?.status().some((s) => s.state === 'running')) {
    const again = (): void => void labels.detect()
    void labels.detect().then(again, again)
  }
  // An installed plugin added, replaced or removed, here or by `trek-server plugin` on this machine:
  // the list (a welcome is sent once), then each one's plugins.changed.
  installedPlugins?.onChange((ids) => {
    const list = pluginPresence()
    for (const ws of authed.keys()) {
      sendFrame(ws, { type: 'event', event: 'plugins.list', payload: { plugins: list } })
      for (const id of ids) sendFrame(ws, { type: 'event', event: 'plugins.changed', payload: { id } })
    }
  })
  installedPlugins?.watch()
  /**
   * The update service, made here: before the listener exists, so before any connection can be
   * answered. The one value decides both the welcome's `update` capability and whether `update.*`
   * is served. Its changes go to every authenticated connection, whatever it subscribes to; one
   * that signs in later asks (`update.status`), nothing is replayed.
   */
  const updateService = options.update?.((status) => {
    for (const ws of authed.keys()) sendFrame(ws, { type: 'event', event: 'update.changed', payload: status })
  })
  const serverState = publishServerState(store, hub, daemonVersion, {
    projects: () => projects.list(),
    health: () => [...projectsSetup.store.health(), ...poller.health(), ...(history?.health() ?? [])]
  })
  refreshServerTopic = serverState.refresh
  projectsSetup.store.on('health', serverState.refresh)
  poller.start()
  pusher?.start()

  const httpServer = createServer(
    web
      ? createWebHandler({
          bundle: web.bundle,
          sessions: web.sessions,
          limiter: web.limiter,
          matchToken: (token) => {
            const entry = matchToken(store.config, token)
            return entry ? { hash: entry.hash, name: entry.name } : undefined
          },
          serverName: () => store.config.name ?? '',
          signedOut
        })
      : (_req, res) => {
          res.writeHead(426, { 'content-type': 'text/plain' })
          res.end('trek-server: WebSocket only\n')
        }
  )
  // With the web client on, a browser page from another site never gets a socket (cross-site
  // WebSocket hijacking): a request with an Origin must come from this host. The app's relay and
  // the CLI clients send no Origin; plugin streams also take `Origin: null` (below). The Host isn't
  // checked: behind the proxy it is the proxy's name, and a page on a DNS name rebound to loopback
  // never has the host-only cookie.
  type VerifyClient = NonNullable<ConstructorParameters<typeof WebSocketServer>[0]>['verifyClient']
  const originCheck = (allowNull: boolean): VerifyClient =>
    web
      ? (info, done) => {
          const origin = info.req.headers.origin
          if (origin !== undefined && !(allowNull && origin === 'null') && !sameOrigin(origin, info.req.headers.host)) {
            done(false, 403, 'Forbidden')
          } else done(true)
        }
      : undefined
  // Both detached (noServer), and upgrades routed by path below: a `server` with a `path` would
  // answer every other path 400, and the main socket takes any path, as it always has.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, verifyClient: originCheck(false) })
  /**
   * Built-in plugins' streams (`/<id>/<name>`, iOS Simulator S1a). These also take exactly
   * `Origin: null` (iOS Simulator S5): the phone app's WebView page is an inline about:blank page,
   * which sends it. That stays safe because `acceptStream` uses the web session cookie only when the
   * Origin is same-origin (`sameOrigin('null', …)` is false), so a null-origin socket signs in only
   * with a token, in its hello or its Authorization header, as any non-browser client does.
   */
  const streamWss = new WebSocketServer({ noServer: true, maxPayload: MAX_STREAM_FRAME_BYTES, verifyClient: originCheck(true) })
  /** Open tunnel sockets (for the revoke loop's words and its resume) */
  const tunnelSockets = new WeakSet<WebSocket>()
  /**
   * The allow-list lookup, shared by the tunnels a page opens at once (each would run `docker ps`). A failed one is
   * shared for its 2 s too: those tunnels close 4502, which the forwarder takes as transient.
   */
  const tunnelPortsOf = sharedLookup<TunnelPort[]>((key) => {
    const [projectId, worktreeId] = key.split('\0')
    return options.machine ? worktreeTunnelPorts({ projects, store, machine: options.machine }, { projectId, worktreeId }) : Promise.resolve([])
  })
  /**
   * Remote stack port forwarding's tunnels (`/_tunnel`): the desktop app's, never a browser page's, so any Origin
   * at all is refused (with or without the web client), and they sign in with a token only, never the web cookie.
   */
  const tunnelWss = new WebSocketServer({
    noServer: true,
    maxPayload: TUNNEL_MAX_FRAME,
    verifyClient: (info, done) => (info.req.headers.origin === undefined ? done(true) : done(false, 403, 'Forbidden'))
  })

  // The local server's listener for phones: a second HTTP server per address, whose upgrades go to
  // the same WebSocket server, so a phone gets the same protocol. Requests that came in through it
  // are marked: the `local` token is refused there.
  const phoneRequests = new WeakSet<IncomingMessage>()
  /** Connections signed in with the `local` token: they hear `phoneAccess.changed` */
  const localSockets = new Set<WebSocket>()

  /**
   * A built-in plugin's stream (iOS Simulator S1a): the main socket's hello and token check, then the
   * socket is the plugin's. It never pairs and never hears the main socket's events.
   */
  const acceptStream = (ws: WebSocket, req: IncomingMessage, url: URL, handler: PluginStreamHandler): void => {
    const stopHeartbeat = startHeartbeat(ws, () => webSignIns?.used(ws, Date.now()))
    const caller = `stream-${randomUUID()}`
    const viaPhoneListener = phoneRequests.has(req)
    const headerToken = bearerToken(req.headers.authorization)
    const webSession =
      web && sameOrigin(req.headers.origin, req.headers.host)
        ? web.sessions.lookup(parseCookies(req.headers.cookie).get(SESSION_COOKIE), Date.now())
        : undefined
    let signedIn = false
    let rejected = false
    let rejectTimer: NodeJS.Timeout | undefined
    const messageListeners: Array<(text: string) => void> = []
    const closeListeners: Array<() => void> = []
    const helloTimer = setTimeout(() => {
      if (!signedIn && !rejected) ws.close(CLOSE_HELLO_TIMEOUT, 'no hello')
    }, HELLO_TIMEOUT_MS)
    const socket = {
      send: (data: Uint8Array | string): void => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: typeof data !== 'string' })
      },
      // Checked first: ws throws on a bad code or reason after it has marked the socket CLOSING,
      // so a second close() would do nothing and the socket would hang.
      close: (code?: number, reason?: string): void => {
        if (!validStreamClose(code, reason)) {
          console.warn(`[stream] a plugin closed its stream with a bad code or reason (${String(code)}); closing with 1011`)
          ws.close(1011, 'internal error')
          return
        }
        try {
          ws.close(code, reason)
        } catch (err) {
          console.warn('[stream] closing a plugin stream failed:', err)
          ws.terminate()
        }
      },
      onMessage: (listener: (text: string) => void): void => {
        messageListeners.push(listener)
      },
      onClose: (listener: () => void): void => {
        closeListeners.push(listener)
      },
      bufferedAmount: (): number => ws.bufferedAmount
    }
    const onHello = (text: string): void => {
      let frame: unknown
      try {
        frame = JSON.parse(text)
      } catch {
        ws.close(1002, 'invalid JSON')
        return
      }
      if (!isRecord(frame) || typeof frame.type !== 'string') {
        ws.close(1002, 'invalid frame')
        return
      }
      if (frame.type !== 'hello') {
        ws.close(CLOSE_HELLO_TIMEOUT, 'hello first')
        return
      }
      clearTimeout(helloTimer)
      if (typeof frame.protocolVersion !== 'number' || (frame.token !== undefined && typeof frame.token !== 'string')) {
        ws.close(1002, 'invalid hello')
        return
      }
      if (!SUPPORTED_PROTOCOL_VERSIONS.includes(frame.protocolVersion)) {
        ws.close(CLOSE_UNSUPPORTED_VERSION, frame.protocolVersion < PROTOCOL_VERSION_V2 ? CLOSE_REASON_UPGRADE_CLIENT : 'unsupported protocol version')
        return
      }
      const auth = authenticateHello({ frameToken: frame.token as string | undefined, headerToken, webSession, viaPhoneListener }, authDeps)
      if (!auth.ok) {
        console.warn(`[auth] rejected a plugin stream from ${req.socket.remoteAddress}${auth.localTokenOnPhoneListener ? ' (the local token, on the phone listener)' : ''}`)
        rejected = true
        rejectTimer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, 'unauthorized'), BAD_TOKEN_CLOSE_DELAY_MS)
        return
      }
      signedIn = true
      streamAuthed.set(ws, auth.entry.hash)
      if (!auth.token && webSession !== undefined) webSignIns?.add(ws, webSession.key, Date.now())
      try {
        handler(socket, { caller, query: url.searchParams })
      } catch (err) {
        console.warn(`[stream] the plugin stream at ${url.pathname} failed to start:`, err)
        if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'internal error')
      }
    }
    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (rejected || ws.readyState !== WebSocket.OPEN) return
      if (isBinary) {
        ws.close(1003, 'text frames only')
        return
      }
      const text = raw.toString()
      if (!signedIn) {
        onHello(text)
        return
      }
      if (!streamAuthed.has(ws)) return
      for (const listener of messageListeners) {
        try {
          listener(text)
        } catch (err) {
          console.warn('[stream] a message listener failed:', err)
        }
      }
    })
    ws.on('close', () => {
      clearTimeout(helloTimer)
      stopHeartbeat()
      clearTimeout(rejectTimer)
      clearTimeout(revokeTimers.get(ws))
      revokeTimers.delete(ws)
      streamAuthed.delete(ws)
      webSignIns?.delete(ws)
      for (const listener of closeListeners) {
        try {
          listener()
        } catch (err) {
          console.warn('[stream] a close listener failed:', err)
        }
      }
    })
    ws.on('error', () => {})
  }

  /** The ports this server itself listens on: a tunnel never reaches them, whatever the allow-list says */
  const ownPorts = (): Set<number> => {
    const out = new Set<number>()
    const address = httpServer.address()
    if (address && typeof address === 'object') out.add((address as AddressInfo).port)
    const phone = phoneListener?.state()
    if (phone?.state === 'listening') out.add(phone.port)
    if (trek.mcp) out.add(trek.mcp.port)
    return out
  }

  /**
   * A tunnel (remote stack port forwarding): the plugin streams' hello and token check (a token only, never the web
   * cookie; the phone listener never routes here), then the port must be one the worktree has running here (its
   * stack block, or a port a container under its path publishes) and not one of this server's own; then the socket's
   * binary frames are piped to 127.0.0.1:<port> (one retry on [::1] when refused). Its token revoked, it closes.
   */
  const acceptTunnel = (ws: WebSocket, req: IncomingMessage, url: URL): void => {
    tunnelSockets.add(ws)
    const stopHeartbeat = startHeartbeat(ws, undefined, { intervalMs: options.tunnelHeartbeatMs ?? HEARTBEAT_INTERVAL_MS, quietWhilePaused: true })
    const target = parseTunnelQuery(url.searchParams)
    let state: 'hello' | 'rejected' | 'connecting' | 'piped' | 'closed' = 'hello'
    let rejectTimer: NodeJS.Timeout | undefined
    /** Binary frames that arrive between the hello and TCP being up (ws.pause() stops new reads, not parsed ones) */
    const early: Buffer[] = []
    let earlyBytes = 0
    const helloTimer = setTimeout(() => {
      if (state === 'hello') ws.close(CLOSE_HELLO_TIMEOUT, 'no hello')
    }, HELLO_TIMEOUT_MS)
    const close = (code: number, reason: string): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      // A paused socket would never read the client's close frame (the handshake would wait out ws's 30 s)
      ws.resume()
      ws.close(code, reason)
    }
    const connectTo = async (port: number): Promise<void> => {
      let allowed: TunnelPort[] = []
      /** The stack status or `docker ps` failed: the list is unknown, so the close is transient (4502), not final */
      let unknown = false
      try {
        allowed = target ? await tunnelPortsOf(`${target.projectId}\0${target.worktreeId}`) : []
      } catch (err) {
        unknown = err instanceof TunnelPortsUnavailable
      }
      if (state !== 'connecting') return
      // Its token may have been revoked while the allow-list was read
      if (!streamAuthed.has(ws)) return close(CLOSE_UNAUTHORIZED, 'unauthorized')
      if (unknown) return close(TUNNEL_CLOSE_CONNECT_FAILED, 'could not read the allowed ports')
      if (!allowed.some((p) => p.port === port) || ownPorts().has(port)) return close(TUNNEL_CLOSE_REFUSED, 'not running on the server')
      const fail = (): void => {
        if (state === 'connecting') close(TUNNEL_CLOSE_CONNECT_FAILED, 'could not connect')
      }
      /** 127.0.0.1 first; one retry on [::1] when refused (a service bound to IPv6 only) */
      const attach = (tcp: Socket, retry: (() => Socket) | null): void => {
        tcp.once('connect', () => {
          if (state !== 'connecting' || ws.readyState !== WebSocket.OPEN || !streamAuthed.has(ws)) return void tcp.destroy()
          tcp.setNoDelay(true)
          state = 'piped'
          ws.off('message', onMessage)
          // It resumes the socket (paused since the hello) unless TCP is already full
          pipeTunnel(ws, tcp, early.splice(0))
        })
        tcp.once('error', (err: NodeJS.ErrnoException) => {
          tcp.destroy()
          if (state !== 'connecting') return
          if (retry && err.code === 'ECONNREFUSED') attach(retry(), null)
          else fail()
        })
      }
      try {
        if (options.tunnelConnect) attach(options.tunnelConnect(port), null)
        else attach(netConnect({ host: '127.0.0.1', port }), () => netConnect({ host: '::1', port }))
      } catch {
        fail()
      }
    }
    const onHello = (raw: RawData, isBinary: boolean): void => {
      clearTimeout(helloTimer)
      let frame: unknown = null
      if (!isBinary) {
        try {
          frame = JSON.parse(raw.toString())
        } catch {
          frame = null
        }
      }
      if (!isRecord(frame) || frame.type !== 'hello' || typeof frame.protocolVersion !== 'number' || !SUPPORTED_PROTOCOL_VERSIONS.includes(frame.protocolVersion)) {
        state = 'rejected'
        return close(TUNNEL_CLOSE_BAD_REQUEST, 'hello first')
      }
      if (!target) {
        state = 'rejected'
        return close(TUNNEL_CLOSE_BAD_REQUEST, 'bad tunnel target')
      }
      const auth = authenticateHello(
        {
          frameToken: typeof frame.token === 'string' ? frame.token : undefined,
          headerToken: bearerToken(req.headers.authorization),
          viaPhoneListener: phoneRequests.has(req)
        },
        authDeps
      )
      if (!auth.ok) {
        console.warn(`[auth] rejected a tunnel from ${req.socket.remoteAddress}`)
        state = 'rejected'
        rejectTimer = setTimeout(() => close(CLOSE_UNAUTHORIZED, 'unauthorized'), BAD_TOKEN_CLOSE_DELAY_MS)
        return
      }
      streamAuthed.set(ws, auth.entry.hash)
      state = 'connecting'
      // Client bytes that come before TCP is up wait in the socket (and in `early`) until then
      ws.pause()
      void connectTo(target.port)
    }
    const onMessage = (raw: RawData, isBinary: boolean): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (state === 'hello') return onHello(raw, isBinary)
      if (state !== 'connecting') return
      if (!isBinary) return close(TUNNEL_CLOSE_BAD_REQUEST, 'binary frames only')
      const buf = rawBytes(raw)
      earlyBytes += buf.length
      if (earlyBytes > TUNNEL_HIGH_WATER) return close(1009, 'too much before the connection was up')
      early.push(buf)
    }
    ws.on('message', onMessage)
    ws.on('close', () => {
      state = 'closed'
      clearTimeout(helloTimer)
      clearTimeout(rejectTimer)
      stopHeartbeat()
      clearTimeout(revokeTimers.get(ws))
      revokeTimers.delete(ws)
      streamAuthed.delete(ws)
      early.length = 0
    })
    ws.on('error', () => {})
  }

  /**
   * Every upgrade, from either listener: a built-in plugin's stream path to its stream, anything
   * else (any path, as before) to the main socket. `track`: the phone listener's note of its sockets.
   */
  const routeUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, track?: (ws: WebSocket) => void): void => {
    // An unparsable target goes to the main socket, as every upgrade did before plugin streams.
    const url = requestUrl(req)
    if (url?.pathname === TUNNEL_PATH) {
      // Desktop windows only: never through the phone listener (only it passes `track`, and marks its requests)
      if (track || phoneRequests.has(req)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return
      }
      tunnelWss.handleUpgrade(req, socket, head, (ws) => acceptTunnel(ws, req, url))
      return
    }
    const handler = url ? plugins?.stream(url.pathname) : undefined
    if (url && handler) {
      streamWss.handleUpgrade(req, socket, head, (ws) => {
        track?.(ws)
        acceptStream(ws, req, url, handler)
      })
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      track?.(ws)
      wss.emit('connection', ws, req)
    })
  }
  httpServer.on('upgrade', (req, socket, head) => routeUpgrade(req, socket, head))
  const listenForPhones = (host: string, port: number): Promise<{ close(): void }> =>
    new Promise((resolve, reject) => {
      const server = createServer((_req, res) => {
        res.writeHead(426, { 'content-type': 'text/plain' })
        res.end('trek-server: WebSocket only\n')
      })
      // Reachable from the tailnet (the main listener is loopback only): a bound on what it holds open.
      server.maxConnections = 64
      const sockets = new Set<Socket>()
      /** The WebSockets that came in through this server */
      const webSockets = new Set<WebSocket>()
      server.on('connection', (socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
      })
      const track = (ws: WebSocket): void => {
        webSockets.add(ws)
        ws.on('close', () => webSockets.delete(ws))
      }
      server.on('upgrade', (req, socket, head) => {
        phoneRequests.add(req)
        routeUpgrade(req, socket, head, track)
      })
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        server.on('error', (err) => console.warn(`[phone] the listener on ${host}:${port}: ${err.message}`))
        resolve({
          // Its phones are told (1001) rather than cut off: the close frame is written, then each
          // socket ends once what is pending on it has gone out.
          close: () => {
            server.close()
            for (const ws of webSockets) if (ws.readyState === WebSocket.OPEN) ws.close(1001, 'phone access is off')
            for (const socket of sockets) socket.destroySoon()
          }
        })
      })
    })
  let phoneAccess: PhoneAccessControl | undefined
  let phoneListener: PhoneListener | undefined
  let followPhoneConfig: (() => void) | undefined
  if (options.local && options.phoneAccess) {
    let lastSent = ''
    /** Tells the app's own connections, when what they would be told has changed. */
    const notify = (): void => {
      if (!phoneAccess) return
      const status = phoneAccess.status()
      const text = JSON.stringify(status)
      if (text === lastSent) return
      lastSent = text
      for (const ws of localSockets) sendFrame(ws, { type: 'event', event: 'phoneAccess.changed', payload: status })
    }
    const describe = (s: PhoneListenerState): string =>
      s.state === 'listening'
        ? `listening for phones on ${s.address}:${s.port}`
        : s.state === 'no-tailscale'
          ? 'phone access is on, but this machine has no Tailscale address yet'
          : s.state === 'port-in-use'
            ? 'phone access is on, but its port is in use'
            : s.state === 'error'
              ? `phone access is on, but the listener failed: ${s.error}`
              : 'phone access is off'
    const listener = new PhoneListener({
      address: options.phoneAccess.address,
      listen: listenForPhones,
      onChange: (s) => {
        console.log(`[phone] ${describe(s)}`)
        notify()
      },
      recheckMs: options.phoneAccess.recheckMs
    })
    phoneListener = listener
    phoneAccess = createPhoneAccess(store, listener)
    // The config as it is now, and after every change (the setting, a phone paired or revoked).
    followPhoneConfig = () => {
      const cfg = phoneAccessOf(store.config)
      void listener
        .want(cfg.enabled, cfg.port)
        .then(notify)
        .catch((err) => console.warn('[phone] could not announce phone access:', err))
    }
    store.on('change', followPhoneConfig)
    followPhoneConfig()
  }

  wss.on('connection', (ws, req) => {
    /** Set once hello is accepted. */
    let protocolVersion: number | undefined
    /** Set when hello is rejected: every later frame is ignored until the delayed close. */
    let rejected = false
    /** The token this connection signed in with (a web session's, for a browser): `pairing.create` records it as pairedBy */
    let callerTokenName = ''
    /** The kind of client this is, known once hello is accepted: what its `ui.report`s are recorded as */
    let clientKind: UiClientKind = 'desktop'
    let rejectTimer: NodeJS.Timeout | undefined
    /** This connection came in through the phone listener */
    const viaPhoneListener = phoneRequests.has(req)
    /** This connection as a receiver of v2 pty events */
    const terminal: TerminalSink = {
      send: (event, payload) => sendFrame(ws, { type: 'event', event, payload }),
      bufferedAmount: () => ws.bufferedAmount
    }
    /** This connection, for the docker.log and env.log of the requests it sends (dropping log chunks while it is congested) */
    const events = createEventSink(
      (event, payload) => sendFrame(ws, { type: 'event', event, payload }),
      () => ws.bufferedAmount
    )
    /** This connection's id for plugins' host.emitTo (plugins E1): opaque, never sent to anyone */
    const caller = randomUUID()
    /** This connection, for any event, never dropped: a bridged tool call to home (worker servers 2a) */
    const sendEvent = (event: string, payload: unknown): boolean => sendFrame(ws, { type: 'event', event, payload })
    let disconnectCaller: (() => void) | undefined
    const subscriber: Subscriber = {
      send(topic, rev, ops) {
        sendFrame(ws, { type: 'event', event: 'state.patch', payload: { topic, rev, ops } })
      },
      ended(topic, reason) {
        sendFrame(ws, { type: 'event', event: 'topic.ended', payload: { topic, reason } })
      },
      // A spoken summary to a connection that has fallen behind is dropped: it would play late.
      event(_event, _payload, frame) {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > SINK_HIGH_WATER) return false
        ws.send(frame())
        return true
      }
    }

    const headerToken = bearerToken(req.headers.authorization)
    // A browser signed in to the web client: its session cookie, sent by the page itself (the
    // Origin is this host, checked again here); it stands in for a token at hello.
    const webSession =
      web && sameOrigin(req.headers.origin, req.headers.host)
        ? web.sessions.lookup(parseCookies(req.headers.cookie).get(SESSION_COOKIE), Date.now())
        : undefined

    const helloTimer = setTimeout(() => {
      if (protocolVersion === undefined) ws.close(CLOSE_HELLO_TIMEOUT, 'no hello')
    }, HELLO_TIMEOUT_MS)

    const stopHeartbeat = startHeartbeat(ws, () => {
      // A phone that answers is awake: what it was sent so far reached it.
      const phoneToken = connectedTokens.get(ws)
      if (phoneToken !== undefined) pusher?.heardFrom(phoneToken)
      // An open page is its session's use (noted at most once a minute).
      webSignIns?.used(ws, Date.now())
    })

    const respond = (id: number, outcome: Outcome, rev?: TopicRev): void => {
      if (outcome.ok) {
        sendFrame(ws, rev ? { type: 'res', id, ok: true, result: outcome.result, rev } : { type: 'res', id, ok: true, result: outcome.result })
      } else {
        sendFrame(ws, { type: 'res', id, ok: false, error: outcome.error })
      }
    }
    const internalError = (err: unknown): void => {
      console.error('[ws] error handling a frame:', err)
      if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'internal error')
    }

    const onMessage = (raw: RawData, isBinary: boolean): void => {
      // A rejected hello, a revoked token or any close() we started: stop reading.
      if (rejected || ws.readyState !== WebSocket.OPEN) return
      if (isBinary) {
        ws.close(1003, 'text frames only')
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.toString())
      } catch {
        ws.close(1002, 'invalid JSON')
        return
      }
      if (!isRecord(parsed) || typeof parsed.type !== 'string') {
        ws.close(1002, 'invalid frame')
        return
      }
      const frame = parsed

      if (protocolVersion === undefined) {
        if (frame.type !== 'hello') {
          ws.close(CLOSE_HELLO_TIMEOUT, 'hello first')
          return
        }
        clearTimeout(helloTimer)
        if (
          typeof frame.protocolVersion !== 'number' ||
          (frame.token !== undefined && typeof frame.token !== 'string') ||
          (frame.pairingCode !== undefined && (typeof frame.pairingCode !== 'string' || frame.pairingCode.length > 64)) ||
          (frame.deviceName !== undefined && (typeof frame.deviceName !== 'string' || frame.deviceName.length > 200)) ||
          helloCapabilities(frame.capabilities) === null
        ) {
          ws.close(1002, 'invalid hello')
          return
        }
        // The version is checked before the token, on purpose: an older client (v1: the file
        // windows' desktop) is told to upgrade at once, whatever its token (a stale one included)
        // and without the bad-token delay, as the SDK reads it. The close sends nothing about
        // the server: no frame goes out before auth.
        if (!SUPPORTED_PROTOCOL_VERSIONS.includes(frame.protocolVersion)) {
          ws.close(CLOSE_UNSUPPORTED_VERSION, frame.protocolVersion < PROTOCOL_VERSION_V2 ? CLOSE_REASON_UPGRADE_CLIENT : 'unsupported protocol version')
          return
        }
        // A phone pairing (6a): a one-time code in place of a token. A good one mints the phone's
        // own named token, sent once in the welcome; a bad one closes like a bad token, with why.
        let paired: { token: string; name: string } | undefined
        if (typeof frame.pairingCode === 'string' && !frame.token && !headerToken) {
          const refuse = (reason: string): void => {
            console.warn(`[auth] pairing refused (${reason}) from ${req.socket.remoteAddress}`)
            rejected = true
            rejectTimer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, reason), BAD_TOKEN_CLOSE_DELAY_MS)
          }
          const address = req.socket.remoteAddress ?? ''
          const deviceName = typeof frame.deviceName === 'string' ? frame.deviceName : ''
          const outcome = redeemForPhone({ codes: pairing, limiter: pairingLimiter, store }, frame.pairingCode, deviceName, address, Date.now())
          if (!outcome.ok) {
            if (outcome.reason === 'unsaved') {
              console.error(`[auth] pairing from ${address}: the code was good (and is now spent) but the config could not be written: ${(outcome.error as Error)?.message ?? String(outcome.error)}`)
            }
            return refuse(PAIRING_CLOSE_REASON[outcome.reason])
          }
          paired = { token: outcome.token, name: outcome.name }
          console.log(`[auth] paired a phone as token "${outcome.name}" from ${address}${outcome.pairedBy ? ` (code from token "${outcome.pairedBy}")` : ''}`)
        }
        const auth = authenticateHello(
          { pairedToken: paired?.token, frameToken: frame.token as string | undefined, headerToken, webSession, viaPhoneListener },
          authDeps
        )
        if (!auth.ok) {
          console.warn(`[auth] rejected connection from ${req.socket.remoteAddress}${auth.localTokenOnPhoneListener ? ' (the local token, on the phone listener)' : ''}`)
          rejected = true
          rejectTimer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, 'unauthorized'), BAD_TOKEN_CLOSE_DELAY_MS)
          return
        }
        const entry = auth.entry
        const token = auth.token
        protocolVersion = frame.protocolVersion
        // F1: set before the first subscribe (none is read before auth)
        subscriber.view = connectionView(helloCapabilities(frame.capabilities) ?? [])
        authed.set(ws, entry.hash)
        disconnectCaller = plugins?.connect(caller, (event, payload) => events.send(event, payload))
        if (frame.client === PHONE_CLIENT) {
          connectedTokens.set(ws, entry.name)
          pusher?.heardFrom(entry.name)
        }
        callerTokenName = entry.name
        if (entry.name === LOCAL_TOKEN_NAME) localSockets.add(ws)
        const viaWeb = !token && webSession !== undefined
        if (viaWeb) webSignIns?.add(ws, webSession.key, Date.now())
        clientKind = frame.client === PHONE_CLIENT ? 'phone' : viaWeb ? 'web' : 'desktop'
        console.log(
          `[auth] ${String(frame.client)}/${String(frame.clientVersion)} (token "${entry.name}"${viaWeb ? ', web sign-in' : ''}, protocol ${protocolVersion}) ` +
            `connected from ${req.socket.remoteAddress}`
        )
        sendFrame(ws, {
          type: 'welcome',
          protocolVersion: PROTOCOL_VERSION_V2,
          daemonVersion,
          serverId: store.config.serverId ?? '',
          serverName: store.config.name ?? '',
          capabilities: welcomeCapabilities(trek.mcp !== undefined, options.local === true, prWatch?.available() === true, plugins?.legacyCapabilities(), undefined, updateService !== undefined, installedPlugins !== undefined && remoteInstall(), phoneAccess !== undefined, plugins !== undefined && plugins.allPrProviders().length > 0),
          ...platformInfo,
          labels: labels.current(),
          ...(plugins ? { plugins: pluginPresence() } : {}),
          ...(paired ? { pairedToken: paired.token, pairedTokenName: paired.name } : {})
        })
        return
      }

      if (!authed.has(ws)) return
      const phoneToken = connectedTokens.get(ws)
      if (phoneToken !== undefined) pusher?.heardFrom(phoneToken)
      if (frame.type !== 'req') return
      if (typeof frame.id !== 'number' || typeof frame.method !== 'string') {
        ws.close(1002, 'invalid request')
        return
      }
      const id = frame.id
      webSignIns?.used(ws, Date.now())
      // Worker servers: a call naming a worker's worktree, session or pty is answered by the hub
      // (forwarded, or refused); undefined, synchronously, for home's own. Workflow steps route through
      // routeInternal (above), the same path without a pty relay; MCP tools get it as ToolDeps.route.
      const routed = workers ? workers.route(frame.method, frame.params, terminal) : createWithoutHub(frame.method, frame.params, labels.current(), labels.ready)
      const outcome = routed ?? dispatchV2(frame.method, frame.params, {
        store,
        hub,
        subscriber,
        projects,
        poller,
        sessions,
        terminal,
        events,
        caller,
        sendEvent,
        toolBridges,
        execs,
        labels,
        machine: options.machine,
        integrations: options.integrations ?? agentIntegrations(agents),
        integrationsChanged,
        prWatch,
        automations,
        workflows,
        workflowRuns,
        workflowTriggers,
        workflowSchedule,
        ticketWatch,
        ticketSearch,
        activity,
        promoteRequests,
        promoteRecoveryDir: options.promoteRecoveryDir,
        selections,
        toolCatalog,
        clientKind,
        pairing,
        phoneAccess,
        tokenName: callerTokenName,
        requestStop: options.local && options.onStopRequest ? requestStop : undefined,
        push: pushGrants ? { grants: pushGrants } : undefined,
        plugins,
        installed: installedPlugins ? { store: installedPlugins, remoteInstall, fetch: options.plugins?.fetch ?? fetch, runtime: installedRuntime } : undefined,
        history,
        update: updateService,
        workers,
        mcpAccess: access
          ? {
              revoke: (id) => {
                callers.delete(id)
                access.revoke(id)
              }
            }
          : undefined
      })
      const method = frame.method
      const params = frame.params
      // A success reports the rev its command left the topic at, read as it answers.
      // A routed call's rev is home's own topic's too: forward() republished before answering.
      const answer = (o: Outcome): void => {
        const out = homeCreateAnswer(method, params, routed !== undefined, o)
        respond(id, out, out.ok ? responseRev(method, params, hub) : undefined)
      }
      // Answer synchronous handlers in this tick: a sub.subscribe response
      // must reach the client before any patch for the topic it subscribed to.
      if (outcome instanceof Promise) outcome.then(answer).catch(internalError)
      else answer(outcome)
    }

    ws.on('message', (raw, isBinary) => {
      try {
        onMessage(raw, isBinary)
      } catch (err) {
        internalError(err)
      }
    })

    ws.on('close', () => {
      clearTimeout(helloTimer)
      clearTimeout(rejectTimer)
      clearTimeout(revokeTimers.get(ws))
      revokeTimers.delete(ws)
      stopHeartbeat()
      authed.delete(ws)
      disconnectCaller?.()
      // Bridged tool calls waiting on this connection fail; its worker projects wait for a new bind.
      toolBridges.drop(caller)
      // 2c-2a: commands home's link started over this connection stop with it
      execs.drop(caller)
      localSockets.delete(ws)
      const tokenName = connectedTokens.get(ws)
      connectedTokens.delete(ws)
      // Its last connection gone: what it was shown while connected and is still open is pushed now.
      if (tokenName !== undefined && pusher && ![...connectedTokens.values()].includes(tokenName)) pusher.tokenDisconnected(tokenName)
      webSignIns?.delete(ws)
      hub.unsubscribeAll(subscriber)
      // A promote_to_primary request this window claimed but had not started fails.
      promoteRequests.forget(subscriber)
      selections.forget(subscriber)
      // PTYs keep running — the client reattaches on its next connection.
      sessions.terminals.detachAll(terminal)
      // Worker ptys it held through home: the last client of one detaches home on the worker.
      workers?.dropSink(terminal)
    })
  })

  // The welcome's OS fields: clients show Windows paths and set xterm up for ConPTY (W1).
  const build = process.platform === 'win32' ? windowsBuildNumber(release()) : undefined
  const platformInfo = { platform: process.platform, ...(build !== undefined ? { windowsBuild: build } : {}) }
  let stopped = false
  // After this tick, so the response goes out before the shutdown closes the sockets.
  const requestStop = (): void => {
    const stop = options.onStopRequest
    if (stop) setImmediate(stop)
  }
  const callers = new Map<string, ToolCall>()
  const trek: TrekServer = {
    httpServer,
    hub,
    projects,
    poller,
    sessions,
    // The first PR provider sign-in check too, so the local server's first welcome lists `prWatch` if it has it.
    ready: prWatch ? prWatch.ready : Promise.resolve(),
    shutdown: (reason, detail) => shutdown(reason, detail)
  }
  if (access) {
    const caller = createToolCaller({ store, hub, projects, poller, sessions, machine: options.machine, prWatch, promoteRequests, plugins, history, automations, workflows, workflowRuns, selections, activity, homeLabels: () => labels.current(), merged: combined, route: routeInternal })
    const callerFor = (projectId: string): ToolCall => {
      let call = callers.get(projectId)
      if (!call) callers.set(projectId, (call = caller(projectId)))
      return call
    }
    const bridgedContext = (projectId: string): BridgedContext | undefined => {
      let workerOf
      try {
        workerOf = projects.require(projectId).workerOf
      } catch {
        return undefined
      }
      return workerOf ? toolBridges.context(projectId, { bridged: workerOf.bridged === true }) : undefined
    }
    // Worker servers 2a: agents on this project's workers use home's tools (core + the project's plugins).
    // Without MCP (no access) none is set: workers get no tool list, and a call answers NOT_FOUND.
    workers?.setToolRunner((projectId, tool, args, signal, from) => mcpContext(projectId, callerFor(projectId), plugins, trekTools).call(tool, args, signal, from))
    workers?.setToolList((projectId) => {
      const context = mcpContext(projectId, callerFor(projectId), plugins, trekTools)
      return { tools: context.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), instructions: context.instructions }
    })
    const prWatchReady = trek.ready
    const mcpUp = startMcpListener({
      access,
      serverVersion: daemonVersion,
      // A worker project bound by a home that sent its tools: its agents use home's (worker servers 2a).
      contextFor: (projectId) => bridgedContext(projectId) ?? mcpContext(projectId, callerFor(projectId), plugins, trekTools)
    }).then(
      (listener) => {
        if (stopped) {
          void listener.close()
          return
        }
        trek.mcp = listener
        console.log(`[mcp] trek-dev MCP listening on http://127.0.0.1:${listener.port}/mcp`)
      },
      (err: unknown) => console.warn(`[mcp] disabled: the listener did not start: ${(err as Error).message}`)
    )
    trek.ready = Promise.all([prWatchReady, mcpUp]).then(() => undefined)
    void mcpUp.then(() => {
      if (!stopped) {
        automations.start()
        workflows?.recover()
        workflowSchedule?.start()
        ticketWatch?.start()
        ticketSearch?.start()
      }
    })
  } else {
    automations.start()
    workflows?.recover()
    workflowSchedule?.start()
    ticketWatch?.start()
    ticketSearch?.start()
  }

  const shutdown = (reason: string, detail?: { version?: string }): Promise<void> => {
    stopped = true
    stopSweep()
    void trek.mcp?.close()
    trek.mcp = undefined
    poller.stop()
    prWatch?.stop()
    automations.stop()
    // The schedule and the ticket watches first: a tick after the engine stops would only record refusals
    workflowSchedule?.stop()
    ticketWatch?.stop()
    ticketSearch?.stop()
    workflows?.stop()
    // Shell steps' commands end with the server, not after it
    workflowEnv?.stopAll()
    execs.stopAll()
    promoteRequests.stop()
    pusher?.stop()
    workers?.closeAll()
    sessions.stopAll()
    installedRuntime?.dispose()
    const pluginsStopped = plugins?.dispose()
    installedPlugins?.dispose()
    // A move's staged histories (5d) are only of use to the connection that was sending them.
    const cleared = moveTransfers.clear().catch(() => {})
    store.off('change', onConfigChange)
    if (followPhoneConfig) store.off('change', followPhoneConfig)
    serverState.stop()
    projectsSetup.store.off('health', serverState.refresh)
    const payload = { reason, ...(detail?.version !== undefined ? { version: detail.version } : {}) }
    for (const ws of wss.clients) {
      // Only a signed-in connection is told why (and which version): nothing about the server goes out before auth.
      if (authed.has(ws)) sendFrame(ws, { type: 'event', event: 'daemon.shutdown', payload })
      ws.close(1001, 'server shutting down')
    }
    for (const ws of streamWss.clients) ws.close(1001, 'server shutting down')
    for (const ws of tunnelWss.clients) {
      // A paused tunnel (backpressure) would not read the close handshake's answer
      ws.resume()
      ws.close(1001, 'server shutting down')
    }
    // After the loop above, so a phone gets the same frames as everyone else before its listener ends.
    phoneListener?.stop()
    wss.close()
    streamWss.close()
    tunnelWss.close()
    httpServer.close()
    return Promise.all([cleared, pluginsStopped]).then(() => undefined)
  }

  return trek
}

/**
 * Pings the socket every HEARTBEAT_INTERVAL_MS (or `intervalMs`) and terminates it after more than two pings go
 * unanswered; `onPong` hears each answer. `quietWhilePaused`: no pings, and no count, while the socket is paused.
 * Returns the stop, for the socket's close.
 */
function startHeartbeat(ws: WebSocket, onPong?: () => void, { intervalMs = HEARTBEAT_INTERVAL_MS, quietWhilePaused = false } = {}): () => void {
  let missedPongs = 0
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return
    // `quietWhilePaused` (tunnels): a socket paused for backpressure reads no pongs; it is not dead. Counting starts
    // again once it reads.
    if (quietWhilePaused && ws.isPaused) {
      missedPongs = 0
      return
    }
    missedPongs += 1
    if (missedPongs > 2) {
      ws.terminate()
      return
    }
    ws.ping()
  }, intervalMs)
  ws.on('pong', () => {
    missedPongs = 0
    onPong?.()
  })
  return () => clearInterval(heartbeat)
}

/** A close a plugin may ask for: code 1000, 1001 or 3000-4999 (or none), reason at most 123 bytes of UTF-8 */
function validStreamClose(code: number | undefined, reason: string | undefined): boolean {
  if (code !== undefined && code !== 1000 && code !== 1001 && !(Number.isInteger(code) && code >= 3000 && code <= 4999)) return false
  return reason === undefined || (typeof reason === 'string' && Buffer.byteLength(reason) <= 123)
}

/** The request's URL, or undefined for a target that doesn't parse (an absolute-form one with a bad port, say) */
function requestUrl(req: IncomingMessage): URL | undefined {
  try {
    return new URL(req.url ?? '/', 'http://x')
  } catch {
    return undefined
  }
}

/** True when the frame went out (the socket was open). */
function sendFrame(ws: WebSocket, frame: ServerFrameV2): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false
  ws.send(JSON.stringify(frame))
  return true
}

function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header)
  return match?.[1]
}
