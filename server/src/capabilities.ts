// The v2 welcome's capabilities (PROTOCOL.md, "Welcome").
import { CAPABILITY } from '../../src/shared/protocolV2.ts'

/**
 * What this server always has. `docker` and `stacks` say it serves those methods; whether the
 * machine has docker installed is each call's answer (TOOL_ERROR). (`env` is the env plugin's legacy
 * capability since plugins E2: listed after these while it is set up, so never on Windows.)
 * (`linear` and `voice` are the Linear and voice plugins' legacy capabilities since plugin system
 * phases 2 and 1, listed while they are registered.) `review` (5c-2): the Changes tab's sources and
 * draft line comments. `move` (5d): `move.*`, a worktree's
 * move to or from another server. `promote` (5e): `worktree.promote`, `worktree.demote`,
 * `promote.listen`, `promote.claim` and `promote.answer`, and promote_to_primary's
 * `promote.request` / `promote.settled`. `push` (6b): `push.setGrant`, `push.clearGrant` and
 * `push.status`, a phone's relay grant for background push. `automations`: `automation.*` and `Project.automations`. `workflows`: `workflow.*`, `workflowRun.*`,
 * `Project.workflows` and `Project.workflowRuns`. `workflowDecide` (W2a): workflows' Decide steps
 * (`decide.ask`, `workflow.decideStatus`, `StepRecord.decision`, `AgentInfo.decide`).
 * `workflowRequest` (W2b): Request decision steps (`decide.request`, `workflowRun.answer`,
 * `Project.pendingDecisions`, `workflowDecision` attention entries).
 * `workflowTriggers` (W3a): workflows' event triggers (`trigger.schedule`, `trigger.pr`, `trigger.task`,
 * `workflow.run`'s test event, `workflow.resolveMissed`, `task.start`'s `workflowId`).
 * `workflowWrites` (W3b): workflows' writes (`action.setTicketStatus`, `action.commentOnPr`,
 * `workflow.ticketStatuses`, the PR trigger's `approved` / `changesRequested`, the `ticket.status` and
 * `pr.comment` history kinds).
 * `workflowTicketTrigger` (W3c): the `trigger.ticket` node kind (the server's ticket watch), its runs'
 * `by: 'ticket'` and `trigger.from` / `to` / `byWorkflow`, and `workflow.run`'s ticket test event.
 * `workflowData` (W5): workflows' ticket and PR fields beyond their ids, `StepRecord.reads`, the PR trigger's `opened` event.
 * `workflowTrekSteps` (W6a): the `action.quickButton`, `action.customTags` and `action.speak` node kinds, and Start
 * agent's `sessionTypeId` / `where`.
 * `workflowPrimary` (W6b): the `action.promote` and `action.returnFromPrimary` node kinds, the `primary` wait, a run's
 * `primary` and `notes`.
 * `workflowAgents` (W7a): the `action.startAgents` node kind, the `sessions` wait, `agent` on Send prompt and Run quick
 * button.
 * `workflowFindings` (W7b): the MCP tool report_finding, `WorkflowRun.findings`, Start agent's and Start agents' `findings`
 * output, the `action.workFindings` node kind and `StepRecord.progress`.
 * `workflowExtras` (W7c): Run quick button into an open Global tab, the ticket trigger for any ticket (the server's search
 * watch), and `workflow.ticketSearchProviders`.
 * `workflowReviewLoops` (W8): Create worktree's `source` / `pr` and `created` / `pr` outputs, `steps.<id>.passes`, agent
 * waits that hold on an open decision, and the findings note.
 * `workflowReadTicket`: the `action.readTicket` node kind and ticket reads' url, branchName, pullRequests, prCount and pr.
 * `workflowTicketAssignee`: the `action.setTicketAssignee` node kind and the `ticket.assignee` history kind.
 * `workflowStepApproval`: Approve each step (settings.stepApproval, workflow.run's stepApproval, the gate wait).
 * `workflowRunHandling`: pause/resume a run, Mark complete / Fail / Retry its current step, Run from here (PROTOCOL.md "Handling a run").
 * `workflowSessionReuse`: Start agent / Start agents' reuse and reusePrompt, and the `action.closeSessions` node kind.
 * `automationWorkflows`: automations that run a Run by hand workflow (`Automation.workflow`, `AutomationRun.workflowRunId`).
 * `workflowBoard`: the edit canvas's notes and frames (`Workflow.notes` / `frames`, kept by `workflow.save`).
 * `workflowSubruns`: Run workflow steps (`action.runWorkflow`, the `run` wait, `WorkflowRun.startedByRun`, `trigger.by` `workflow`). A
 * client without it doesn't offer the step.
 * `stackLimit`: `stack.usage`, the maxRunningStacks setting and Start stack / Stop stack (off on Windows, as `stacks`).
 * `tasks`: `task.*`, `Project.tasks` and the `tasksEnabled` setting.
 * `portForward`: `tunnel.ports` and the `/_tunnel` socket route (kept on Windows: compose ports). `history`: `history.list` and the
 * `history.added` event, the worktree history. `projectHistory` (All History): `history.list`'s
 * project feed (no branch, or `scope: 'feed'`), and automation, task and session entries. `ui`: `ui.report` and the `ui.focus` event, what
 * each client shows, for the MCP tools get_selected_worktree and focus_session. `mcpTools`:
 * `mcpTools.list`, the tools a session can call (Trek's and the other configured MCP servers').
 * `worktreeTeardown` (plugins E1): the server tears a worktree's dev stack, VM and plugins' parts
 * down itself, as the client chooses. `agentInfo` (plugins A1b): `server.agents`' per-agent facts
 * and `agents.models`. `listDirs`: `server.listDirs`, the folders inside a path (Add repository's folder browser). `agentUsage` (AI usage page): `agents.usage`. `worker` (worker servers): `server.load`, `server.mintWorkerToken`, `worker.bind`, `project.attachWorker` / `detachWorker` / `reattachWorker` / `setWorker`, `worktree.create`'s `server`, and `Worktree.server` rows. `workerTools` (worker servers 2a): `worker.bind`'s
 * `homeTools` / `homeInstructions`, the `worker.toolCall` event and `worker.toolResult`: a worker's agents use home's MCP tools.
 * `serverLabels` (server labels L): see CAPABILITY.serverLabels.
 * `sessionRequestDecision` and `workerWorkflows` (worker servers 2c-1): see CAPABILITY. `worktreeExec` and `prRefCreate` (2c-2a): see CAPABILITY. `workerStacks` and `workerPromote` (2c-2b): see CAPABILITY.
 */
export const STATIC_CAPABILITIES: readonly string[] = [
  CAPABILITY.topicEnd,
  CAPABILITY.decisions,
  CAPABILITY.dequeue,
  CAPABILITY.agents,
  CAPABILITY.docker,
  CAPABILITY.stacks,
  CAPABILITY.skills,
  CAPABILITY.review,
  CAPABILITY.move,
  CAPABILITY.promote,
  CAPABILITY.push,
  CAPABILITY.automations,
  CAPABILITY.workflows,
  CAPABILITY.workflowDecide,
  CAPABILITY.workflowRequest,
  CAPABILITY.workflowTriggers,
  CAPABILITY.workflowWrites,
  CAPABILITY.workflowTicketTrigger,
  CAPABILITY.workflowData,
  CAPABILITY.workflowTrekSteps,
  CAPABILITY.workflowPrimary,
  CAPABILITY.workflowAgents,
  CAPABILITY.workflowFindings,
  CAPABILITY.workflowExtras,
  CAPABILITY.workflowReviewLoops,
  CAPABILITY.workflowReadTicket,
  CAPABILITY.workflowStepApproval,
  CAPABILITY.workflowRunHandling,
  CAPABILITY.workflowSessionReuse,
  CAPABILITY.automationWorkflows,
  CAPABILITY.workflowBoard,
  CAPABILITY.workflowTicketAssignee,
  CAPABILITY.workflowSubruns,
  CAPABILITY.stackLimit,
  CAPABILITY.portForward,
  CAPABILITY.tasks,
  CAPABILITY.history,
  CAPABILITY.projectHistory,
  CAPABILITY.ui,
  CAPABILITY.mcpTools,
  CAPABILITY.worktreeTeardown,
  CAPABILITY.agentInfo,
  CAPABILITY.listDirs,
  CAPABILITY.agentUsage,
  CAPABILITY.worker,
  CAPABILITY.workerTools,
  CAPABILITY.serverLabels,
  CAPABILITY.sessionRequestDecision,
  CAPABILITY.workerWorkflows,
  CAPABILITY.worktreeExec,
  CAPABILITY.prRefCreate,
  CAPABILITY.workerStacks,
  CAPABILITY.workerPromote
]

/**
 * `mcp` while the MCP listener is up, then the features this server always has, then `pairing`
 * (6a: `pairing.create`, and a phone's `pairingCode` at hello), then `prWatch` while a PR provider's sign-in
 * check passes on its machine (5c-1), then on the local server `phoneAccess` (its listener for phones, when
 * it has one to offer) and `local`. `plugins`: the registered plugins' legacy capabilities
 * (`voice`), listed after the static ones, for clients older than plugins. `update` (after
 * `pairing`) on a server that can update itself (never the local one).
 * `pluginInstall` (after `update`): the server takes `plugins.install` and `plugins.remove` from a client.
 * `prResolve` (after `pluginInstall`): a PR provider is registered, so `pr.resolve` and
 * `worktree.create`'s `prUrl` work (plugins P3); signed in or not.
 */
export function welcomeCapabilities(
  mcp: boolean,
  local = false,
  prWatch = false,
  plugins: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  update = false,
  pluginInstall = false,
  phoneAccess = false,
  prResolve = false
): string[] {
  // Windows (W1): no dev stacks yet (machineHandlersFor). The env plugin isn't set up there (its platforms), so it lists no env.
  const windowsOff: readonly string[] = platform === 'win32' ? [CAPABILITY.stacks, CAPABILITY.stackLimit] : []
  return [
    ...(mcp ? [CAPABILITY.mcp] : []),
    ...STATIC_CAPABILITIES.filter((c) => !windowsOff.includes(c)),
    ...plugins.filter((c) => !STATIC_CAPABILITIES.includes(c)),
    CAPABILITY.pairing,
    ...(update && !local ? [CAPABILITY.update] : []),
    ...(pluginInstall ? [CAPABILITY.pluginInstall] : []),
    ...(prResolve ? [CAPABILITY.prResolve] : []),
    ...(prWatch ? [CAPABILITY.prWatch] : []),
    ...(local && phoneAccess ? [CAPABILITY.phoneAccess] : []),
    ...(local ? [CAPABILITY.local] : [])
  ]
}
