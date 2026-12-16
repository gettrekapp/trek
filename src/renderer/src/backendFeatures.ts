// What a window's backend can do beyond the common core (sessions, git, branch
// data). The UI hides a feature its backend lacks. Pure: imported by tests.

export type FeatureName =
  | 'docker'
  | 'stacks'
  | 'bot'
  | 'skills'
  | 'prWatch'
  | 'review'
  | 'moveWorktree'
  | 'reveal'
  | 'openInEditor'
  | 'promote'
  | 'ui'
  | 'automations'
  | 'tasks'
  | 'workflows'
  | 'workflowDecide'
  | 'workflowRequest'
  | 'workflowTriggers'
  | 'workflowWrites'
  | 'workflowTicketTrigger'
  | 'workflowData'
  | 'workflowTrekSteps'
  | 'workflowPrimary'
  | 'workflowAgents'
  | 'workflowFindings'
  | 'workflowExtras'
  | 'workflowReviewLoops'
  | 'workflowReadTicket'
  | 'workflowStepApproval'
  | 'workflowSessionReuse'
  | 'automationWorkflows'
  | 'workflowBoard'
  | 'workflowTicketAssignee'
  | 'workflowSubruns'
  | 'workflowRunHandling'
  | 'stackLimit'
  | 'portForward'
  | 'history'
  | 'projectHistory'
  | 'mcpTools'
  | 'settingsEdit'
  | 'globalPanel'
  | 'prResolve'
  | 'agentUsage'
  | 'worker'
  | 'serverLabels'
  | 'workerWorkflows'

export type BackendFeatures = Readonly<Record<FeatureName, boolean>>

export const FEATURE_NAMES: readonly FeatureName[] = [
  'docker',
  'stacks',
  'bot',
  'skills',
  'prWatch',
  'review',
  'moveWorktree',
  'reveal',
  'openInEditor',
  'promote',
  'ui',
  'automations',
  'tasks',
  'workflows',
  'workflowDecide',
  'workflowRequest',
  'workflowTriggers',
  'workflowWrites',
  'workflowTicketTrigger',
  'workflowData',
  'workflowTrekSteps',
  'workflowPrimary',
  'workflowAgents',
  'workflowFindings',
  'workflowExtras',
  'workflowReviewLoops',
  'workflowReadTicket',
  'workflowStepApproval',
  'workflowSessionReuse',
  'automationWorkflows',
  'workflowBoard',
  'workflowTicketAssignee',
  'workflowSubruns',
  'workflowRunHandling',
  'stackLimit',
  'portForward',
  'history',
  'projectHistory',
  'mcpTools',
  'settingsEdit',
  'globalPanel',
  'prResolve',
  'agentUsage',
  'worker',
  'serverLabels',
  'workerWorkflows'
]

/** An empty window: no project, so nothing to do. */
export const NO_FEATURES: BackendFeatures = Object.fromEntries(FEATURE_NAMES.map((name) => [name, false])) as Record<FeatureName, boolean>

/**
 * A server window (3c-2, 4c, 5a). The ceiling: the v2 backend's features are
 * these AND what `v2Features` asks of the server's welcome and the window's entry.
 * - Off: the bot, which protocol v2 has no command for.
 * - Moving a worktree to another server (5d) needs `move` on this server (the target's is
 *   checked when it is picked).
 * - Promote to primary and "Promote branch to worktree" (5e) need `promote`.
 * - Telling the server what the window shows, and showing a session it asks for (`ui.report`,
 *   `ui.focus`), need `ui`: nothing is sent to an older server.
 * - Automations need `automations`: an older server has no `automation.*`.
 * - Tasks need `tasks`: an older server has no `task.*`.
 * - Workflows need `workflows`: an older server has no `workflow.*`, and its history feed no `workflow` type.
 * - Decide steps need `workflowDecide`: an older server refuses a `decide.ask` node.
 * - Request decision steps need `workflowRequest`: an older server refuses a `decide.request` node and has no `workflowRun.answer`.
 * - Event triggers (schedule, PR event, task started), a hand run's test event, the missed-runs answer for a workflow and Start with workflow on a task need `workflowTriggers`: an older server refuses those trigger kinds and has none of the rest.
 * - Set ticket status and Comment on PR steps, the PR trigger's Approved / Changes requested events and the status list need `workflowWrites`: an older server refuses those kinds and events and has no `workflow.ticketStatuses`.
 * - The Ticket status changed trigger needs `workflowTicketTrigger`: an older server refuses a `trigger.ticket` node and its test event.
 * - The PR trigger's Opened event needs `workflowData` (W5): an older server refuses it.
 * - Run quick button, Custom tags and Speak steps, and Start agent's session type and location, need
 *   `workflowTrekSteps` (W6a): an older server refuses those kinds.
 * - Promote and Return from primary need `workflowPrimary` (W6b): an older server refuses those kinds.
 * - Start agents, and picking one of its agents in a later step, need `workflowAgents` (W7a): an older server refuses the kind.
 * - Work through findings needs `workflowFindings` (W7b): an older server refuses the kind and has no findings.
 * - Read ticket needs `workflowReadTicket`: an older server refuses the kind.
 * - Run handling (Pause/Resume, a step's Mark complete / Retry / Fail, Run from here) needs `workflowRunHandling`: an older
 *   server has no `workflowRun.pause` and the rest.
 * - Reuse on Start agent / Start agents and the Close sessions step need `workflowSessionReuse`: an older server refuses the kind and ignores the fields.
 * - The edit canvas's notes and frames need `workflowBoard`: an older server drops them on save, so the canvas
 *   offers none and its saves send none.
 * - Set ticket assignee needs `workflowTicketAssignee` (and `workflowWrites`): an older server refuses the kind.
 * - workflowExtras: a quick button into an open Global tab and the ticket trigger for any ticket (W7c): an older server
 *   refuses `where: 'globalTab'` and `scope: 'any'`, and has no `workflow.ticketSearchProviders`.
 * - The History tab needs `history`: an older server records nothing.
 * - The History page needs `projectHistory`: an older server keeps branch history only.
 * - The quick button editor's MCP tool list needs `mcpTools`: an older server has no `mcpTools.list`.
 * - The Settings Usage tab needs `agentUsage`: an older server has no `agents.usage`.
 * - Worker servers (Settings → Servers, the Server picker) need `worker`: an older server has no `project.attachWorker`.
 * - Server labels (the labels editor in Settings → Servers, Add worktree's Needs labels) need `serverLabels`: an older
 *   server has no `server.labels` and ignores `worktree.create`'s `requires`.
 * - Worker workflows (2c-1: Run workflow ▸ on worker rows, Create worktree's Server) need `workerWorkflows`
 * - Asking the server for a pull request's head branch (Add Worktree) needs `prResolve`: an older
 *   server has no `pr.resolve`, and the worktree falls back to `pr/<n>`.
 * - Settings are edited on the server (every v2 server has
 *   project.updateSettings, so no capability).
 * - Skills are the server's (5b), read on its disk: they need `skills`, on
 *   any server. (Voice and Linear are plugins since plugin system phases 1
 *   and 2: plugins/.)
 * - The pull request watch (5c-1) runs on the server's machine through its PR providers: it
 *   needs `prWatch`, which the server lists only while a provider's host is signed in there.
 * - The Changes tab's sources and line comments (5c-2) need `review`: an older server's
 *   `worktree.changes` knows only the branch against its base.
 * - The Global panel needs `mcp`.
 * - Docker and stacks run on the server's machine (5a): each needs its
 *   capability, on any server. The Colima environments are the `env` plugin's
 *   since plugins E3 (its presence, not a feature).
 * - The dev stack limit and the Start/Stop stack steps need `stackLimit`: an older server has no `stack.usage` and refuses the kinds.
 * - Reveal and Open in VS Code open things on this machine at the project's
 *   paths: only the Local server's paths are on this disk (`MACHINE_FEATURES`).
 */
export const V2_FEATURES: BackendFeatures = {
  docker: true,
  stacks: true,
  bot: false,
  skills: true,
  prWatch: true,
  review: true,
  moveWorktree: true,
  reveal: true,
  openInEditor: true,
  promote: true,
  ui: true,
  automations: true,
  tasks: true,
  workflows: true,
  workflowDecide: true,
  workflowRequest: true,
  workflowTriggers: true,
  workflowWrites: true,
  workflowTicketTrigger: true,
  workflowData: true,
  workflowTrekSteps: true,
  workflowPrimary: true,
  workflowAgents: true,
  workflowFindings: true,
  workflowExtras: true,
  workflowReviewLoops: true,
  workflowReadTicket: true,
  workflowStepApproval: true,
  workflowSessionReuse: true,
  automationWorkflows: true,
  workflowBoard: true,
  workflowTicketAssignee: true,
  workflowSubruns: true,
  workflowRunHandling: true,
  stackLimit: true,
  portForward: true,
  history: true,
  projectHistory: true,
  mcpTools: true,
  settingsEdit: true,
  globalPanel: true,
  prResolve: true,
  agentUsage: true,
  worker: true,
  serverLabels: true,
  workerWorkflows: true
}

/**
 * The welcome capability a v2 feature needs, if any. Global sessions drive the
 * worktree sessions through the server's MCP tools, so without `mcp` they
 * could not do their job. Docker and the stacks are the
 * server's own methods (5a), and the skills (5b): a server older
 * than them has none of them.
 */
const CAPABILITY_FOR: Partial<Record<FeatureName, string>> = {
  globalPanel: 'mcp',
  docker: 'docker',
  stacks: 'stacks',
  skills: 'skills',
  prWatch: 'prWatch',
  review: 'review',
  moveWorktree: 'move',
  promote: 'promote',
  ui: 'ui',
  automations: 'automations',
  tasks: 'tasks',
  workflows: 'workflows',
  workflowDecide: 'workflowDecide',
  workflowRequest: 'workflowRequest',
  workflowTriggers: 'workflowTriggers',
  workflowWrites: 'workflowWrites',
  workflowTicketTrigger: 'workflowTicketTrigger',
  workflowData: 'workflowData',
  workflowTrekSteps: 'workflowTrekSteps',
  workflowPrimary: 'workflowPrimary',
  workflowAgents: 'workflowAgents',
  workflowFindings: 'workflowFindings',
  workflowExtras: 'workflowExtras',
  workflowReviewLoops: 'workflowReviewLoops',
  workflowReadTicket: 'workflowReadTicket',
  workflowStepApproval: 'workflowStepApproval',
  workflowSessionReuse: 'workflowSessionReuse',
  automationWorkflows: 'automationWorkflows',
  workflowBoard: 'workflowBoard',
  workflowTicketAssignee: 'workflowTicketAssignee',
  workflowSubruns: 'workflowSubruns',
  workflowRunHandling: 'workflowRunHandling',
  stackLimit: 'stackLimit',
  portForward: 'portForward',
  history: 'history',
  projectHistory: 'projectHistory',
  mcpTools: 'mcpTools',
  prResolve: 'prResolve',
  agentUsage: 'agentUsage',
  worker: 'worker',
  serverLabels: 'serverLabels',
  workerWorkflows: 'workerWorkflows'
}

/**
 * The features that use the project's paths on this machine (Electron main
 * reads or opens them). A server window has them only on the Local entry (the
 * supervisor's own server, which main found by its pid and profile) when its
 * welcome says `local` too. Never by the capability alone: a saved entry can
 * reach another machine's Local server through a tunnel, still on 127.0.0.1,
 * and its paths are not here. Skills moved to the server in 5b.
 */
export const MACHINE_FEATURES: readonly FeatureName[] = ['reveal', 'openInEditor']

/** The `local` welcome capability (CAPABILITY.local in shared/protocolV2.ts). */
const LOCAL_CAPABILITY = 'local'

export interface V2FeatureOptions {
  /** The window's entry is the Local server's (`LOCAL_ENTRY_ID`) */
  localEntry?: boolean
}

const v2ByCapabilities = new Map<string, BackendFeatures>()

/**
 * A server window's features: `V2_FEATURES` AND the welcome's capabilities
 * (none before the first welcome), with the machine-local ones only on this
 * machine's Local server. The same inputs give the same object, so
 * `useFeatures` can hand it to React as a stable snapshot.
 */
export function v2Features(capabilities: readonly string[] | undefined, options: V2FeatureOptions = {}): BackendFeatures {
  const caps = [...new Set(capabilities ?? [])].sort()
  const machine = options.localEntry === true && caps.includes(LOCAL_CAPABILITY)
  const key = `${machine ? 'machine' : ''}\n${caps.join('\n')}`
  let features = v2ByCapabilities.get(key)
  if (!features) {
    const out = {} as Record<FeatureName, boolean>
    for (const name of FEATURE_NAMES) {
      const needs = CAPABILITY_FOR[name]
      out[name] =
        V2_FEATURES[name] &&
        (needs === undefined || caps.includes(needs)) &&
        (machine || !MACHINE_FEATURES.includes(name))
    }
    features = out
    v2ByCapabilities.set(key, features)
  }
  return features
}

/**
 * How a window shows the Global panel. A server that lost its MCP listener
 * cannot give new Global sessions the tools they need, but the ones it already
 * runs keep going: they are shown, with no way to start another, rather than
 * left running unseen (Notes for 3c-3 #7).
 */
export function globalPanelMode(features: BackendFeatures, globalTabs: number): 'full' | 'readOnly' | 'hidden' {
  if (features.globalPanel) return 'full'
  return globalTabs > 0 ? 'readOnly' : 'hidden'
}
