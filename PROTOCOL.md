# Trek Server Wire Protocol

trek-server speaks **protocol v2**: the server owns all project state (projects,
worktrees, sessions, their statuses and prompt queues); clients send domain commands
and keep a mirror of the topics they subscribe to. Any client (the desktop app, a
future mobile app) speaks it. Frame shapes: `src/shared/protocolV2.ts`; model:
`src/shared/model/`.

Protocol v1 (per-call `git.*`, `pty.spawn` and `claude.*` methods, which the desktop's
project file windows used) was retired in phase 4e, with those windows. A v1 `hello`
is closed with `4002` and the reason `UPGRADE_CLIENT`, whatever its token: the version
is checked before the token, so a stale one gets no bad-token delay, and no frame is
sent before the close. An old v1 Trek desktop does not stop on `4002`: it keeps
reconnecting with backoff, so it must be updated to talk to this server.

- **Transport:** WebSocket, JSON **text frames only** on the main socket (a built-in plugin's stream socket also sends binary frames to the client, see Handshake).
- **TLS:** the server itself binds loopback; a reverse proxy (Caddy) terminates
  `wss://`. Clients must use `wss://` for anything non-loopback.
- **Auth:** bearer token, either as an `Authorization: Bearer <token>` header on the
  upgrade request, or in the `hello` frame (for clients that cannot set headers).
  The web client's page signs in by cookie instead (below, "Web client").

## Handshake

1. Client connects and MUST send a `hello` frame within **5 seconds**:

   ```json
   { "type": "hello", "protocolVersion": 2, "token": "…", "client": "trek-desktop", "clientVersion": "0.1.0" }
   ```

   `token` may be omitted if it was sent via the `Authorization` header (an empty
   `token` falls back to it too, then, on a server with the web client, to the
   browser's session cookie: "Web client" below).

   A phone pairing (6a) sends a one-time `pairingCode` (and the phone's `deviceName`)
   with no token instead: see [Phone pairing](#phone-pairing).

   `capabilities` (optional): what the client can do that the server can't otherwise tell, an array of at most 64
   strings of at most 64 characters each (anything else closes `1002`, invalid hello). A server older than the field
   ignores it. Values:

   | Value | Meaning |
   |---|---|
   | `rowsById` | The client keys worktree rows by id, not by path, so it can show a worker's row at one of home's paths (since the same-path follow-up: the desktop's windows and main process, the phone, and home's links to its workers declare it). Without it the server sends that connection project and attention topics with those rows left out: see [Worker servers](#worker-servers), "Path-keyed clients" |

2. The server replies with `welcome` on success (below).

3. Failure closes the socket:

   | Close code | Meaning |
   |---|---|
   | `4001` | no `hello` within 5s, or another frame before it |
   | `4002` | unsupported `protocolVersion`; reason `UPGRADE_CLIENT` for an older client (v1) |
   | `4003` | bad token (closed after a short delay; no detail given), or a revoked one; a refused `pairingCode` says why in the reason |
   | `1002` | malformed JSON or frame |
   | `1003` | binary frame |
   | `1011` | internal error |

**Plugin stream sockets.** Upgrades are routed by path: `/<id>/<name>` of a stream a built-in
plugin serves (the `sim` plugin's `/sim/stream`) goes to that plugin; everything else, including a
URL that cannot be parsed, goes to the main socket. A stream socket takes the same `hello` (token,
`Authorization` header, web cookie; no pairing codes, and the Local server's token is refused on
the phone listener) and heartbeat, then the plugin sends text and binary frames as its README says,
with no events and no requests. Close codes, from the server: `4001` no `hello` in 5 s or a first frame
that is not one, `4002` unsupported `protocolVersion`, `1002` invalid JSON or `hello`, `1003` a binary
frame from the client, `4003` bad token (after 500 ms) or one revoked (or a web sign-out), `1011` the
plugin's stream failed to start or asked for an invalid close code, `1001` the server shutting down or
phone access turned off; any other code is the plugin's (`sim`: `4004`, `4005`).
A binary frame from a client is refused on both kinds of socket. A server without that stream (an older one, or one
where the plugin isn't available on its OS) routes the path to the main socket and answers the `hello` with a
`welcome`: a client that gets a `welcome` on a stream socket closes it and treats it as "no stream". So a plugin
stream's first text frame must never be `{"type":"welcome"…}`. A plugin stream's binary messages must also start
with a `u32be` flags word whose bit 0 is the keyframe flag: the desktop app's relay (which keeps the server token out
of the renderer) drops delta chunks under backpressure by it: once it has dropped one, it drops deltas until the
next keyframe. The relay itself reports, as close codes the page hears: `1006` for a socket that never opened (a
failed connect), `1012` when the app's server entry is removed or re-pointed, and `4101` "renderer not reading" when
it stopped a stream whose renderer had acked nothing for 30 s while 2 MiB or more waited; a client may reconnect
after any of these (with a back-off).

## Requests

```json
{ "type": "req", "id": 42, "method": "project.list", "params": {} }
```

Responses correlate by `id`:

```json
{ "type": "res", "id": 42, "ok": true, "result": [ … ] }
{ "type": "res", "id": 42, "ok": false, "error": { "code": "GIT_ERROR", "message": "…" } }
```

Error codes: `UNAUTHORIZED`, `BAD_REQUEST`, `NOT_FOUND`, `PATH_DENIED`, `GIT_ERROR`,
`PTY_NOT_FOUND`, `INTERNAL`, `UNSUPPORTED_VERSION`, `CONFLICT`, `NOT_A_REPO`, `IN_USE`,
`CAPACITY`, `CONGESTED`, `NO_MATCHING_SERVER` and `TOOL_ERROR`. `CAPACITY` means a server or project limit was reached
(`maxSessions`, the session records of a project, or the waits of an MCP tool); it is
retryable once something frees up. `TOOL_ERROR` means a docker, colima or stack.sh command on
the server's machine failed (see [Docker, environments and stacks](#docker-environments-and-stacks)),
or that `update.check` could not read or verify the release feed (see
[Updating the server](#updating-the-server)). A home server answers `NOT_CONNECTED` for a call to a
worker it cannot reach, and passes a worker call's `TIMEOUT` through (see [Worker servers](#worker-servers)).
`NO_MATCHING_SERVER` means no server could take a `worktree.create` with `requires`; `details.missing` says what each lacks (see [Server labels](#server-labels)).
An unknown method is `NOT_FOUND`.

Every path is realpath-resolved and must fall under a configured repo root or
worktree root; anything else is rejected with `PATH_DENIED`.

## Versioning

`protocolVersion` is a single integer. Additive changes (new methods, new optional
fields, new `welcome.capabilities`) do not bump it — clients must ignore unknown
fields and servers reply `NOT_FOUND` for unknown methods. Breaking changes bump the
version, and the server closes a client with a version it does not support (`4002`).

## Welcome

```json
{ "type": "welcome", "protocolVersion": 2, "daemonVersion": "0.2.0",
  "serverId": "6f1c…", "serverName": "build-box", "capabilities": ["mcp"], "platform": "linux",
  "plugins": [{ "id": "voice", "version": "1.0.0", "defaultEnabled": true }] }
```

`plugins` lists the server's plugins (see [Plugins](#plugins)); a server older than plugins sends none.
`labels` (`{detected, custom}`, capability `serverLabels`) is the server's labels (see [Server labels](#server-labels)); a server older than server labels sends none.
An installed plugin's entry (see [Installed plugins](#installed-plugins)) also carries `type`,
`name`, `description`, `contract` and `sha256` (a theme's bundle, or a feature plugin's client bundle);
a feature plugin's entry also has `serverSha256` and, with a client bundle, `clientSha256`, and always
`manifestSha256` (SHA-256 hex of `JSON.stringify` of its checked manifest as stored), which changes when only its manifest
does (same version and bundles): a client reloads the plugin when it changes.
Installed plugins come after the built-in ones.

`serverId` is a UUID generated on the server's first start and never changes.
Clients key everything they cache by it. `platform` is the server's OS (Node's
`process.platform`: `win32`, `darwin`, `linux`), and a Windows server adds
`windowsBuild` (its build number, `22631` for 10.0.22631); a server older than
Windows support sends neither. `repos` is gone; the project list
comes from the `server` topic.

`capabilities` names the features a client could not otherwise tell the server
has (a method or an event); a client hides or works around what is missing. A
new optional field needs no capability: its absence says enough.

| Capability | Meaning |
|---|---|
| `mcp` | The server's MCP listener is up, so its sessions get the trek-dev tools (see [MCP](#mcp-trek-dev-on-the-server)). Listed per connection, only while the listener is up |
| `topicEnd` | The server sends `topic.ended` before a topic stops (see Subscriptions) |
| `decisions` | Sessions carry `decision`, set by the MCP tool `request_decision`, and `session.dismissDecision` clears it (see Decisions) |
| `dequeue` | `session.dequeue` removes one queued prompt, compare-and-set (see Prompts) |
| `agents` | `server.agents` lists the agents the server can launch (see Sessions) |
| `listDirs` | `server.listDirs` lists the folders inside a path on the server's machine, for Add repository's folder browser (see the server repo registry below) |
| `agentInfo` | `server.agents` also says each agent's `glyph`, `plugin`, `capabilities`, `models`, `efforts`, `approvalModes`, `defaultApprovalMode`, `listsModels` and, with a `projectId`, `on`; `agents.models` lists an agent's models (see Sessions) |
| `agentUsage` | `agents.usage`: each agent's plan limits and tokens by model on the server's machine (see Sessions) |
| `docker` | `docker.list`, `docker.container` and `docker.compose` run docker on the server's machine, and `docker.log` streams compose's output (see [Docker, environments and stacks](#docker-environments-and-stacks)) |
| `env` | `env.*` run the worktrees' Colima environments on the server's machine, and `env.log` streams their output. Since plugins E2 they are the built-in `env` plugin's ("Colima environments", `plugins/colima`), with the same names, payloads and answers, and this is its legacy capability: listed while it is set up, so never on Windows, where `welcome.plugins` lists it `available: false` and `env.*` is no method (`NOT_FOUND`) |
| `stacks` | `stack.*` run the worktrees' `docker/stack/stack.sh` dev stacks on the server's machine |
| `stackLimit` | Dev stack slots (see [Workflows](#workflows), "Stack slots"): `stack.usage`, the `maxRunningStacks` project setting, the `action.startStack` and `action.stopStack` node kinds, the `stackSlot` wait (`WaitCondition`), `WorkflowRun.stacks` and `StepRecord.stackStartingAt`; the MCP tool `start_stack` is refused at the limit. Not listed on a Windows server (as `stacks`). A client without it shows no limit setting or usage and doesn't offer the two steps; a server without it refuses the kinds as unknown (`BAD_REQUEST`). A client without it that shows such a run lists its steps, but not its place in line or the stacks it stops |
| `linear` | The Linear plugin's legacy capability: listed while the plugin is registered, for clients older than plugins (see [Plugins](#plugins) and [the Linear plugin](plugins/linear/README.md)) |
| `voice` | The voice plugin's legacy capability: listed while the plugin is registered, for clients older than plugins (see [Plugins](#plugins) and [the voice plugin](plugins/voice/README.md)) |
| `skills` | `skills.list` lists a worktree's Claude Code skills and commands on the server's disk |
| `prWatch` | a PR provider is signed in on the server's machine (GitHub: gh), so `branch.setPrWatch` can turn a branch's pull request watch on (see [Pull request watch](#pull-request-watch)). Checked (GitHub: `gh auth status --hostname github.com`) when the server starts, every 10 minutes after that whether it is listed or not, and when a poll fails with what looks like a sign-in error (HTTP 401, not logged in); a poll failing any other way (the network, the host, one unreadable PR) leaves it as it is. The Local server announces itself only once the first check has answered (at most 3 s), so the app's first welcome has it; a remote server takes connections at once, so a welcome sent before the check answered lacks it and the change is pushed. A change is pushed to every authenticated connection as `integrations.changed` `{prWatch: true|false}`, and the client SDK applies it to `welcome.capabilities` |
| `review` | The Changes tab's review (see [Changes tab review](#changes-tab-review)): `worktree.changes` and `worktree.diff` take a `source`, `worktree.commits` lists the newest commits, and `review.*` keep a worktree's draft line comments and send them to one of its sessions as one queued prompt. A server without it ignores `source` and has only the branch against its base |
| `move` | A worktree can be moved to or from another server (see [Moving a worktree](#moving-a-worktree-between-servers)): `move.prepare`, `move.export`, `move.history` and `move.finish` on the source, `move.candidates`, `move.begin`, `move.upload`, `move.abort`, `move.receive` and `move.unreceive` on the target |
| `promote` | Promote to primary and its reverse (see [Promote to primary](#promote-to-primary)): `worktree.promote` and `worktree.demote`, each with `dryRun`, and the MCP tool `promote_to_primary`'s confirmation: `promote.request` to the windows that listen (`promote.listen`), `promote.claim` from the one that confirms (then its `worktree.promote {requestId}`) or `promote.answer` to decline, then `promote.settled` |
| `automations` | Per-project scheduled prompts (see [Automations](#automations)): `automation.save`, `automation.delete`, `automation.runNow`, `automation.resolveMissed`, and `Project.automations` |
| `tasks` | Per-project tasks (see [Tasks](#tasks)): `task.save`, `task.setCompleted`, `task.setArchived`, `task.delete`, `task.reorder`, `task.start`, `Project.tasks` and the `tasksEnabled` setting. Without it a client shows no Tasks page |
| `workflows` | Per-project no-code workflows (see [Workflows](#workflows)): `workflow.save`, `workflow.delete`, `workflow.run`, `workflowRun.list`, `workflowRun.get`, `workflowRun.cancel`, `Project.workflows` and `Project.workflowRuns` |
| `workflowDecide` | Workflows' Decide steps (see [Workflows](#workflows), "The Decide step"): the `decide.ask` node kind, `settings.decideProvider`, `StepRecord.decision`, `workflow.decideStatus`, and `decide` in `server.agents`' agent facts. A client without it offers no Decide step; a server without it refuses a `decide.ask` node as an unknown kind |
| `workflowRequest` | Workflows' Request decision steps (see [Workflows](#workflows), "The Request decision step"): the `decide.request` node kind, `workflowRun.answer`, `Project.pendingDecisions`, and `workflowDecision` entries on the `attention` topic. A client without it offers no Request decision step; a server without it refuses a `decide.request` node as an unknown kind |
| `workflowTriggers` | Workflows' event triggers (see [Workflows](#workflows), "Triggers"): the `trigger.schedule`, `trigger.pr` and `trigger.task` node kinds, `workflow.run`'s `trigger` (a test event), `workflow.resolveMissed`, `task.start`'s `workflowId`, and `Workflow.nextRunAt`, `lastTriggerProblem` and `missed`. A client without it offers only Run by hand; a server without it refuses the other trigger kinds as unknown |
| `workflowWrites` | Workflows' writes (see [Workflows](#workflows), "Writes"): the `action.setTicketStatus` and `action.commentOnPr` node kinds, `workflow.ticketStatuses`, the PR trigger's `approved` and `changesRequested` events, and the `ticket.status` and `pr.comment` history kinds. A client without it offers neither step nor the two events; a server without it refuses the two kinds as unknown and the two events as not PR events. A client without it that edits a PR trigger already holding `approved` or `changesRequested` drops them on save |
| `workflowTicketTrigger` | Workflows' ticket trigger (see [Workflows](#workflows), "Ticket trigger"): the `trigger.ticket` node kind, runs started `by: ticket` with `trigger.from`, `trigger.to` and `trigger.byWorkflow`, and `workflow.run`'s ticket test event. A client without it doesn't offer the trigger (a stored one shows as needing a newer server); a server without it refuses the kind as unknown |
| `workflowData` | Workflows' ticket and PR data (see [Workflows](#workflows), "Ticket and PR data"): the `ticket.*` and `pr.*` fields beyond `ticket.id`, `pr.url` and `pr.watched` (read by the server just before a step that uses them), `StepRecord.reads`, the PR trigger's `opened` event and `BranchData.prOpenPending` / `prOpenPendingAt`. A client without it doesn't offer `opened`; a server without it refuses `opened` as not a PR event, and its checker knows none of the remote fields (an expression using one is a problem). A client without it (a pre-W5 desktop or phone) checks a workflow locally with the same pre-W5 checker, so it shows a workflow that uses a remote field or `opened` as not runnable (`Can't run: …`); a desktop without it that edits a PR trigger already holding `opened` drops it on save |
| `workflowTrekSteps` | Workflows' Trek steps (W6a; see [Workflows](#workflows), "Trek steps"): the `action.quickButton`, `action.customTags` and `action.speak` node kinds, and Start agent's `sessionTypeId` and `where`. A client without it doesn't offer them (the desktop shows Start agent's two fields as needing a newer server and keeps their stored values); a server without it refuses the three kinds as unknown (`BAD_REQUEST`) and ignores the Start agent fields (its engine never reads them, and a save keeps a node's unknown config keys), so there a typed Start agent with an empty Prompt is the problem `Prompt is required`. A client without it (a pre-W6a desktop or phone) checks a workflow with its own checker and shows one that uses the new kinds as not runnable (`Can't run: unknown step kind action.speak`), and one whose typed Start agent has an empty Prompt likewise (`Prompt is required`). A pre-W6a desktop that edits a Start agent step keeps `sessionTypeId` and `where`: its inspector merges each change into the stored config (`setConfig`), so keys it doesn't know survive the save. It labels a Speak step's clip `Test` (below) |
| `workflowPrimary` | Workflows' Promote and Return from primary (W6b; see [Workflows](#workflows), "Promote and Return from primary"): the `action.promote` and `action.returnFromPrimary` node kinds, the `primary` wait (`WaitCondition`), `WorkflowRun.primary`, `WorkflowRun.notes` and `StepRecord.promotingAt`. A client without it doesn't offer the two steps (the desktop's palette leaves them out); a server without it refuses the kinds as unknown (`BAD_REQUEST`). A client without it (a pre-W6b desktop or phone) checks a workflow with its own checker and shows one that uses them as not runnable (`Can't run: unknown step kind action.promote`); it shows such a run's steps, but not its hold, place in line or notes |
| `workflowAgents` | Workflows' Start agents (W7a; see [Workflows](#workflows), "Start agents"): the `action.startAgents` node kind, the `sessions` wait (`WaitCondition`), and `agent` on Send prompt and Run quick button. A client without it doesn't offer the step (the desktop's palette leaves it out) or the agent choice; a server without it refuses the kind as unknown (`BAD_REQUEST`). A client without it (a pre-W7a desktop or phone) checks a workflow with its own checker and shows one that uses it as not runnable (`Can't run: unknown step kind action.startAgents`); it shows such a run's steps with their outputs as stored, but no per-agent sessions or label |
| `workflowFindings` | Workflows' findings (W7b; see [Workflows](#workflows), "Findings"): the MCP tool `report_finding`, `WorkflowRun.findings`, the `findings` output of Start agent and Start agents (computed when read), the `action.workFindings` node kind and `StepRecord.progress`. A client without it doesn't offer Work through findings (the desktop's palette leaves it out); a server without it refuses the kind as unknown (`BAD_REQUEST`), has no `report_finding`, and its checker doesn't know `steps.<id>.findings` (an expression using it is a problem). A client without it (a pre-W7b desktop or phone) checks a workflow with its own checker, so it shows one that uses Work through findings or `findings` as not runnable (`Can't run: …`); it shows such a run's steps with their outputs as stored, but no findings or progress |
| `workflowReviewLoops` | Workflows' review loops (W8; see [Workflows](#workflows)): Create worktree's `source` (`branch` or `pr`) and `pr` config and its `created` and `pr` outputs (a branch that already exists, or a worktree already on it, is used, never a failure); `steps.<id>.passes`; agent waits held by an open decision (Start agent, Send prompt and Run quick button's `session` wait, and `run.wait.busyNeeded` on Start agents' `sessions` wait); and the findings note added to the first message of the agents whose findings a later step uses (see Findings). A client without it doesn't offer Create worktree's Source picker (the desktop hides it, keeping a stored `source: pr` shown). On a server without it, its checker reports what W8 adds as problems, so a workflow that uses them can't run there: a Create worktree with `source: pr` has no Branch (`Branch is required`), and an expression reading `steps.<id>.passes` or a Create worktree's `created` or `pr` names something it doesn't know; its Create worktree fails on a branch that already exists, its agent steps settle at `done` whatever a decision says, and its agents get no findings note |
| `workflowReadTicket` | Workflows' Read ticket (see [Workflows](#workflows)): the `action.readTicket` node kind, and ticket reads' `url`, `branchName`, `pullRequests`, `prCount` and `pr` (on `ticket.*` and the step's outputs). A client without it doesn't offer Read ticket. On a server without it, the checker reports `action.readTicket` as an unknown kind and expressions reading the new ticket fields as unknown fields, so a workflow that uses them can't run there. A client without it shows a workflow using `action.readTicket` or the new ticket fields as not runnable (its checker doesn't know them), and shows such a run's steps with their stored outputs |
| `workflowTicketAssignee` | Workflows' Set ticket assignee (see [Workflows](#workflows), "Writes"): the `action.setTicketAssignee` node kind and the `ticket.assignee` history kind. A client without it (or without `workflowWrites`) doesn't offer the step; a server without it refuses the kind as unknown |
| `workflowStepApproval` | Workflows' Approve each step (see [Approve each step](#approve-each-step)): `settings.stepApproval`, `workflow.run`'s `stepApproval`, `WorkflowRun.stepApproval`, the decision wait's `gate` and `StepRecord.approval`. Every step but the trigger, End and Request decision (which already waits for a person) waits. A client without it offers neither checkbox (a gate still shows as a Request decision it can answer). A server without it drops `settings.stepApproval` on save and ignores `workflow.run`'s `stepApproval` |
| `workflowRunHandling` | Handling a run (see [Handling a run](#handling-a-run)): `workflowRun.pause`, `workflowRun.resume`, `workflowRun.completeStep`, `workflowRun.failStep`, `workflowRun.retryStep`, `workflowRun.runFrom`; `WorkflowRun.paused` and `startAt`, `WorkflowRunSummary.paused`, `StepRecord.manual`, `setAside` and `demotingAt`, the `paused` wait; and the MCP tools `pause_workflow_run`, `resume_workflow_run`, `complete_workflow_step`, `fail_workflow_step`, `retry_workflow_step` and `rerun_workflow_from_step`. A client without it offers none of them and shows a paused run as waiting (an unknown wait kind) and a set-aside record as any other. A server without it has no such methods (an unknown method) |
| `workflowSessionReuse` | Workflows' session reuse (see [Workflows](#workflows), Start agents, "Reusing sessions"): Start agent's and Start agents' `reuse` and `reusePrompt`, and the `action.closeSessions` node kind. A client without it doesn't offer the fields or the step. A server without it refuses the kind as unknown (`BAD_REQUEST`) and starts new sessions on every pass whatever `reuse` says (its checker ignores the fields). A client without it checks a workflow with Close sessions as not runnable (`Can't run: unknown step kind action.closeSessions`) |
| `workflowBoard` | Workflows' board (see [Workflows](#workflows), "Notes and frames"): `Workflow.notes` and `Workflow.frames`, the edit canvas's sticky notes and labeled frames, stored with the workflow (a `workflow.save` without them keeps the stored ones). A client without it draws no notes or frames, offers neither, and its saves send none (so they keep the stored ones). A server without it drops `notes` and `frames` on save and never returns them |
| `workflowSubruns` | Workflows' Run workflow step (`action.runWorkflow`; see [Workflows](#workflows), "Run workflow"): the `run` wait, `WorkflowRun.startedByRun`, and `trigger.by` `workflow`. A client without it doesn't offer the step; a server without it reports `unknown step kind action.runWorkflow`, so the workflow can't run there. A client without it (an older desktop or phone) checks a workflow with its own checker and shows one that uses it as not runnable (`Can't run: unknown step kind action.runWorkflow`); it shows such a run's steps with their outputs as stored, `trigger.by` `workflow` as the raw word, and no links between the runs |
| `workflowExtras` | Workflows' extras (W7c): Run quick button into an open Global tab (`where: 'globalTab'` with `tabTitle`; see [Workflows](#workflows), "Trek steps"), the ticket trigger for any ticket (`trigger.ticket` with `scope: 'any'`, the server's ticket search, runs with `trigger.event` and `trigger.ticket`, and its test event; see "Ticket trigger"), the plugin contract's optional `TicketWriter.search`, and `workflow.ticketSearchProviders`. A client without it doesn't offer either (the desktop's editor shows a stored one); on a server without it, `workflow.save` returns `where: globalTab` as the problem `Where must be one of new, global, step` and stores the workflow off, and it stores a `scope: 'any'` trigger without reading the scope: as a linked trigger with no `to`, the problem `Pick at least one status to change to` (so stored off). A client without it (a pre-W7c desktop or phone) checks a workflow with its own checker and so shows one that uses either as not runnable (`Can't run: …`) |
| `history` | `history.list` and the `history.added` event (the worktree history, see [Worktree history](#worktree-history)) |
| `projectHistory` | `history.list`'s project feed (no branch, or `scope: 'feed'`), and automation, workflow, task and session entries in the history (see [Project history](#project-history)); a client without it hides the project's History page |
| `ui` | Clients say what they show (see [What a client shows](#what-a-client-shows)): `ui.report`, the event `ui.focus`, and the MCP tools `get_selected_worktree` and `focus_session` |
| `mcpTools` | `mcpTools.list`: the MCP tools a session can call, Trek's and the other servers' configured for Claude Code on the server's machine (see [MCP tools a session can call](#mcp-tools-a-session-can-call)) |
| `worker` | Worker servers (see [Worker servers](#worker-servers)): `server.load`, `server.mintWorkerToken`, `worker.bind`, `project.attachWorker`, `project.detachWorker`, `project.reattachWorker`, `project.setWorker`, `worktree.create`'s `server`, `Project.workers`, `Project.workerStatus`, `Project.homeLoad` and `Worktree.server` rows. Home and the worker must both list it; home marks a worker without it `incompatible` |
| `workerTools` | A worker's agents use home's MCP tools (worker servers 2a; see [Worker servers](#worker-servers), "Agents on a worker"): `worker.bind`'s `homeTools` and `homeInstructions`, the `worker.toolCall` event and `worker.toolResult`. Home sends `homeTools` only to a worker that lists it; without it the worker's agents keep the worker's own MCP |
| `serverLabels` | Server labels (see [Server labels](#server-labels)): `welcome.labels`, `server.labels`, `server.setTags`, `server.detectLabels`, the `server.labelsChanged` event, `worktree.create`'s `requires` (and `NO_MATCHING_SERVER`), `project.setWorkerTags`, `project.detectWorkerLabels`, `WorkerStatus.labels` / `labelsReadOnly` and `Project.homeLabels`, and the MCP tool `list_servers`. A client without it sees no labels and sends no `requires` |
| `sessionRequestDecision` | `session.requestDecision` (worker servers 2c-1; see [Sessions](#sessions), Decisions). Home forwards it to a worker for a worker session's `request_decision`; a worker without it answers `BAD_REQUEST` "`<name>` needs an update to ask for decisions" |
| `workerWorkflows` | Workflows on worker worktrees (2c-1; see [Workflows](#workflows), "Worker worktrees"): `workflow.run` takes a worker's worktree, Create worktree's `server` and `requires`, `WorkflowRun.workerSessions`, `StepRecord.server` and `StepRecord.offline`; steps reach the worker through the hub |
| `worktreeExec` | `worktree.exec` / `worktree.execCancel` (worker servers 2c-2a; see [Workflows](#workflows), "Worker worktrees"): home's Run command steps run in a worker's worktrees. Only the home server's link token may call them (`UNAUTHORIZED` otherwise). Home forwards them only for its own steps; a worker without it answers `BAD_REQUEST` "`<name>` needs an update to run commands" |
| `prRefCreate` | `worktree.create`'s `fromPrRef` (2c-2a): a pull request's worktree on a worker, from the ref home resolved. Home turns `fromPr` into it for a worker target; a worker without it answers `BAD_REQUEST` "`<name>` needs an update to check out pull requests" |
| `workerStacks` | A worker that runs its worktrees' dev stacks for home (2c-2b): `stack.status`/`up`/`down`/`destroy`/`log` forwarded by worktree, and `stack.usageInternal`. A worker without it answers `BAD_REQUEST` "`<name>` needs an update to run stacks" (`details.reason: 'worker'`). Clients show a worker row's Stack panel only when `WorkerStatus.capabilities` lists it |
| `workerPromote` | A worker that promotes into, and returns from, its own main checkout for home (2c-2b): `worktree.promote` forwarded by worktree, `worktree.demote {server}`, `worktree.primaryFree`. A worker without it answers `BAD_REQUEST` "`<name>` needs an update to promote" (`details.reason: 'worker'`). Clients gate a worker row's Promote items on `WorkerStatus.capabilities` |
| `pairing` | Phone pairing (see [Phone pairing](#phone-pairing)): `pairing.create`, and a `pairingCode` redeemed at `hello`. Every server; a phone reaches the local one only through its phone listener (`phoneAccess`) |
| `update` | This server can update itself (see [Updating the server](#updating-the-server)): `update.status`, `update.check` and `update.apply`, and the `update.changed` event to every authenticated connection. Listed only by a release tarball install on macOS or Linux whose build has an update key; never by the local server (it is updated with the app). Decided when the server starts |
| `pluginInstall` | The server takes `plugins.install` and `plugins.remove` from a client (see [Installed plugins](#installed-plugins)). Not listed when its config has `"plugins": {"remoteInstall": false}`; the local server lists it too. Read from the config as each welcome is sent |
| `prResolve` | A pull request provider plugin is registered on the server (plugins P3; the built-in `github`), signed in or not: `pr.resolve`, and `worktree.create`'s `prUrl` (see [Pull request watch](#pull-request-watch)). Decided when the server starts |
| `worktreeTeardown` | The server tears down what runs for a worktree before it is removed, promoted or moved, as the client chooses (plugins E1; see [Worktree teardown](#worktree-teardown)): `worktree.teardownPlan`, `teardown` on `worktree.remove`, `worktree.promote` and `move.finish`, and `repo.remove`'s check |
| `phoneAccess` | The local server only: its listener for phones on this machine's Tailscale address (see [Phone access on the local server](#phone-access-on-the-local-server)): `phoneAccess.get`, `phoneAccess.set`, `phoneAccess.revoke` and the `phoneAccess.changed` event, all for its own `local` token |
| `local` | This is the machine's own local server (`trek-server start --local`): every path check allows any path: `server.addRepo` takes any repo the user picks, `project.import` any worktree path, and so do `worktree.create` targets, and a session's `cwd` and `addDirs`. That is acceptable because the token already grants a shell as the user, it lives only in a 0600 file in a 0700 directory, and the server is loopback-only unless phone access is on (see [Phone access on the local server](#phone-access-on-the-local-server)): it then also listens on this machine's Tailscale address, where the `local` token is refused, and a paired phone's token has the same any-path access. Absolute paths, `NOT_A_REPO` and `project.import`'s registered-repo check still apply. A remote server never lists it |

The strings are `CAPABILITY` in `src/shared/protocolV2.ts`.

## Subscriptions

```json
{ "type": "req", "id": 7, "method": "sub.subscribe", "params": { "topic": "project:p1" } }
{ "type": "res", "id": 7, "ok": true, "result": { "snapshot": { … }, "rev": 41 } }
{ "type": "event", "event": "state.patch",
  "payload": { "topic": "project:p1", "rev": 42,
               "ops": [{ "op": "replace", "path": "/repositories/0/worktrees/2/sessions/0/status", "value": "attention" }] } }
```

| Topic | Snapshot |
|---|---|
| `server` | `{server: {serverId, name, version, health[]}, projects: [{id, name}], repos: [{id, name, path}]}`. `health` lists `PERSIST_FAILED` (a project could not be saved; the server keeps retrying) and `LOAD_FAILED` (a project file was skipped at start) and `REPO_UNAVAILABLE` (see Worktrees below) and `HISTORY_FAILED` (a worktree history write failed; see [Worktree history](#worktree-history)) |
| `attention` | `{entries: [{projectId, worktreeId, sessionId, title, status, since, decision?, projectName, audioAlerts?, pullRequest?, workflowDecision?}]}` (`worktreeId` null = a Global panel session): every session in `attention` or `done`, every session with an open decision whatever its status, and every worktree with a pull request notice, across all projects, oldest `since` first (epoch ms; see Statuses and Decisions). `projectName` is the project's name and `audioAlerts: true` is present while the project's `audioAlerts` setting is on, so a client can label an entry and decide on its alert sound without the project topic. A notice's entry (see [Pull request watch](#pull-request-watch)) is the worktree's: `sessionId` is `''`, `title` the notice's (`PR #12`), `status` `attention`, `since` when it was raised, and `pullRequest: {text, url}`; a client older than 5c-1 lists it as needing attention. With `workflowRequest`, each Request decision waiting in a workflow run is listed too, as its run's worktree's (`worktreeId` the run's subject, or `null`): `sessionId` `''`, `title` the workflow's name, `status` `attention`, `since` when the step started, and `workflowDecision: {runId, workflowId, workflowName, nodeId, step, question}` (`step` is the waiting step's index, which `workflowRun.answer` names); the server republishes the topic when `Project.pendingDecisions` changes. Background push does not carry them (the phone answers them from W4). A phone build older than this lists one as an ordinary "needs you" entry titled with the workflow's name; opening it opens its worktree (nothing, for a run without one) |
| `project:<id>` | the whole `Project` tree |

- `ops` are RFC 6902 JSON Patch, limited to `add`, `remove` and `replace`.
- `rev` goes up by exactly 1 per patch, per topic. The server sends the
  `sub.subscribe` response before any patch past its `rev`.
- A client ignores patches with `rev` at or below its own. On any other `rev`
  than its own + 1, or a patch that does not apply, it subscribes again and
  replaces its mirror with the new snapshot. There is no replay log.
- Subscriptions end with `sub.unsubscribe` or when the socket closes.
- Unknown topics fail with `BAD_REQUEST`; unknown project ids with `NOT_FOUND`.
- When a topic stops for good (today only a deleted project's), every subscriber
  first gets `{"type": "event", "event": "topic.ended", "payload": {"topic":
  "project:p1", "reason": "deleted"}}`, and nothing more for that topic. A
  subscribe to it afterwards fails with `NOT_FOUND`. A server without the
  `topicEnd` capability stops the topic silently; its clients learn about the
  deletion from the `server` topic dropping the project.

**Revs in responses.** A successful response to a method whose params name a
`projectId` carries `rev: {topic: "project:<id>", rev}`: the project topic's rev
once the method finished, so it covers every change the command made.
`project.create`, `project.import`, `project.delete`, `server.addRepo` and
`server.removeRepo` carry the `server` topic's rev instead. A query that names a
project (`repo.listBranches`, `worktree.changes`, `worktree.diff`) carries the
rev it read at, and so does `server.agents` when given a `projectId` (without
one it carries none). A rev on a read is not a change: it only says how current
the answer is. `project.rename` names a project, so it reports the project
topic's rev, though the new name also reaches the `server` topic's project list;
a caller waiting for that list should wait on `server` without a rev (for the
next patch or snapshot that shows the name). Methods that name no topic
(`sys.ping`, `pty.*`, `sub.*`, `project.list`), error replies, and
a project whose topic is gone carry none.

```json
{ "type": "res", "id": 9, "ok": true, "result": { "worktreeId": "w3" },
  "rev": { "topic": "project:p1", "rev": 57 } }
```

The server writes a topic's patches to a subscriber before the response of any
later command on the same socket, so a subscribed client has usually applied
that rev by the time the response arrives (not while it is resubscribing).
`rev` lets it know for sure. Other clients' changes move the rev too, so the
test is always "at least `rev`", never "exactly". Revs start again at 0 when the
server restarts. A server without this field simply leaves it out.

## Commands

| Group | Methods |
|---|---|
| Projects | `project.list`, `project.create`, `project.import`, `project.rename`, `project.delete`, `project.updateSettings`, `project.attachWorker`, `project.detachWorker`, `project.reattachWorker`, `project.setWorker`, `project.setWorkerTags`, `project.detectWorkerLabels` |
| Repositories | `repo.add`, `repo.remove`, `repo.update`, `repo.listBranches` |
| Worktrees | `worktree.create`, `worktree.teardownPlan`, `worktree.remove`, `worktree.load`, `worktree.unload`, `worktree.pull`, `worktree.push`, `worktree.changes`, `worktree.diff`, `worktree.commits`, `worktree.dirty`, `worktree.exec`, `worktree.execCancel` |
| Branch data | `branch.setTag`, `branch.setCustomTags`, `branch.setNote`, `branch.setTicket`, `branch.setPr`, `branch.setPrWatch`, `branch.setEnv` |
| Sessions | `session.start`, `session.restart`, `session.close`, `session.rename`, `session.sendPrompt`, `session.enqueue`, `session.setQueue`, `session.dequeue`, `session.markComplete`, `session.seen`, `session.dismissDecision`, `session.requestDecision` |
| Terminal stream | `pty.attach`, `pty.detach`, `pty.write`, `pty.resize` (see [Sessions](#sessions)) |
| Server repo registry | `server.addRepo`, `server.removeRepo`, `server.listDirs`, `server.load`, `server.mintWorkerToken`, `server.labels`, `server.setTags`, `server.detectLabels` |
| Worker servers | `worker.bind`, `worker.toolResult` |
| Agents | `server.agents`, `agents.models`, `agents.usage` |
| Stopping (local server only) | `server.stop` |
| Docker | `docker.list`, `docker.container`, `docker.compose` |
| Environments | `env.check`, `env.list`, `env.up`, `env.stop`, `env.destroy`, `env.ps`, `env.composeFiles`, `env.logs` |
| Stacks | `stack.status`, `stack.up`, `stack.down`, `stack.destroy`, `stack.log` |
| Plugins | `<id>.*`, each plugin's own: the voice plugin's `voice.settings`, `voice.setKey`, `voice.clearKey`, `voice.voices`, `voice.setConfig`, `voice.synthesize`; the Linear plugin's `linear.status`, `linear.setKey`, `linear.clearKey`, `linear.issues`, `linear.issue`, `linear.setState`, `linear.setAssignee`; the TypeSafe plugin's `typesafe.status` (`{hasKey}`), `typesafe.setKey` (`{apiKey}` → `{ok: true}`, stored without a check) and `typesafe.clearKey` (`null`) (see [Plugins](#plugins)). Installed plugins: `plugins.bundle`, `plugins.install`, `plugins.remove`, `plugins.status`, `plugins.retry` (see [Installed plugins](#installed-plugins)) |
| Skills | `skills.list` |
| Pull request watch | `pr.resolve`, `prWatch.dismiss` (and `branch.setPrWatch`) |
| Automations | `automation.save`, `automation.delete`, `automation.runNow`, `automation.resolveMissed` |
| Changes tab review | `review.add`, `review.edit`, `review.remove`, `review.clear`, `review.send` (and `worktree.commits`, `worktree.changes`/`worktree.diff`'s `source`) |
| Updating the server | `update.status`, `update.check`, `update.apply` (see [Updating the server](#updating-the-server)) |
| What a client shows | `ui.report` (see [What a client shows](#what-a-client-shows)) |
| Subscriptions | `sub.subscribe`, `sub.unsubscribe` |
| Misc | `sys.ping` |

Params and results are in `MethodParamsV2` / `MethodResultsV2`. Commands change
state only through the server, so their effects arrive as patches. Command
results carry only new ids; queries return their data.

An error reply may carry `error.details`, an object a client can act on without
reading the message (which may be git's own, localised text). Today the only key
is `reason`: `dirty` (see `worktree.remove`), or, on a `TOOL_ERROR`, `missing` (the
tool is not installed on the server), `registry` (the server's environments registry
cannot be read; nothing was written) or `unsupported` (a Windows server's `stack.*`:
not served there yet, and its welcome lists no `stacks`), or,
on a `CONFLICT` from `update.apply`, `disabled`, `busy` or `stale` (`busy` also from
`update.check`; see [Updating the server](#updating-the-server)).
Clients ignore keys and reasons they don't know.

`project.rename`, `project.updateSettings`, `branch.setNote`, `branch.setEnv`,
`session.rename`, `session.dequeue` and `repo.update` take an optional `expected`: the value the client believes the
field has now. The server fails with `CONFLICT` only if that field's current
value differs (deep equality, null means absent). For `project.updateSettings`
and `repo.update`, only the keys listed in `expected` are compared. A
project-wide rev guard is not used because the rev moves on every status or git
change, so it would almost always fail. Everything else is last-write-wins.

A `project.updateSettings` that sets or removes `worktreeTags` or `customTags`
also clears deleted tags from the branches, in the same change (one patch, one
rev): every branch whose `tag` is not in the new
`worktreeTags` (the default tags when the key is removed) loses its `tag`, and
every branch keeps only the `customTags` ids still in the new `customTags`
(none when the key is removed), dropping an emptied list. A branch left with no
data is dropped from `branchData`. Renaming, recolouring or reordering tags keeps
their ids, so it clears nothing. `expected` is checked before anything changes:
a `CONFLICT` changes neither the settings nor the branches. Older servers leave
deleted ids on the branches, where clients show no tag for them.

**Worktrees.** A project lists every git worktree of its repositories: the
server polls `git worktree list` and adds or removes rows to match. Projects
that share a repository see the same worktrees, each with its own ids and
sessions. A worktree git no longer lists is dropped, unless it holds sessions
or a review draft: then it stays with `missing: true` and comes back by itself if git lists the
path again. A `missing` worktree has no status. `worktree.unload`,
`worktree.remove` and `session.close` work on it; other worktree and session
commands fail with `BAD_REQUEST`. A worktree that goes missing while loaded
keeps its sessions' ptys running until it is unloaded (`worktree.remove` on a
loaded worktree is `IN_USE`, so unload it first). A worktree whose directory is gone but which git still
lists counts as vanished: git marks it prunable, and the server treats it as
not listed. The main worktree is never dropped. If a registered repository path
is itself a linked worktree, that checkout is the project's main worktree, and
git's own main checkout shows as an ordinary worktree. Worktree commands
refuse (`BAD_REQUEST`) a non-main worktree that is itself a registered
repository (the main worktree's rule is under `worktree.diff` below), and
`worktree.remove` also checks the allowlist (`PATH_DENIED`).

The poller reads a repository's worktree list every 5 s and their
dirty/ahead/behind every 30 s while any client subscribes to a project that uses
it, and lists every 60 s otherwise. Only a project's first subscriber triggers
an immediate read, after its `sub.subscribe` response. These changes are patched
into `project:<id>` but written to disk only when rows are added or removed. A
head move or a branch switch clears a worktree's dirty/ahead/behind until the
next status read. A repository that is no longer registered, or whose worktree
list fails, is reported as a `REPO_UNAVAILABLE` health warning in the `server`
topic until a list succeeds; worktree commands on an unregistered repository
fail with `PATH_DENIED`.

`worktree.create {projectId, repoId, branch, createBranch, path?, name?, fromPr?, prUrl?}`
defaults `path` to `<repo>-<branch>` next to the repository, with each `/` in
the branch replaced by `-`. `name` (not with `path`, `BAD_REQUEST`; a folder
name, no `/` or `\`) puts the worktree in that folder next to the repository
instead, or at the default when a folder of that name is already there. The path must be under the allowlist
(`PATH_DENIED`) and must not exist. It must not be a registered repository or
contain one, and must not be inside a registered repository or inside another
worktree of the same repository (`BAD_REQUEST`). The branch must pass
`git check-ref-format --branch` and also be valid as `refs/heads/<branch>`, so
forms like `@{-1}` are refused. It must not start with `-` and must not be `@`
or `HEAD`; each of these is `BAD_REQUEST`. `createBranch: true` cuts the branch
from the default branch (fetched first when it is on origin). With
`createBranch: false` and no `fromPr`, the branch must already exist locally or
on a remote; otherwise the result is `GIT_ERROR` "no branch named …". Tags and
commit SHAs are not accepted. `fromPr: n` fetches pull request #n's head (its
provider's ref: `refs/pull/<n>/head` on GitHub) into `branch` (works for fork
PRs) and needs `createBranch: false`; the client supplies the branch name and
sets the PR link with `branch.setPr`. The provider is `prUrl`'s owner among the
project's PR providers, else the project's only one (`BAD_REQUEST` when none
owns `prUrl`, or without `prUrl` when not exactly one is on; servers before
`prResolve` ignore `prUrl` and fetch from GitHub). A local `branch` that already
exists is used only when it is the PR's own: at the PR head already, or
origin's same-named branch is the PR head (a same-repository PR), or it is
`pr/<n>`; then it is fast-forwarded, and checked out as it is when it cannot be.
On a worker server (2c-2a, `prRefCreate`), `fromPrRef: {number, ref}` takes the place of `fromPr`: the pull request
home's provider resolved and the ref to fetch from origin. It comes from the home server's link token only
(`UNAUTHORIZED` otherwise), in a worker project only, never with `fromPr` or `createBranch: true`; `ref` must be a
plain `refs/…` name (`BAD_REQUEST`). No PR provider is needed on the worker. A client's own `fromPrRef` is refused:
in a project with workers, or with `requires` or a `server` other than `home`, home's hub answers `BAD_REQUEST` "fromPrRef is the
home server's own: pass fromPr" before anything else; otherwise the handler answers `UNAUTHORIZED` for a caller that
is not home's link, and `BAD_REQUEST` "fromPrRef is for a worker project" for home's link in a project that is not a
worker's.
Any other (a fork PR's head is often `main`) is `BAD_REQUEST` and is never moved.
When git refuses the fetch or the checkout, the branch this call fetched is
deleted and the result is `GIT_ERROR`. The server
symlinks the repository's `linkedDirs` into the new worktree and gives the
branch the first workflow tag unless it has one, and only when the new worktree
really has `branch` checked out. The response comes after the new row is in the
project topic. The command is not atomic: if git created the worktree but the
server could not re-read the list, it answers `GIT_ERROR` saying so, and the
worktree stays on disk.

`worktree.remove {projectId, worktreeId, force?}` runs `git worktree remove`
and drops the row. A dirty worktree fails with `GIT_ERROR` unless
`force: true`, so a client can confirm with the user and retry. When git refuses
and the worktree has modified or untracked files (the server reads its status
after the refusal, so git's locale does not matter), the error carries
`details: {reason: "dirty"}`; any other refusal (a locked worktree, say) has no
`details`. The main
worktree is `BAD_REQUEST`; a worktree that any project has loaded is `IN_USE`.
For a worktree whose directory was deleted but which git still lists, `git
worktree remove` clears just that worktree from git's list; the server never
runs a repository-wide `git worktree prune`, which would also drop worktrees on
an unmounted volume. A `missing` worktree's row is just dropped, without running
git, so a directory that still exists on disk at that path is left untouched.
Other projects' rows for the same path are left to the poller, which drops them
or, if they hold sessions or a review draft, keeps them as `missing`.
With `teardown` (`worktreeTeardown`), see [Worktree teardown](#worktree-teardown).
Its result is `{tornDown}`: the labels of the teardown items that ran first, in
order (`[]` without `teardown`; an item skipped as gone meanwhile is not listed).
A server before `worktreeTeardown` answers `null`.
`worktree.pull` (fast-forward only) and `worktree.push {setUpstream}` first
re-read the repository's worktrees, then act on the branch git has checked out
in the worktree now, which may differ from the branch the row last showed.
They need a checked-out branch that is a valid branch name (`BAD_REQUEST` when
detached, when the worktree is now `missing`, or for a name like `--mirror`;
`NOT_FOUND` when the row is gone), pass it to git as `refs/heads/<branch>`, and
refresh the worktree's status before answering. `worktree.changes` and
`worktree.diff` return the worktree's changes against its base branch (files with
their added and removed line counts) and each file's unified diff; with `review`
they take a `source` (see [Changes tab review](#changes-tab-review)). `worktree.pull`, `worktree.push`, `worktree.changes`, `worktree.diff` and `worktree.commits` on
a worktree whose path is outside the allowlist (a row from a hand-edited
project file, say) fail with `PATH_DENIED` before running git. They (and the
docker, env and stack methods) refuse a non-main worktree whose path is, or
contains, a registered repository (`BAD_REQUEST`); the main worktree is its own
repository's checkout and is refused only when its path is not that repository's.

`project.import` takes one of the projects that `importProjectFile()`
(`src/shared/model/importProject.ts`) makes from a `.trekproj` of any version.
The importer has already given its repositories, worktrees and sessions fresh
ids, and each session keeps its old id as `agentSessionId` so it resumes. The
server assigns the project's id; nested ids are kept. It
rejects the import with `BAD_REQUEST` if any repository, worktree or session id
is empty, contains a space, or already exists on that server, and with
`PATH_DENIED` if any repository path is not registered or any worktree path is outside its allowlist. It also requires exactly one `isMain` worktree per repository (its path becomes the registry path), no repository listed twice, no worktree path listed twice in one repository, no non-main worktree path that is another registered repository or contains one, no worktree `branch` that starts with `-` or contains whitespace or control characters, no own `__proto__` key anywhere in the payload (settings values included), and sessions within the session limits: a `title` of at most 200 characters with no control characters, and a `queue` of at most 100 non-empty prompts of at most 100,000 characters each (the rules of `session.rename` and `session.setQueue`); otherwise `BAD_REQUEST`. It resets runtime
fields: `status` to idle, `loaded` to false, and drops `ptyId`, `exitCode`,
`decision`, `dirty`, `ahead`, `behind`, `head` and `missing`.

Projects use registered repositories only. `project.create`, `repo.add` and
`project.import` fail with `PATH_DENIED` for a repository path that is not in
the server's registry (`trek-server add`, `server.addRepo`), compared by
realpath. Worktree paths in an import must be under the allowlist. A new
project's repositories each start with just their main worktree. Branch names
(the keys of `branchData`) may be any string except `__proto__`.

A non-string `projectId`, `repoId` or `branch` fails with `BAD_REQUEST`; an
unknown id fails with `NOT_FOUND`. A key in `expected` that the command does not
guard is `BAD_REQUEST`: for `project.updateSettings`, a key that is not a
setting; for `repo.update`, a key other than `name`, `linkedDirs` or
`environments`. Each `linkedDirs` entry of `repo.update` must name a path inside the
repository: trimmed and without trailing slashes, it must not be empty, `.`,
absolute or reach outside with `..` (`BAD_REQUEST`; such entries already stored
are skipped wherever the list is used).

Since plugins E2, `repo.update`'s `environments` and `branch.setEnv` write the `env` plugin's settings
(`Repository.pluginSettings.env`, and its branch setting `env`), and for one release the server keeps
`environments` and `branchData[branch].env` as their mirror: a write to either side changes both, and
`expected` is compared with the mirror. `environments` keeps only the plugin's fields, each of its kind
(`enabled`, `networkAddress`, `rosetta` booleans; `cpu`, `memory`, `disk` numbers; `composeFile`,
`profileKey` one-line strings); `branch.setEnv` refuses text over 100 000 characters (`BAD_REQUEST`). A
project imported (`project.import`) or moved in (`move.receive`) that carries the old fields has them
taken into the plugin's settings.

`repo.setPluginSettings`/`branch.setPluginSettings` for `env` compare `expected` with the plugin's own
values, and `repo.update`/`branch.setEnv` with the mirror. Since every write keeps the mirror made from
the plugin's values, a write through either method is a `CONFLICT` for a stale `expected` on the other;
the one change the mirror doesn't show, a plugin-only value, is one `repo.update` keeps.

`project.import` keeps a project's `envFieldsRetired` when it is `true` (plugins E3), as a load and
`move.receive` read it: with it, a plugin copy without its old field stands and the old field is
made from it. No server sets it yet.

`repo.remove` refuses to remove a project's last repository (`BAD_REQUEST`) and
drops that repository's `worktreeOrder` entries. `settings.worktreeOrder` entries are `<repoId> id:<worktreeId>`
(written by clients since the same-path follow-up) or legacy `<repoId> <path>`. A client reads both: a path entry
names the row at that path, home's when several share it. It writes the id form, and a desktop window writes a list
with path entries back once in that form. `worktree.remove`, a move's cleanup and a promote drop a worktree's entries
in both forms. Entries a client can't match now are kept as they are, in their places (an id or a path of a worker's row
while that worker isn't connected), with one exception: in a project with no worker attached every row is home's and
listed, so a desktop window leaves out, when it writes the order (the write-back or a drag), each id entry no row of its
repository has (a removed worktree's, which a server older than the same-path follow-up leaves). With a worker attached
an unknown id may be that worker's row, so it stays. A desktop older than the follow-up reads only path entries and
writes the path form: with both on one project, each drag on one rewrites the list in its form and the other migrates or
ignores it, so the order may flip between forms and an older window's rows fall back to the default order until its next
drag. This is harmless: no row is lost or misplaced on the server. On a server with
`worktreeTeardown` it is also refused (`BAD_REQUEST`, with the reason) while a
teardown participant says so: the `env` plugin's (on in the project or not, plugins E3), while a Colima VM of one of its
worktrees runs. `repo.listBranches` fails with
`GIT_ERROR` when git does. A `branch.*` call with `null` or an empty string
clears `tag`, `note`, `ticket`, `pr` or `env`. `branch.setCustomTags` with
`customTags: null` or `[]` clears the custom tags; omitting `customTags` is
`BAD_REQUEST`. A branch whose data becomes empty is removed from `branchData`.

Deleting a project sends `topic.ended` (reason `deleted`) to the subscribers of
its `project:<id>` topic, then removes it from the `server` topic's `projects`;
the topic stops, and subscribing to it fails with `NOT_FOUND`. Once
`project.delete` succeeds, the server kills the ptys of the project's sessions
(Global ones included) and stops their Codex id discovery. Once `repo.remove`
succeeds, it does the same for that repository's sessions and for the project's
Global sessions, whose working directory or additional directories it changed.
The Global session records stay, as `idle`, and `session.restart` runs them with
the remaining repositories. A refused or failed removal ends nothing.

`server.stop {}` stops the local server (`trek-server start --local`) the way SIGTERM
does: it answers `null`, then sends `daemon.shutdown`, saves pending project writes,
removes `local.json` and its lock, ends every session and exits 0. Only the local
server has it (any other answers `NOT_FOUND`), and only a connection signed in with its
own `local` token, the one in `local.json`, may call it (any other token gets
`UNAUTHORIZED`). `trek-server stop --local` uses it on every platform and falls back to
SIGTERM if it gets no answer; on Windows, where a signal from another process ends a
process at once without its shutdown, the fallback is `taskkill /T /F` once the wait
runs out.

`server.addRepo {path, name?}` registers the git repository containing `path`
and returns `{repoId}`. Both `path` and the repository's top level must be under
an allowed root (a registered repo's parent directory or a `worktreeRoots`
entry); otherwise it fails with `PATH_DENIED`. A path that is not in a git
repository fails with `NOT_A_REPO`. A path that is already registered returns
the existing id and `name` is ignored. `server.removeRepo {repoId}` fails with `NOT_FOUND` for an
unknown id and with `IN_USE` while a project uses the repo. Both change the
server's config file and patch the `server` topic. Edits made with the
`trek-server` CLI on the server reach subscribers the same way, without a
restart.

`server.listDirs {path?}` (capability `listDirs`) lists the folders inside the
absolute `path`, for picking a repository to add: `{path, parent, roots,
entries: [{name, path, repo}], truncated}`. `path` comes back resolved (links
followed); `parent` is the folder above while it is still allowed, else null.
`roots` are where browsing can start: the allowed roots, outermost only, or the
home folder on the local server. With no `path` it lists the first root.
Hidden (dot) folders are left out, links to folders are followed, and the
entries are sorted by name; `repo` says the folder is a repository's main
checkout (its `.git` is a folder; a linked worktree is not marked). At most 1000
entries are returned, and `truncated` says there were more. A path outside the
allowed roots fails with `PATH_DENIED` (the local server allows any), and one
that can't be read with `NOT_FOUND`.

Tokens are named, one per device (`trek-server token add <name>`). Revoking a
token closes its open connections with `4003`, and ends the web client's browser
sessions signed in with it.

## Phone pairing

Phase 6a. A phone gets its own named token without anyone typing one: a signed-in client (the
desktop's **Pair a phone…**) asks the server for a one-time code, shows it as a QR, and the phone
redeems the code at `hello`.

| Method | Params | Result |
|---|---|---|
| `pairing.create` | `{name?}` | `{code, expiresAt, expiresInMs}` |
| `pairing.cancel` | `{code}` | `{cancelled}` |

- **The code:** 128 random bits as 26 base32 characters (`A`–`Z`, `2`–`7`). Case, spaces and
  dashes are ignored when it comes back, so it can be shown in groups of five. It is redeemable
  once, for 5 minutes. The server keeps only its sha256, in memory (a restart drops the waiting
  codes), and at most 20 wait at once: one more drops the oldest. Any signed-in connection may
  ask (the desktop, a web client's browser session, or a paired phone), since a token already holds
  shell-level power on the server's machine; the name of the token it signed in with (a browser
  session's token, for a browser) is recorded on the phone's token as `pairedBy`. `name` is a hint
  for the token's name. `expiresAt` is by the server's clock; `expiresInMs` is the code's lifetime
  (300000), so a client whose clock is off counts down from its own clock on arrival.
- **Cancelling:** `pairing.cancel {code}` withdraws a waiting code, which is then refused as
  `pairing code was withdrawn on the desktop`; `cancelled` is false for a code that was unknown,
  spent or expired already. Any signed-in connection that knows the code may cancel it (whoever
  holds a code could redeem it, which is more). The desktop withdraws the code shown on **New
  code** only: **Done** (or the panel closing) leaves it working for the rest of its 5 minutes,
  since a phone that scanned it may still be redeeming it.
- **Revocation:** revoking a token drops the waiting codes it asked for (their `pairedBy`), which
  are then refused as `pairing code expired`. Codes with no recorded asker stay.
- **Redeeming:** the phone's `hello` carries `pairingCode` and `deviceName` and no token:

  ```json
  { "type": "hello", "protocolVersion": 2, "client": "trek-mobile", "clientVersion": "0.1.0",
    "pairingCode": "ABCDE…", "deviceName": "Greg's iPhone" }
  ```

  A good code mints a named token `phone-<deviceName>` (the device name in token-name characters,
  `-2`, `-3`… if taken; the spec's "phone: <device>" can't be a token name), writes it to the
  config like `trek-server token add` (the name chosen from the config as it is on disk at that
  moment, so a `token add` of the same name that just landed is numbered around, not replaced),
  with `pairedBy` (the token that asked for the code, shown by `trek-server token list` under
  PAIRED BY; a record only: revoking that token leaves the phone's), and the welcome carries it
  this once:

  ```json
  { "type": "welcome", …, "pairedToken": "…", "pairedTokenName": "phone-Greg-s-iPhone" }
  ```

  The connection is then signed in with that token. The phone keeps it and connects with it as any
  client does; revoking it (`trek-server token revoke`, or the config) closes the phone's
  connections and refuses it after.
- **Refusals** close `4003` after the bad-token delay, with the reason:

  | Reason | When |
  |---|---|
  | `pairing code expired` | its 5 minutes passed, or the token that asked for it was revoked |
  | `pairing code already used` | it was redeemed before |
  | `pairing code was withdrawn on the desktop` | `pairing.cancel` (the desktop's **New code**) withdrew it |
  | `pairing code not recognised` | no such code |
  | `too many pairing attempts` | 5 failed redeems from the address in a minute (pairing's own limit, per address only: nothing shared with the web sign-in, no total). Behind a reverse proxy every phone has the proxy's address, so they all share those 5 |
  | `the server could not save the new token` | the code was good but writing the config failed (the server logs why); the code is spent all the same, so the phone needs a new one |

  A spent or expired code is remembered (its hash) for 30 minutes, so the reason can say which.
- **The QR** holds `trek://pair?url=<the server's URL, as the desktop reaches it, without any user
  name or password>&code=<code>`: a code, never a token. The desktop shows **Pair a phone…** only
  for a connected server whose welcome lists `pairing`, never for a loopback URL (`localhost` and
  `*.localhost`, `127.0.0.0/8`, `::1`, their IPv4-mapped forms such as `[::ffff:127.0.0.1]`, and
  the any-address `0.0.0.0` / `[::]`), and for the Local server only when it has phone access
  (below), with its phone address in place of the desktop's URL. On the phone a `trek://pair`
  link only fills the Add server form; nothing is redeemed until the user taps Pair.

## Phone access on the local server

Behind the `phoneAccess` capability, which only the local server lists. The local server's own
listener is loopback-only, on a port the OS picks at each start, so a phone can't reach it. With
phone access on, it opens a second listener at a fixed port (default 7346) on this machine's
Tailscale IPv4 address and on `127.0.0.1` (for a proxy on the same machine, such as
`tailscale serve`). It never binds another interface. The same protocol is served there, with one
difference: a `hello` with the `local` token is refused (`4003`), so the token in `local.json` is
of no use from the tailnet.

| Method | Params | Result |
|---|---|---|
| `phoneAccess.get` | `{}` | `PhoneAccess` |
| `phoneAccess.set` | `{enabled?, port?, url?}` | `PhoneAccess` |
| `phoneAccess.revoke` | `{name}` | `{revoked}` |

- **Who may ask:** only a connection signed in with the `local` token (`UNAUTHORIZED` otherwise):
  a paired phone may not open the listener wider or revoke another phone. On any other server
  the methods answer `NOT_FOUND`.
- **The Tailscale address** is the first IPv4 address in `100.64.0.0/10` on an interface whose
  name starts with `tailscale` or `utun`, in any case (Linux `tailscale0`, macOS `utunN`, Windows
  `Tailscale`). That range is the general carrier-grade NAT one, so the name is what tells
  Tailscale from an ISP's or a hotspot's interface. Two consequences: a Tailscale interface given
  a custom name is not recognised (the state is `no-tailscale`); and on macOS another VPN that
  uses a `utun` interface with an address in that range would be taken for Tailscale.
- **`PhoneAccess`:** `{enabled, port, state, address?, error?, url?, customUrl?, phones}`.
  `state` is `off`; `listening` (with `address`, the Tailscale address); `no-tailscale` (enabled
  and listening on loopback, but the machine has no Tailscale address yet); `port-in-use`; or
  `error` (with `error`; nothing listens in these last two). While phone access is on the machine
  is looked at again every 10 seconds, so a failed listen is retried, and Tailscale starting later
  or changing its address moves the listener. `url` is the address a pairing QR carries:
  `customUrl` when the user set one (it is there even while phone access is off or nothing
  listens), else `ws://<address>:<port>` while listening. `phones` lists every token but `local`
  (the paired phones, and any token added by hand): `{name, createdAt, pairedBy?}`.
- **`phoneAccess.set`** changes the fields it is given: `enabled` (true or false), `port` (a
  whole number from 1024 to 65535), `url` (`null` or `""` goes back to the default). A `url` is
  trimmed at the ends and then checked as written: at most 300 characters, no spaces or control
  characters, `ws://` or `wss://`, no user name or password, no query or fragment, not port 0. A
  path may stay (a proxy may serve the server under one). A bad field, or params that are not an
  object, is `BAD_REQUEST` and changes nothing. The setting is saved in the local profile's
  `config.json` (`phoneAccess`), applies at once without a restart (running sessions are not
  touched), and survives one. The server does not check that a phone will take the `url`: the
  phone app refuses plain `ws://` to a name such as a MagicDNS `*.ts.net` one, so an address of
  the user's own is `wss://`, or `ws://` with a private IP address (or a `.local` name).
- **`phoneAccess.revoke`** removes the token `name`: its connections close and its push grant
  and waiting pairing codes go, as for any revoked token. A name with no token answers
  `revoked: false` and writes nothing. The `local` token is `BAD_REQUEST`.
- **`phoneAccess.changed`** carries the `PhoneAccess` to every connection signed in with the
  `local` token, whenever it changes: the listener's state, the setting, a phone paired or revoked.
- **Closing:** when phone access goes off, its port moves or the Tailscale address changes, the
  connections that came through the phone listener are closed with code `1001`
  (`phone access is off`). At shutdown they get `daemon.shutdown` and `1001` like any connection.
- **Bounds:** the phone listener takes at most 64 connections at once on each of its two
  addresses. Pairing's limit (5 failed redeems a minute per address) sees a phone that arrives
  through a proxy on this machine, and any process on this machine that dials `127.0.0.1`, as
  `127.0.0.1`: they share one allowance.
- **The desktop** shows **Pair a phone…** on the Local row when its welcome lists `pairing` and
  `phoneAccess`. The panel has the switch (**Allow phones over Tailscale**), the state, the port,
  the address for the phone, and the paired phones with **Revoke**. A pairing code is asked for
  only while phone access is on and there is a `url` to give (state `listening`, or
  `no-tailscale` with a `customUrl`).
- **What a phone can do:** pairing a phone gives it what the user has in Trek on that machine. A
  phone's token on the local server has what any of its tokens has: the `local` capability's
  any-path access, and sessions, each of which is a shell as the user. Only `server.stop` and
  `phoneAccess.*` are kept to the `local` token, and that is a guard rail, not a security
  boundary: from a shell session a phone's token can read `local.json`, edit the config, or call
  `pairing.create`.
- **Limits:** the phone keeps the address it paired with, so if this machine's Tailscale address
  or the port changes, the server is added again on the phone. The phone reaches the server only
  while it runs ("Stop local server on quit" stops it with the app). `TREK_SERVER_PHONE_ADDRESS`
  (a loopback address only) stands in for the Tailscale address in the smokes.

## Background push

Phase 6b, behind the `push` capability. A phone hands each paired server a grant from the user's
push relay (`trek-relay`, `relay/README.md`), and the server posts the phone's attention to the
relay while the phone isn't connected. The relay holds the APNs and FCM credentials; the server
never sees them, nor the phone's push token.

| Method | Params | Result |
|---|---|---|
| `push.setGrant` | `{relayUrl, grantSecret, kinds?: {decisions?, sessions?, prWatch?}, paused?}` | `null` |
| `push.clearGrant` | `{}` | `null` |
| `push.status` | `{}` | `{relayUrl, kinds, paused, active, lastError?, lastPushAt?}` or `null` |

- **Per token:** a grant belongs to the token the connection signed in with (the phone's own
  `phone-<device>`), one per token: `push.setGrant` replaces the one before. It is kept in the
  server's `secrets.json` (0600) under `push:<token name>`, and `push.status` never returns the
  secret. Revoking the token drops its grant. `kinds` default to all on and `paused` to false.
- **The relay address** must be `https://`, or `http://` to this machine's loopback (6a's rule,
  `isLoopbackUrl` in `src/shared/appServerRules.ts`: `localhost`, `127.0.0.0/8`, `[::1]` and
  their forms; a relay on the server's machine, or a test), with no user name, password, query or
  fragment. **Note:** any token can set a grant, so a token can make the server POST (a fixed
  JSON body, its own bearer secret) to any `https://` URL it names: server-side request forgery in
  principle. Tokens are unscoped (each already holds shell-level power on the server's machine),
  so this gives a token holder nothing new; the server never follows a relay's redirect
  (`redirect: 'error'`) and reads nothing of the answer but its status and `Retry-After`.
- **What is pushed:** a new attention entry whose kind the grant has on.
  - `decisions`: a session's `request_decision`, or a workflow's Request decision step waiting
    for an answer (W4b; once per run and step, so a later visit of the same node is pushed again)
    (kind `decision`).
  - `sessions`: a session waiting for the user, in `attention` or `done` (`session-finished`), or
    one whose process exited by itself (`session-stopped`; not one closed, restarted, unloaded or
    moved).
  - `prWatch`: a watched pull request's report (5c-1), as its most pressing event:
    `pr-conflict`, `pr-checks-failed`, `pr-review`, `pr-merged`, `pr-closed`, then
    `pr-checks-passed`. A "can't be read" notice isn't pushed.
  - `promote_to_primary` requests aren't pushed: with no window listening they end at once
    (`no-window`), so there is nothing for a phone to answer later.

  What was already listed when the server started is never pushed.
- **When not:** never while the grant is `paused`, and never while a phone connection signed in
  with that token is open (the phone shows it already). Only connections whose hello says
  `client: "trek-mobile"` (the phone app) count: a desktop window or a web tab signed in with the
  phone's token doesn't hold its pushes back. One push per (token, project, kind) in 30
  seconds, so a burst is one push; the two session kinds count as one kind here, and a session
  push waits 2 seconds first, so a session that exits right after it went "waiting" is pushed
  once, as `session-stopped`.
- **After a disconnect:** an attention entry that arrived while the token was connected (and
  whose kind the grant has on) is remembered, up to 50 per token, with when it arrived. The server
  also notes the last frame it heard from any of the token's phone connections: the hello, a pong
  to its heartbeat ping, or any message (a request, `sys.ping`). When the token's last phone
  connection closes, the remembered entries that are still listed and arrived after that last
  frame are pushed (by the rules above); one heard from after reached an awake app, which showed
  it. iOS suspends an app seconds after it leaves the screen, but its socket stays open until the
  heartbeat drops it (about 45 seconds: three 15-second pings unanswered), so without this a
  decision asked in that gap would never reach the lock screen.
- **The push:** `POST <relayUrl>/v1/push` with the grant secret as the bearer, and only
  `{kind, project: <the project's name>, data: {serverId, projectId, worktreeId?, sessionId?, runId?}}`
  (`runId`: a workflow's decision, whose run the phone opens).
  The relay builds the words from the kind (`relay/README.md`). The relay's answers:
  - `202`: sent. A `202 {accepted: true, paused: true}` means the relay dropped it (the phone
    paused every push there): not counted as delivered (`lastPushAt` unchanged), `lastError`
    says so until the next delivered push.
  - `503` or a network error: retried 3 times (1, 3 and 10 seconds apart, or after the
    `Retry-After` it gave, at most 30 seconds), then recorded in `lastError`.
  - `422` (the push service refused this push), or any other status: not retried; recorded in
    `lastError`.
  - `401`, `404` or `410`: the relay no longer has the grant, or the phone is gone. The server
    keeps the grant's settings without its secret, `push.status` answers `active: false` with
    `lastError`, and the phone takes a new grant. A result for a secret the phone has since
    replaced (with `push.setGrant`) changes nothing.
  - `429`: recorded in `lastError`; that push is dropped.

  Stopping the server aborts the pushes on their way.

## Updating the server

Behind the `update` capability. A trek-server installed from a release tarball replaces itself
with a newer release (`trek-server update`, server/README.md, "Updating"). These methods let a
signed-in client read that server's update state, have it look for a newer release, and have it
install one (the desktop's **Update** on a server's row); the install is the command's own, with
the same checks and the same result.

| Method | Params | Result |
|---|---|---|
| `update.status` | `{}` | `UpdateStatus` |
| `update.check` | `{}` | `UpdateStatus`, after a read of the release feed that is at most 30 seconds old |
| `update.apply` | `{version}` | `{started: true}` |

- **When it is listed:** the server runs from a release tarball's folder on macOS or Linux
  (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), its user can write that folder and
  the folder that holds it, it is not the local server (which is updated with the app), and its
  build has an update key (`UPDATE_PUBLIC_KEYS` in `server/src/update/keys.ts`; a release from
  before the project's signing key has none, and never lists `update`).
  It is decided once, when the server starts. Any other server leaves `update` out of its welcome,
  answers all three methods `NOT_FOUND`, and never sends `update.changed`.
- **`UpdateStatus`** is `update.status`'s and `update.check`'s answer and `update.changed`'s
  payload, always whole:

  | Field | Meaning |
  |---|---|
  | `current` | The version this server is running (the welcome's `daemonVersion`) |
  | `latest?` | A newer release, as the last read of the feed found it. Present only when it is newer than `current` |
  | `state` | `idle`, `checking`, `downloading`, `installing` or `restarting` (below) |
  | `percent?` | 0–100, a whole number: only while `downloading`, and only once the download's size is known |
  | `sessions` | Terminals running on the server now: they close when it restarts |
  | `canRelaunch` | False when this server cannot restart itself into a new version (its Node is older than 22.15): an update is then installed and waits for a restart by hand |
  | `restartNeeded` | The version in the install folder is newer than the one running: restart the server to finish. Derived at each read, so it is true whoever installed it (this server, or `trek-server update` on its machine) |
  | `remoteApply` | False when the server's config leaves installing to `trek-server update` on its machine (`"updates": {"remoteApply": false}`): `update.apply` is refused |
  | `checkedAt?` | When the feed was last read and verified (ISO 8601) |
  | `lastResult?` | How the last update went: `{ok, from, to, at, error?}`, the two versions, when it was settled (ISO 8601) and, when `ok` is false, why (its first 2,000 characters; a longer reason ends in a line that says it was cut). `to` of a failure is the release that was being installed. Usually what the state file records; a failure of the last `update.apply` that recorded nothing is reported from the server's memory instead (below) |

  ```json
  { "type": "res", "id": 7, "ok": true, "result": {
    "current": "0.5.0", "latest": "0.6.0", "state": "idle", "sessions": 3,
    "canRelaunch": true, "restartNeeded": false, "remoteApply": true,
    "checkedAt": "2026-11-14T09:30:12.000Z" } }
  ```
- **`update.check`** reads the latest published release's signed checksums now and answers the
  status after it: `latest` is the release when it is newer than this install, and absent when it
  is not. The state is `checking` meanwhile, then `idle` (an `update.changed` each). A check asked
  for while another is in flight gets that one's answer. The feed is read at most once in 30
  seconds, whoever asks (a client, or the server's own daily check): a check asked sooner reads
  nothing and sends no `update.changed`; it is answered with the status as it is now, so `latest`
  and `checkedAt` may be up to 30 seconds old, or, if that last read failed, refused with the same
  `TOOL_ERROR` again. `CONFLICT` with `details.reason: "busy"`
  while an update is being installed or the server is restarting into one; `TOOL_ERROR` (`Could
  not check for an update: …`) when the feed cannot be read or its signature does not verify:
  `latest` and `checkedAt` then stay as they were. The server runs the same check itself 30
  seconds after it starts and once a day (unless its config says `"updates": {"check": false}`,
  which turns off only that periodic check: `update.check` still reads the feed, since a user
  asked), so a release it finds reaches connected clients as `update.changed` without anyone
  asking.
- **`update.apply {version}`** begins installing the latest release and answers `{started: true}`
  at once; the update goes on after the answer, reported by `update.changed`. `version` is the
  `latest` the user was shown. The refusals, in the order they are tested:

  | Code | `details.reason` | When |
  |---|---|---|
  | `BAD_REQUEST` | | `version` is not a non-empty string |
  | `CONFLICT` | `disabled` | the config says `"updates": {"remoteApply": false}` |
  | `CONFLICT` | `busy` | the state is not `idle`: an update is running ("An update is already running on this server"), or a check is in flight, `update.check`'s or the server's daily one ("This server is checking for an update: try again in a moment") |
  | `CONFLICT` | `stale` | `version` is not the status's `latest` (another release, or none): read the status or check again, and ask the user about that one |

  ```json
  { "type": "res", "id": 9, "ok": false, "error": { "code": "CONFLICT",
    "message": "The latest release is now 0.6.1, not 0.6.0: check again",
    "details": { "reason": "stale" } } }
  ```

  `stale` is tested against what the last read of the feed found. The install reads the feed
  again, and fails (below) if the latest release is another one by then: nothing is ever
  installed that the user was not shown.
- **The states** of an update, each an `update.changed`: `checking` (set before `update.apply` is
  answered, so that event precedes the answer; the feed is read again), `downloading` (with
  `percent` once the size is known), `installing` (the tarball is unpacked, the new version
  proves it runs on this machine with `trek-server selfcheck`, and it is put in the install's
  place), then `restarting`, or back to `idle`:
  - **Failed** (the feed, the download, its sha256, the selfcheck, a release that moved): `idle`,
    with `lastResult` `{ok: false, from, to, at, error}`, `to` being the `version` that was asked
    for. The install is as it was. One failure is not written to the state file: when another
    update holds the install's lock (a `trek-server update` running on the machine, or a lock
    left behind), that update records its own result. The status still carries this attempt's
    failure as `lastResult` (the error names the lock), from the server's memory: until the next
    `update.apply` starts, a check reads the feed successfully, the state file records a newer
    result, or the server restarts.
  - **Installed, and the server cannot restart itself** (`canRelaunch` false, or the new
    version's `bin/trek-server` cannot be run): `idle`, with `restartNeeded: true`. The server
    keeps running `current` until someone restarts it on its machine. `lastResult` is not written
    yet: the new version records it when it starts. If the restart was announced (`restarting`)
    and then could not begin, the `idle` that follows also has `restartNeeded: true`, and a
    `lastResult` `{ok: false, …}` from the server's memory that says why ("trek-server 0.6.0 is
    installed, but the server could not restart into it: …").
  - **Nothing to install after all** (the feed no longer offers a newer release): `idle`, with
    no `latest`.
- **`update.changed`** carries the whole `UpdateStatus`: a client replaces what it holds, never
  merges. It goes to every authenticated connection, whatever it subscribes to: once per change
  of state, once per whole percent of a download (so at most about a hundred for one download;
  none while the size is unknown), and once when an update settles at `idle`. Two changes that
  come from outside an update are sent too, with the state `idle`: `restartNeeded` becoming true
  because `trek-server update` on the machine installed a version this server could not restart
  into (sent when the server refuses that command's restart request), and `remoteApply` changing
  because the config file was edited. `sessions` is not such a change: no event says that a
  terminal opened or closed, so a client reads `update.status` just before it asks the user about
  them. Nothing is replayed to a connection that signs in later: it reads `update.status`.

  ```json
  { "type": "event", "event": "update.changed", "payload": {
    "current": "0.5.0", "latest": "0.6.0", "state": "downloading", "percent": 42, "sessions": 3,
    "canRelaunch": true, "restartNeeded": false, "remoteApply": true,
    "checkedAt": "2026-11-14T09:31:40.000Z" } }
  ```
- **The restart.** Once the new version is in place the server sends `update.changed` with
  `restarting`, then shuts down as it does for a signal, except that it comes back: every
  authenticated connection gets

  ```json
  { "type": "event", "event": "daemon.shutdown", "payload": { "reason": "update", "version": "0.6.0" } }
  ```

  and every socket is closed with code `1001`. Its terminals end. The server then becomes the new
  version, started with the arguments and environment it had, so it listens on the same address
  (on Node 22.15 or later in the same process, with the same process id). Its welcome's
  `daemonVersion` is the new version, and `update.status` there has `lastResult` `{ok: true,
  from, to, at}` and no `latest`. If the new version does not start, its launcher puts the
  previous one back: the welcome's `daemonVersion` is then the old version, and `lastResult` is
  `{ok: false, …, error: "trek-server 0.6.0 did not start; went back to 0.5.0"}`, with `latest`
  still offered. `trek-server update` run on the server's machine restarts a running server the
  same way: its clients get the same `daemon.shutdown` (`reason: "update"`, and the installed
  `version` when the install folder names one), but no `update.changed` before it, since the
  command, not the server, did the installing. When that command installs on a server that
  cannot restart itself, the server refuses its restart request and sends `update.changed` with
  `restartNeeded: true`.
- **What a client does:** read `update.status` at every welcome that lists `update` (nothing is
  replayed, and the server it reconnects to may be another version); take each `update.changed`
  as the new status; read `update.status` again just before asking the user to confirm an install
  (the count of terminals that will close is only as fresh as that read); and after a
  `daemon.shutdown` with `reason: "update"`, show the server as
  restarting rather than disconnected while it reconnects, for a couple of minutes at most, then
  treat it as any dropped connection. The next welcome ends the wait, and the status read there
  says how the update went.
- **Who may ask:** any signed-in connection, as for `pairing.create`: a token already holds
  shell-level power on the server's machine. What can be installed is fixed whoever asks: only
  the latest published release, only when it is newer than the install, and only if its checksums
  carry a signature that a key built into the running server verifies and the tarball has the
  sha256 they name. `"updates": {"remoteApply": false}` in the server's config refuses
  `update.apply` (`disabled`) and leaves installing to `trek-server update` on the machine, which
  it does not affect; `update.status` and `update.check` still answer, and the status says
  `remoteApply: false`. The config is read at each request, so an edit takes effect without a
  restart, and connected clients hear of it (`update.changed`).
- **The desktop** reads `update.status` at each welcome of a server that lists `update` and shows
  a line on that server's row in **Open on server…**: "Update available: 0.6.0" with **Update**
  (or, when `remoteApply` is false, "This server is set to be updated on its own machine: run
  `trek-server update` there." in place of the button, the command set as code), "Checking for an update…", "Downloading 0.6.0… 42%", "Installing 0.6.0…",
  "Restarting into 0.6.0…", "An update is installed. Restart trek-server on that machine to
  finish." (`restartNeeded`), "Update failed: …" with **Try Again** (or **Check Again** when no
  release is offered; shown for a failure of the release that is offered, until the next attempt),
  "Updated to 0.6.0", and, after a check that found nothing, "trek-server 0.5.0 is the latest
  version". "Updated to 0.6.0" is said only by an app that saw the update happen (the server went
  away to update, or this app asked it to install, and it came back running that version), and
  only until that app quits: an app that connects to a server updated earlier says nothing.
  **Update** reads `update.status` first, then asks, in a dialog built from that answer that
  names both versions and says how many terminals close, or that the server cannot restart
  itself; the `version` it then sends is the one the dialog named. If that answer has no `latest`
  any more, or the server is busy, the row says why and no dialog is shown. The app keeps of a
  status only what a status needs (`parseUpdateStatus` in `src/shared/serverUpdate.ts`): versions
  of at most 40 plain characters (a status whose `current` is not one is ignored), `sessions` up
  to 9999, a whole `percent`, an `error` cut to about 2,000 characters, and no control or format
  characters. A click's error on a row goes when the row's update line or connection changes. **Check for Update** (`update.check`) is on
  the row while the server is connected and its state is `idle`. After `daemon.shutdown` with
  `reason: "update"` the row's status says "Restarting to update…" in place of "Disconnected"
  until the server answers again, for at most 2 minutes (`RESTART_GRACE_MS` in
  `src/shared/serverUpdate.ts`); a window open on a project of that server says the same in its
  banner ("Restarting to update… — the server is restarting into 0.6.0; this window reconnects by
  itself") and reconnects when the server is back. The Local server's row has none of this, and the web client and
  the phone app have no update UI.
- **The client SDK** does nothing with these itself: `update.changed` and `daemon.shutdown` reach
  `on('event')` listeners like any event, and a refusal's `details.reason` is on the
  `ClientError`.

## Web client

`trek-server start --web` (or `"web": true` in the config; never `--local`, which is a
usage error) also serves the web client (5c-3): a browser build of the project window
(`npm run build:web` writes it to `server/dist/web-client`, read once at start), on the
same port as the WebSocket. Without it, HTTP answers `426` as before and nothing below
applies. The page talks protocol v2 over the browser's own WebSocket to the server that
served it; it never holds a token.

| Path | |
|---|---|
| `GET /login` | The sign-in form (no script): paste a token. `?next=` (below) rides along as a hidden field. Signed in, it goes to `next` |
| `POST /login` | `application/x-www-form-urlencoded`, field `token`, body at most 4 KiB (else `413` with `Connection: close`, once up to 1 MiB more has been read and dropped; past that the connection is cut). The `Origin` must be this host (else `403`, before the body is read). A listed token: `303` to `next` (a hidden field, below; `/` without it) with the session cookie set. Else `401` and the form again (keeping `next`). The form's action carries `next` in its query as well (`/login?next=…`), so a `429`, answered before the body is read, keeps it too. Each attempt counts as a failure from the moment it is let in until it succeeds, so concurrent attempts are limited too: five from one address in a minute (or fifty from all) and every sign-in is `429` until the minute has passed; a good one releases its count and clears its address's |
| `POST /logout` | Same-origin only (`403`). Ends the session, closes its sockets (`4003`, reason `signed out`), clears the cookie, `303` to `/login` |
| `GET /`, `/p/<projectId>`, `/index.html`, any other path | The page, only with a live session; else `303` to `/login` (`/login?next=%2Fp%2F<projectId>` from a project's page) |
| `GET` a file of the build (`/assets/…`) | Served signed in or not (it is the same code for everyone); `/assets/…` is cached for good (Vite hashes the names). Only the build's own regular files, looked up by exact path (no symlinks; `..` and encoded slashes match nothing): any other `/assets/…` is `404` |
| another method | `405` on any path |

The `Host` header is not checked: on the documented deployment (the server on
`127.0.0.1` behind Caddy) every request and upgrade names the proxy's host
(`dev.example.com`), and the server answers it like any other. A page on a DNS name
rebound to `127.0.0.1` reaches the server too, but never with the session: the cookie is
host-only (`__Host-`), set for the name the browser signed in on, so such a page can load
only the public build and post to the rate-limited sign-in (tokens are 256-bit), and its
sockets have no cookie to sign in with. What it can do is spend the sign-in limit:
failing five sign-ins a minute from this machine's address (fifty from all) keeps new
sign-ins at `429`, a minute at a time, while the page stays open. Open sessions are
unaffected.

**`next`.** A sign-in goes on to `next` only when it is exactly `/` or
`/p/<projectId>` with an id of letters, digits and `-` (the server's ids); anything else
(`//host`, `/\host`, a scheme, `..`, an encoded character) is `/`, so a sign-in never
sends the browser off the site.

**A link from another site.** A browser never sends a `SameSite=Strict` cookie on a
navigation that starts on another site, so a link to the page from elsewhere (a chat, an
issue, another web app) would land on `/login` even when signed in. A `GET` for a page
path (any but a build file) without a live session that is a top-level navigation
(`Sec-Fetch-Mode: navigate`) whose `Sec-Fetch-Site` is `cross-site` or `same-site` is
answered `200` with a tiny page, no script: `<meta http-equiv="refresh"
content="0;url=<path>?r=1">` and a link to the same, where `<path>` is the request's
path when it is `/` or `/p/<projectId>` (`next`'s rule, below) and `/` otherwise; nothing
else from the request is written. The reload is a same-origin navigation, which carries
the cookie. It is one shot: a request carrying the `r` marker is never answered with the
reload page, whatever its `Sec-Fetch-Site` says, so without a session it is `303` to
`/login` as usual (`next` is the path, never the marker). The page drops the marker from
its URL. Any other request (no `Sec-Fetch-Site`, or not a navigation: a fetch, an image,
a frame) never gets it.

**The session.** Signing in makes a random 32-byte id, sent once in
`Set-Cookie: __Host-trek-session=<id>; Path=/; HttpOnly; Secure; SameSite=Strict;
Max-Age=2592000`. Page scripts cannot read it, no other host or path can set it, and a
cross-site request never carries it. The server keeps only the id's sha256, the token's
hash and name, and two times, in memory: a restart signs every browser out. A session
ends 30 days after sign-in however it is used, after 7 days unused (a page load, a
connection, or activity on an open socket, a request or a pong, noted at most once a
minute, is use), when its token is revoked, when the browser signs out, or when it
signs in again (the old one ends). At most 1000 are kept (the least recently used goes
first). However a session ends, its open sockets close (`4003`, reason `signed out`);
the server sweeps expired sessions every hour. `Secure` always: behind the TLS proxy the page is
https, and a browser keeps a Secure cookie from `http://127.0.0.1` or `localhost` too;
on any other plain-http address (`--insecure`) a browser drops it, so no sign-in sticks
(the server warns at start).

**One host name, the web client's alone.** Cookies are not port-scoped: a browser sends
the session cookie to every port on the host name that set it, so any other web server
reached on that name (another service, a dev stack, a worktree's dev server an agent can
edit) sees it and could replay it. No cookie attribute prevents this. Serve the web
client on a host name no other service or dev stack is reached on (its own subdomain
behind the proxy). On loopback, any other local web server the browser visits on
`127.0.0.1` or `localhost` sees the cookie (the server warns at start on a loopback
bind).

**The socket.** With the web client on, an upgrade that carries an `Origin` header
must come from this host (the `Origin`'s host and port equal the `Host` header's, the
`Origin` scheme's default port, 80 or 443, counting as none on either side; the scheme
is not compared, since the proxy terminates TLS), else it is refused with HTTP
`403` before any frame: a page on another site never gets a socket (cross-site
WebSocket hijacking). Clients that send no `Origin` (the app's relay, the CLI, the SDK
in Node) are unaffected. A plugin stream's upgrade (`/<id>/<name>`) also takes exactly
`Origin: null`: the phone app's Simulator page (iOS Simulator S5) is an inline
`about:blank` WebView page, which sends it. Such a socket is never signed in by the
cookie (`null` is not this host's `Origin`), so it needs a token, in its `hello` or an
`Authorization` header; the main socket still refuses `Origin: null`. At `hello`, a frame with no token and no `Authorization` header
is signed in by the session cookie when the upgrade carried this host's `Origin` and the
session is live and its token still listed; the `welcome` is the same as a token's.
Anything else is `4003` as for a bad token.

**Headers.** Every answer carries `Content-Security-Policy: default-src 'self';
script-src 'self' blob:; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src
'self' data:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self';
frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'` (`blob:`
is for an installed plugin's bundle, as a script and not as a worker), `X-Content-Type-Options:
nosniff`, `Referrer-Policy: same-origin` (not `no-referrer`: under it a browser sends
`Origin: null` with the page's own form posts), `X-Frame-Options: DENY`,
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy:
same-origin`; the page and the form `Cache-Control: no-store`.

**What the page leaves out.** The actions that open something on the machine the
browser runs on (Open in VS Code, Reveal in Finder, the folder pickers, the Local
server, `.trekproj` files) are off, as in any window on a server other than this
machine's Local one; making a project needs a folder on the server, picked from the app
or the CLI. Spoken summaries play in the page while this browser is Active (kept in its
local storage, nothing secret). The bell lists what needs the user; the page raises no
OS notifications. Nor does it play alert sounds; two tabs both speak the summaries; the
app settings in one tab's local storage aren't synced to another open tab; there are no
app menu shortcuts, and Close buttons that close an Electron window do nothing; a Local
model's id is typed, as in any server window (the browser lists no models).


## Worktree teardown

Before a worktree is removed, promoted or moved off the server, what runs for it on the server's machine can be torn down by the server, in the same request (capability `worktreeTeardown`, plugins E1). The participants, in this order:
- core's dev stack (`stack:destroy`, once the worktree's stack has run);
- each set-up plugin that takes part (the `env` plugin's Colima VM, `env:destroy`, when its branch has one; not on Windows), whether or not it is on in the project (plugins E3): a plugin switched off for a project still tears down what it made there, and `repo.remove` still asks it.

| Method | Params | Result |
|---|---|---|
| `worktree.teardownPlan` | `{projectId, worktreeId, op}` (`op`: `remove`, `promote` or `move`) | `{items: [{id, label, checked, running?}], unplanned?}`: what each participant would tear down, in the order it would run. `id` is `<participant>:<item>`, `label` what the confirm shows, `checked` its default, `running` true when what it tears down is running now (a client keeps a move that would leave it running from going ahead unticked). A participant whose plan fails or takes over 10 s is left out, and its id is listed in `unplanned` (plugins E3; absent when none was), so a client can wait rather than leave it running. `BAD_REQUEST` for the main checkout or another `op`; `NOT_FOUND` for an unknown worktree |

`worktree.remove`, `worktree.promote` and `move.finish` take `teardown: string[]`, ids from the plan. The server runs them after the operation's own checks and before it, each participant once with its own ids, in participant order.
- An id whose participant is not there is `BAD_REQUEST`, and nothing runs.
- Each chosen participant is asked again first; an id it no longer plans (gone meanwhile) is skipped, and one whose check fails stops the request (`TOOL_ERROR`, `details.reason: 'teardown'`) before anything is torn down.
- A failure ends the request with `TOOL_ERROR`, `details.reason: 'teardown'`, a message naming the step ("Couldn't tear down the dev stack …: …"), `details.tornDown` the labels of the steps already done, and the worktree untouched. Steps before it stay done.
- A failure of the operation itself after its teardown ran (a git error, a `CONFLICT`, git's own `dirty` refusal; any code, any other `details.reason`) carries `details.tornDown` too: the labels of what was torn down, which stays torn down though the operation was not done. It is absent when nothing was torn down.
- The whole teardown has 9 minutes, all its participants together (a minute under the 10 minutes a client waits for the request, `TEARDOWN_REQUEST_TIMEOUT_MS`): one still running when they are up fails as above ("…: no answer in N s"), and one not yet started then is not started.
- One operation at a time per worktree: while one is tearing a worktree down (or a teardown that ran out of time is still finishing), `worktree.remove`, `worktree.promote` and `move.finish` on it are `CONFLICT`, with or without `teardown`. No session or load starts in it from before its teardown until it is removed.
- `worktree.remove {teardown}` without `force` refuses a worktree with changes (`GIT_ERROR`, `details.reason: 'dirty'`) before anything is torn down.
- `worktree.promote` refuses `teardown` with `dryRun` (`BAD_REQUEST`), which runs nothing.
- `worktree.promote` runs the items before it takes the repository's lock (one promote or demote per repository at a time). Another promote or demote of the repository can take the lock meanwhile; ours then fails with `CONFLICT` after its teardown has already happened (the items stay torn down).
- `stack.destroy` on the worktree, and `env.destroy` of its branch's VM, are `CONFLICT` meanwhile too (an older client tears down itself with them).
- `move.unreceive` holds the worktree it removes the same way: while it runs, a promote, remove or move of that worktree is `CONFLICT`, and it is `CONFLICT` while one of them runs.
- `move.finish` runs the items once the source checks unchanged, and refuses `teardown` with `verifyOnly`.

**No `teardown`: nothing is torn down.** A client older than this tears down itself first, and sends none.

## Docker, environments and stacks

Since plugins E2 the `env.*` methods and `env.log` are the built-in `env` plugin's; everything below holds for them as it did.
Since plugins E3 the clients reach them through the plugin's host (untyped `env.<method>` requests),
and core's protocol types no longer list them (`plugins/colima/shared/types.ts` has them).

With the capabilities `docker`, `env` and `stacks`, the server runs these on its own machine,
for any client (phase 5a; before it, the desktop ran them on its own machine, for its Local
server's windows only). They add no power the token did not already grant (a shell as the
server user), and they follow the protocol's rules:

- **Paths come from the server.** A method names a project and a worktree (`worktreeId`) or a
  repository (`repoId`); the server uses the path it stores, which must still pass the path
  allowlist (`PATH_DENIED`), as for `worktree.changes`. No method takes a path.
- **Every other argument is checked** (`BAD_REQUEST`), and none reaches a shell: every command
  is an argument list. A compose action is a name (`up`, `upBuild`, `restart`, `stop`, `down`,
  `pull`) whose arguments the server owns. A container `id` is a container id or name (letters,
  digits, `_`, `.`, `-`, not starting with `-`). A `profile` is a `twb-` environment name. A
  compose service is a name of the same kind. `composeFile` is one or more comma-separated paths
  inside the worktree (not absolute, no `..`, not starting with `-`, no NUL), and each one that
  exists must still be inside the worktree's real path once its symlinks are followed. That check
  limits the client's argument only: the repository's compose content (`include`, `extends`,
  `env_file`, bind mounts, a symlinked default `docker-compose.yml`) is the repository's and is
  not confined, so a client sends `composeFile` only for a file the user chose, and leaves it out
  for the default. `env.up`'s `settings` takes only the environment keys (`enabled`, `cpu` 1–256,
  `memory` 0.5–1024 (GiB, fractional, as colima's `--memory` takes it), `disk` 1–10000 (`cpu` and
  `disk` integers), `networkAddress`, `rosetta`, `composeFile`; `profileKey` is ignored), and its `envVars` only variable names (`[A-Za-z_][A-Za-z0-9_]*`, at most 200, string
  values without NUL, at most 32 KiB each), never, in any case (`path` and `Docker_Host` are
  refused too), `PATH`, `HOME`, `XDG_CONFIG_HOME` or a `DOCKER_*`, `COMPOSE_*`, `BUILDKIT_*`,
  `LD_*` or `DYLD_*` name. `tail` is 1–5000 (default 300); `fileId` and `offset` are non-negative
  integers.
- **A missing tool is an answer.** The calls that answer at once (`docker.list`,
  `docker.container`, `env.list`, `env.ps`, `env.logs`) fail with `TOOL_ERROR`,
  `details.reason: missing`, on a machine without docker or colima, and `env.check` reports
  which one is missing. The long runs that stream their output (`docker.compose`, `env.up`,
  `env.stop`, `env.destroy`) never throw for a tool: one that cannot start ends the run with
  code `-1` (`env.up`: `{code: -1, error}`) and its log says why. Any other failure of a call that
  answers at once is `TOOL_ERROR` with the tool's message.
- **An unreadable registry is not an empty one.** When the server cannot read or parse
  `environments.json` (anything but its absence), nothing is written over it: an empty registry
  would show every VM as an orphan to delete. `env.list` fails with `TOOL_ERROR`,
  `details.reason: registry`, naming the file, and the app shows that message until the file is
  fixed; `env.up` resolves `{code: -1, error}` with the same message before it starts the VM;
  `env.destroy` deletes the VM, keeps the entry and resolves `-1`, its log saying why.
- **Stacks.** A worktree's `docker/stack/stack.sh` runs (through `bash`) only when it stays inside
  the worktree's real path once its symlinks are followed; one that leads out is refused
  (`TOOL_ERROR`). `stack.status` says `available: false` when there is none. One start at a time:
  a `stack.up` while that stack is running, starting or stopping, and a `stack.down` or
  `stack.destroy` while it is starting or stopping, are refused (`TOOL_ERROR`); the client retries.
  `stack.down` and `stack.destroy` Ctrl-C the running `up`'s process group first.
  With `stackLimit`, the project setting `maxRunningStacks` (a whole number, 1 to 50; absent: no limit) caps the
  stacks that are *starting or running* in the project's worktrees, however they were started (a window, an agent,
  a workflow). `stack.up` itself never refuses at the limit: a window's start is allowed (its Stack tab says the project is at its limit and that starting there goes over it), MCP `start_stack` is refused (`BAD_REQUEST`, `<n> of <max> dev stacks are running in this project (its
  limit); stop one or wait`: best effort, two calls at once can both pass), and a workflow's Start stack waits in
  line (see Stack slots). The count is made with one `docker ps` per worktree that has a stack, as `stack.status`
  reads it.
- **Long runs.** `env.up` (a VM's first boot), `docker.compose` (an image build) and
  `stack.down`/`stack.destroy` (each Ctrl-C's a running `up` and waits up to a minute) can take
  minutes; clients give them a long request timeout. A run outlives the connection that asked
  for it: if the link drops, the run goes on, and the client reads the result from the next
  `env.list` or `stack.status`.

| Method | Params | Result |
|---|---|---|
| `docker.list` | `{}` | `ContainerInfo[]` (`docker ps -a`) |
| `docker.container` | `{action: start\|stop\|restart, id}` | `null` |
| `docker.compose` | `{projectId, repoId, action}` | compose's exit code; it runs in the repository's main checkout |
| `env.check` | `{}` | `EnvCheckResult`: colima and docker on the server's PATH (an `ok` answer is kept) |
| `env.list` | `{projectId, repoId}` | `EnvironmentInfo[]`: the repository's environments, and the `twb-` VMs no registry entry names (`orphaned`); a local server also reads, never writes, the other local profiles' registries (`<platform data dir>/local` and `local-*`: each one's `plugins/env/environments.json`, or, for a profile not started since plugins E2, its `environments.json`), and a VM one of them names is not listed |
| `env.up` | `{projectId, worktreeId, settings, envVars?}` | `EnvUpResult`: starts (or creates) the VM of the branch git has checked out (re-read first), then `docker compose up -d` in the worktree |
| `env.stop`, `env.destroy` | `{profile}` | colima's exit code; `destroy` first runs `compose down -v` (for up to a minute) in the registry's worktree while it is there, is one of the projects' worktrees and is inside the path allowlist (outside it, the log says compose was skipped and only the VM goes), then deletes the VM and drops the registry entry |
| `env.ps` | `{projectId, worktreeId, composeFile?}` | `EnvService[]` |
| `env.composeFiles` | `{projectId, worktreeId}` | the compose files in the worktree's root |
| `env.logs` | `{projectId, worktreeId, composeFile?, service, tail?}` | the service's last lines |
| `stack.status` | `{projectId, worktreeId}` | `StackStatus` |
| `stack.usage` (`stackLimit`) | `{projectId, server?}` | `{running, max}`: how many of the project's worktrees have a stack starting or running, and its `maxRunningStacks` (`null`: no limit); `TOOL_ERROR` `unsupported` on a Windows server. `server` (2c-2b), a worker id: that worker's stacks, counted there (home's hub asks the worker's `stack.usageInternal`), against this project's `maxRunningStacks`; absent or `home`: home's own; an unknown id `NOT_FOUND` "no worker `<id>` in this project" |
| `stack.usageInternal` (`workerStacks`) | `{projectId}` | `{running}`: this server's starting and running stacks in the project (a worker's hidden project). Home's link token only (`UNAUTHORIZED` for any other caller) and only in a worker project (`NOT_FOUND` otherwise). INTERNAL_ONLY: home's hub never forwards a client's call, it is the hub's own (the Start stack queue and `stack.usage {server}`) |
| `stack.up` | `{projectId, worktreeId, starter}` | `null`; `stack.sh up` runs detached and outlives the server |
| `stack.down`, `stack.destroy` | `{projectId, worktreeId}` | stack.sh's exit code |
| `stack.log` | `{projectId, worktreeId, fileId, offset}` | `StackLogChunk`: from `offset` in the file `fileId` names (at most 1 MiB), else the last 64 KiB of the current one |
| `worktree.dirty` | `{projectId, worktreeId}` | `boolean`: whether `git status --porcelain`, read now, lists anything (the status poll's `dirty` can be 30 s old); `null` when git cannot read it |
| `worktree.exec` | `{projectId, worktreeId, command, env, timeoutMs, stdin?, callId}` (`worktreeExec`) | `{exitCode, stdout, stderr, timedOut, stopped}`. A worker server only, from the home server's link token only (`UNAUTHORIZED`: "only the home server this worker is attached to can run commands here"), in a worker project (`workerOf`). The home link is the token `server.mintWorkerToken` marks; a link token minted before the mark is accepted by its name (`worker-<name>-<8 hex>`). Runs `sh -c command` in the worktree with `env` (names `TREK_WF_<n>` only, values strings) added to the server's environment and its TREK_* session variables removed; `stdin` is written then closed; stdout and stderr keep their first 64 KiB each. `timeoutMs` is 1 to 7200000 (120 minutes); past it the process group is killed and `timedOut` is true. `callId` (1 to 200 characters) names the call for `worktree.execCancel`; one still running with the same id is `CONFLICT`. The connection closing stops its calls. `BAD_REQUEST` for a missing worktree or a bad field; `NOT_FOUND` for an unknown worktree or a project that is not a worker project |
| `worktree.execCancel` | `{projectId, worktreeId, callId}` (`worktreeExec`) | `null`. Stops that connection's running `worktree.exec` (it answers `stopped: true`, exit code 130 or the signal's); an unknown or finished call is ignored. Home link token only |

A VM is named `deriveProfileName(envRepoKey(repository), branch)` (`plugins/colima/shared/environments.ts`):
the repository's `profileKey` (the `env` plugin's repo setting, mirrored in `environments.profileKey`)
when an import kept one, else its path. The `env` plugin keeps a registry of its VMs
(`<dataDir>/plugins/env/environments.json`, 0600; copied once from `<dataDir>/environments.json`, which
a server before plugins E2 kept, and that file is left as it was). Each stack's log and `up` pid are in
`<dataDir>/stacks/`. The local server takes over the desktop's own files once (`start --local
--import-env-from <app data dir>`; see the server's README): the stacks' files at its first start
(`<dataDir>/stacks.seeded` then says so), the registry when the `env` plugin has none yet.

`docker.log` and `env.log` go only to the connection whose request started the run; another
connection on the same project sees the result through `env.list` and `stack.status`, not the
log. Under backpressure (from more than 4 MiB unsent on the connection until it drains below
2 MiB) their output chunks are dropped, and the next chunk of that run that is sent follows one
`[output dropped: the connection fell behind]` line. A `done` or a `step` event is never dropped.

### Port forwarding (capability `portForward`)

Remote stack port forwarding: the desktop app opens a worktree's running ports on this computer's loopback
(`127.0.0.1:<the same port>`), and each TCP connection made to one travels to the server through its own tunnel
socket; the server connects to `127.0.0.1:<port>` on its own machine and pipes the bytes. A server without the
capability has neither the method nor the route (the app then offers no Forward ports). The capability is kept on
Windows servers: they have no stack block, but compose ports still count.

| Method | Params | Result |
|---|---|---|
| `tunnel.ports` | `{projectId, worktreeId}` | `{ports: TunnelPort[]}` (`{port, label}`): the ports this worktree may tunnel to now, by the allow-list below. The worktree is checked as for `stack.status` (`present`: registered repository, not missing, inside the allowlist); a server without machine services answers `NOT_FOUND`. A stack status or `docker ps` that fails answers `TOOL_ERROR` (`reason: 'missing'` when docker is not installed), never an empty list: the app keeps its last list and its forward |

**The allow-list.** A worktree may tunnel to:

- its dev stack's six-port block (`StackStatus.port` to `port + 5`, labelled `App`, `API`, `Port +2`, `Port +3`,
  `Port +4`, `Admin`), only while that stack is starting or running (never on a Windows server: no `stack.sh`);
- every TCP host port a running container publishes on `0.0.0.0`, `::` or loopback (`127.0.0.1`, `::1`; a bind to
  any other address is not reached by a connect to `127.0.0.1` and is left out) whose compose working dir (the
  `com.docker.compose.project.working_dir` label) is the worktree or below it, both compared by their real paths
  (a worktree whose real path is `/` gets none). Its label is the compose service (`com.docker.compose.service`), or
  `container`. A published range counts its first 100 ports. The list comes from one `docker ps` (running
  containers only); a `docker ps` (or stack status) that fails leaves the list unknown, not empty: `tunnel.ports`
  answers `TOOL_ERROR`, and a tunnel closes `4502` (below).

Nothing else: never a port this server itself listens on (its socket, the phone listener, its MCP endpoint), whatever
the list says, and no other service on the server's loopback.

**The socket.** `GET /_tunnel?projectId=<id>&worktreeId=<id>&port=<n>` upgrades to one tunnel, for one TCP
connection. The path is at the server URL's root: like a plugin stream's, a path prefix on the app's server URL (a
proxy's) is dropped. It is the desktop app's only:

- an upgrade carrying any `Origin` header is refused with HTTP `403` (with or without the web client: a browser page
  never gets one), and the phone listener refuses the path with `403` too;
- the client's first frame is the `hello` (`{"type":"hello", "protocolVersion", "token"}`, or the token in an
  `Authorization: Bearer` header), signed in by a token only, never the web session cookie;
- once the port passes the allow-list (read when the hello arrives; a burst of tunnels to one worktree shares one
  lookup for 2 s) and the server's TCP connection is up, the server sends one text frame, `{"type":"ready"}`; from
  then on both sides send binary frames only (at most 256 KiB each, the socket's `maxPayload`), and either side
  closing closes the other. Binary frames the client sends after its `hello` and before `ready` are buffered (up to
  1 MiB, else `1009`) and written first. The server connects to `127.0.0.1:<port>`, once more on `[::1]` when that
  is refused.

Backpressure: the server stops reading TCP while the socket has more than 1 MiB unsent (until it drains below
512 KiB), and stops reading the socket while TCP's write buffer is full. The socket has the main socket's heartbeat,
except that a tunnel paused for backpressure is not counted dead for unanswered pings.

Close codes, from the server: `4400` a bad query, a first frame that is not a valid `hello` (or an unsupported
`protocolVersion`), or a text frame before `ready`; `4404` a port not on the worktree's allow-list now (or an unknown
project or worktree); `4502` the server could not connect to the port (the service is still starting), or could
not read the allow-list (a failed `docker ps` or stack status: transient, as the app takes it, never final like
`4404`); `4003` a bad token (after 500 ms), or one revoked while the tunnel is open; `4001` no `hello` in 5 s; `1003`
a text frame after `ready`; `1011` a TCP error on the server's side once piped; `1001` the server shutting down.

## Skills

With the capability `skills` (phase 5b), the server lists the skills on its own disk. (Linear and
ElevenLabs, with the server's own keys, are plugins since plugin system phases 1 and 2: see
[Plugins](#plugins).)

| Method | Params | Result |
|---|---|---|
| `skills.list` | `{projectId, worktreeId}` | `SkillInfo[]`: the worktree's `.claude/skills/*/SKILL.md` and `.claude/commands/*.md`, then the server user's `~/.claude` ones; a project one shadows a user one of the same name. Only regular files are read, their first 16 KiB; nothing is listed from a worktree's `.claude` (or its `skills`, `commands`, or a `SKILL.md`) whose real path is outside the worktree |

`skills.list` takes the worktree's path from the server's state and checks it as the worktree
commands do (registered repository, not missing, inside the allowlist).

## Plugins

A plugin (plugin system phase 1) is a feature with its own methods, events, MCP tools, session
prompt and client UI, built into trek-server and the Trek app (`plugins/<id>/`). The welcome lists
the server's (`plugins: [{id, version, defaultEnabled, available?, required?}]`: a client goes by the
server's default, not its own); a server older than plugins sends no `plugins`, and a
client then knows a plugin only by its legacy capability (`voice`), if it has one.

A built-in plugin may run only on some server platforms (plugins E1). Elsewhere the server doesn't set it up, its methods are unknown, and the welcome lists it with `available: false` (a client shows it as missing there).

**Names.** A plugin's methods are `<id>.<name>` and its events `<id>.<event>`, on the same socket.
A method no core handler has goes to the plugin whose id is its prefix; a plugin's id can't be a
core namespace. Its errors reach the client as `BAD_REQUEST`, `NOT_FOUND`, `CONFLICT` or
`TOOL_ERROR` (anything else is `TOOL_ERROR`).

**On or off per project.** A project's `plugins` setting (`project.updateSettings`) is `{<id>:
{enabled: boolean}}`; a plugin it doesn't name uses its default (the voice plugin's is on). Its
methods answer whatever a project's setting (a key or a config is the server's); where it is off,
its MCP tools are not listed (a call is an unknown tool), its MCP instructions, session prompt and
session env variables are left out, and it sends that project no events. A change shows at an agent's next `tools/list`,
and in the prompt of the sessions started after it (the server sends no MCP `listChanged`: an agent
that listed a tool before it was switched off gets an unknown-tool error if it calls it). A server
older than plugins has no per-project setting: its voice (the legacy capability) is on in every project.

<a id="required-plugins"></a>**Required plugins** (plugins A1b). A plugin the welcome lists with
`required: true` (the `claude` plugin) is always on, whatever its default or a project's setting; a
client shows it on and offers no switch. `project.updateSettings` refuses switching it off:
`{<id>: {enabled: false}}` is `BAD_REQUEST` "settings.plugins.<id>: it is always on and can't be
turned off". A `false` that arrives in an import, or one the project already stores and a client
sends back unchanged (an older client sends the whole map), is kept and ignored: the plugin stays on.
A server older than A1b sends no `required`.

**Server-wide changes.** A plugin's key or config set by any client sends `plugins.changed {id}` to
every authenticated connection; one with a legacy capability sends `integrations.changed
{<capability>: true}` too, for clients older than plugins (a client that knows plugins heeds only
`plugins.changed`).

**Project settings** (phase 2). A plugin can own project settings, kept at the top of the
project's settings under the names its manifest declares (`linearWorkspace`,
`azureDevOpsBaseUrl`) and checked by it: `project.updateSettings` takes them as it takes the core
ones, whether or not the plugin is on in the project, and a value it refuses is `BAD_REQUEST` naming
the setting (a 0.2.x client, which sent these unchecked, sees that as a failed save).
`project.import` checks them by kind only, and takes a built-in plugin's keys even where that
plugin didn't load, so an older project still imports.

**Repository and branch settings** (plugins E1). A plugin can declare settings per repository
(`repoSettings`) and per branch (`branchSettings`), each a field name and a kind (`string`: one
line of at most 2000 characters; `text`: at most 100 000; `number`: finite; `boolean`). They are
kept in the project, so every client sees them in its snapshot: `Repository.pluginSettings[<id>]`
and `BranchData.pluginSettings[<id>]`. A branch's move with the branch, and both come with
`project.import` (checked by shape only there and in `move.receive`). In a move, each incoming
plugin's entry replaces that plugin's on the target, and the target's entries for other plugins
stay. A map that would pass the stored limits (more than 1 MB of text in all, or more than 100
values for a plugin; a manifest declares at most 100 fields) is `BAD_REQUEST`, whether a move's
merge or a write would make it. No history is recorded for them. Only a plugin set up on this server takes writes: one registered for another platform
(listed `available: false`) is refused, but its values still come with an import or a move, so
nothing is lost when the project reaches a server where it runs.

| Method | Params | Result |
|---|---|---|
| `repo.setPluginSettings` | `{projectId, repoId, pluginId, values, expected?}` | `null`: `values` replaces the plugin's settings for the repository; `{}` clears them. `expected` (plugins E3): the plugin's values as the client read them (`null`: none); `CONFLICT` (`pluginSettings.<pluginId> changed since you read it`) when they changed, absent no check. `BAD_REQUEST` when no plugin of that id set up on the server declares repository settings, when `values` (or a non-null `expected`) is not an object, or for a field it doesn't declare or a value of another kind |
| `branch.setPluginSettings` | `{projectId, repoId, branch, pluginId, values, expected?}` | `null`: the same for the branch (its `branchSettings`, `expected` compared with the branch's values); an emptied branch entry is removed |

**Ticket trackers** (phase 2). A branch's ticket (`branchData.ticket`) is an id the project's
trackers read: each is a plugin's ticket provider (its ids and URLs, the chip's label, the link
from the project's settings). `set_worktree_ticket` parses through the trackers on in the project
and saves the settings a URL implies; a ticket no tracker on there owns shows as its bare id and
links nowhere. A server older than plugins handled Linear (its `linear` capability) and Azure DevOps
(built in) itself.

| Plugin | Methods, events, tools and settings |
|---|---|
| `voice` | [The voice plugin](plugins/voice/README.md): `voice.*`, `voice.summary`, `speak_summary` |
| `linear` | [The Linear plugin](plugins/linear/README.md): `linear.*`, Linear tickets, `linearWorkspace` |
| `azure-devops` | [The Azure DevOps plugin](plugins/azure-devops/README.md): Azure DevOps tickets, `azureDevOpsBaseUrl` |
| `campsite` | [The campsite plugin](plugins/campsite/README.md): none; client only (hikers for the sessions), listed for its per-project switch |
| `sim` | [The iOS Simulator plugin](plugins/sim/README.md): `sim.*` (a worktree's own simulator: `sim.setOwn`; the boot limit), `sim.device`, `sim.owned`, `sim.agentTouch`, `/sim/stream` (video out, input messages in), the `sim_*` MCP tools, the `sim:destroy` teardown item, `TREK_SIM_UDID`, `projectDevice` |

### Installed plugins

A server also keeps plugins that are not built into Trek (theme plugins), in
`plugins-installed/<id>/` in its data dir: a `manifest.json` with a `client.js`, a `server.js` or
both (a theme: `client.js`); a linked plugin (`trek-server plugin link`, below) has a `link.json`
naming its folder instead. Theme plugins (`"type": "theme"`) and feature plugins
(`"type": "feature"`, below) can be installed. The server stores them and hands them to clients;
it never runs `client.js`.

A **feature** plugin (`"type": "feature"`) has a `server.js` (one bundled CommonJS file of at most 5 MB, which may `require` Node's built-in modules only), a `client.js`, or both. The server runs its `server.js` inside the server's own process (not sandboxed, not a child process) with the plugin contract the built-in plugins get. A `server.js` that fails to load is listed by `plugins.status` with its `reason`; `plugins.retry` loads it again. Installing one is consent to that, so a client should say so before it sends `plugins.install`. It may declare `secrets` (each its id or `<id>-…`), `projectSettings` (of the kind `"string"`) and `requiresServer` (the oldest trek-server it runs on). Its secrets are kept apart from the built-in plugins' keys in `secrets.json`, so one never reads or writes a built-in's key of the same name. It is off in every project until the project's `plugins` setting turns it on. Its welcome entry has `type: "feature"`, `serverSha256` and, with a client bundle, `clientSha256` (also in `sha256`), and `manifestSha256` (of its stored manifest, so a manifest-only change reaches clients). An installed plugin cannot offer agents.

Feature plugins are built with `@gettrek/plugin-sdk` (`packages/plugin-sdk`, whose README has the build and dev loop); `plugins/example-feature` is the reference.

A package (a `.trekplugin` file) is its files as one JSON document: the manifest, and `client` and/or `server` (a theme: `client`). A theme's:

```json
{ "manifest": { "id": "solarized", "version": "1.0.0", "name": "Solarized",
                "description": "A calm theme.", "type": "theme", "contract": 1 },
  "client": "<the text of client.js>" }
```

**The manifest.** A package's manifest is checked by these six fields:

| Field | Rule |
|---|---|
| `id` | A plugin id: lowercase letters, digits and `-`, starting with a letter, at most 32 characters. Refused: `constructor`, a built-in plugin's id, a core namespace (`plugins`, `integrations`, `sys`, `sub`, `mcp`, and the prefix of any core method: `session`, `update`), and the names Windows keeps for devices (`con`, `prn`, `aux`, `nul`, `com1` to `com9`, `lpt1` to `lpt9`) |
| `version` | Semver (`1.2.3`, `1.2.3-beta.1`), at most 64 characters |
| `name` | 1 to 64 visible characters (UTF-16 code units) once trimmed, with no control or invisible (format) characters |
| `description` | The same, 1 to 300 |
| `type` | `"theme"` or `"feature"` |
| `contract` | `1`: the plugin contract's version the bundle was built for |

A theme's manifest that declares `secrets`, `projectSettings`, `legacyCapability` or `legacyBuiltIn` is
refused; a theme's `requiresServer` is dropped (a theme runs no server code). A feature's may declare `secrets` (each its id or `<id>-…`), `projectSettings` (names to `"string"`) and `requiresServer` (semver; refused when this server is older, unless it cannot tell its own version, `0.0.0`, as a build from source may not); it is refused for `legacyCapability`, `legacyBuiltIn` and the other built-in-only fields. Any other field is dropped: the `manifest.json` the server
stores has the six fields (`name` and `description` trimmed) and `"defaultEnabled": false`, plus a feature's declared `secrets`, `projectSettings` and `requiresServer`, and
nothing else, whatever installed it. The manifest is at most 16 KB (as
compact JSON, in UTF-8), `client` (when present) is not empty and at most 1 MB of UTF-8 text, `server` is at most 5 MB, and a package's text
is at most 36 MB (`MAX_PACKAGE_BYTES` in `server/src/plugins/source.ts`: 37,766,144; characters when a client sends it, bytes when it is read from a URL).

Its entry in the welcome's `plugins`:

```json
{ "id": "solarized", "version": "1.0.0", "defaultEnabled": false, "type": "theme",
  "name": "Solarized", "description": "A calm theme.", "contract": 1, "sha256": "9f2c…" }
```

`sha256` is of the bundle's UTF-8 bytes, in lowercase hex. `defaultEnabled` is always false: a
theme is on nowhere until a client picks it, and a feature plugin is off in every project until the
project's `plugins` setting turns it on.

| Method | Params | Result |
|---|---|---|
| `plugins.bundle` | `{id}` | `{sha256, client, manifest}`: the client bundle's text as it is now, its hash, and the plugin's stored, checked manifest (what `plugins.install` kept), which a client uses as the plugin's manifest. A feature plugin with no `client.js` answers `NOT_FOUND` (`No installed plugin with id "<id>"`) |
| `plugins.install` | `{url}` or `{package}` (a `.trekplugin`'s text): one of the two | The plugin's welcome entry. Replaces an installed plugin of the same id |
| `plugins.remove` | `{id}` | `{}` |
| `plugins.status` | `{}` | `{plugins: [{id, version, state, reason?, linked, clientSha256?, serverSha256?}]}`: each installed plugin; `state` is `running` (its server half is set up), `failed` (with `reason`), `clientOnly` (a feature plugin with no server.js) or `theme` |
| `plugins.retry` | `{id}` | The plugin's `plugins.status` entry after loading its server half again; every connection then hears `plugins.changed {id}` |

- `url` is an `https` URL of a package, with no user name or password in it and at most 2,048
  characters. The server reads it with one GET, within 30 seconds, and follows at most five
  redirects, each to an `https` URL without credentials; a 3xx with no `location` is refused. The
  body is UTF-8 text.
- Errors:

  | Code | Method | When |
  |---|---|---|
  | `BAD_REQUEST` | `plugins.bundle`, `plugins.remove`, `plugins.retry` | `id` is missing or not a string (`id is required`), or not a plugin id by its form (`id is not a plugin id`) |
  | `BAD_REQUEST` | `plugins.install` | Both or neither of `url` and `package`; one that is not a string; a `url` that is too long, not a URL, not `https`, or has credentials; one that cannot be read (the connection, the time, a status that is not 2xx, a redirect that is refused, a sixth redirect); a body that is not UTF-8; a package that is too large, not JSON, or not installable (the message names the manifest rule or the size it broke); an `id` that is reserved |
  | `NOT_FOUND` | `plugins.bundle`, `plugins.remove` | No installed plugin has the id. `plugins.bundle` also when the plugin's files were changed on the disk into something that cannot be installed: it is then no longer listed |
  | `NOT_FOUND` | `plugins.install`, `plugins.remove` | The server's config has `"plugins": {"remoteInstall": false}`. Checked before the params |
  | `NOT_FOUND` | `plugins.retry` | No installed plugin has the id, or the server runs no installed plugins |

  A message that names a URL leaves out its user name, password, query and fragment. A `url`
  that is too long, and an `id` that is not a plugin id, are not sent back.
- Any authenticated connection may call them. A server whose config has `"plugins":
  {"remoteInstall": false}` leaves installing and removing to the command on its machine: it does
  not list the `pluginInstall` capability, and `plugins.bundle`, `plugins.status` and `plugins.retry` are still answered (`plugins.retry` loads only what is already installed). The config is
  read at each call and the capability at each welcome, so a client that still holds
  `pluginInstall` from before the config changed gets `NOT_FOUND`.
- After any change to the installed plugins (one added, replaced or removed, or its entry
  different), every authenticated connection gets `plugins.list {plugins}`, the welcome's `plugins`
  as it now is (the built-ins, then the installed ones), and then `plugins.changed {id}` for each
  plugin that changed. That is so whoever made the change: a client, `trek-server plugin` on the
  machine, or an edit in the folder, which a running server notices by watching it (a moment
  later) or, for a `client.js` edited in place, when its bundle is next asked for. The watch is
  not all it relies on: the server also reads the folder again about two seconds after the watch
  starts and then every minute, so a change the watch missed is announced within a minute. A
  server that cannot watch the folder says so in its log, still reads it every minute, and tries
  to watch it again every 30 seconds until it can.
- The server's log names each install and removal a client made: `[plugins] token "<name>"
  installed <id> <version> (sha256 <hash>) from <url>` for a theme, `(client <hash> server <hash>)` for a
  feature plugin (`none` for a half it does not have) (the URL without its query or fragment; `from
  a package` for `{package}`) `[plugins] token "<name>" removed <id>` and `[plugins] token "<name>" retried <id>: <state>` (`<state>` then ` (<reason>)` when it failed). A feature plugin whose `server.js` does not load logs `[plugins] installed plugin <id> not running: <reason>`.
- A folder in `plugins-installed` that cannot be installed (a name that is not its manifest's
  `id`, a broken manifest, a file that is a symbolic link) is not listed; the server's log says why.

`trek-server plugin add <source>` installs a package on the server's machine, from a folder with
`manifest.json` and `client.js` and/or `server.js`, a `.trekplugin` file, or an `https` URL of one, under the same
rules, replacing a plugin of the same id; `trek-server plugin list` prints each installed plugin's
id, version, type and name (`(linked: <folder>)` after a linked one); `trek-server plugin link <folder>` installs nothing: it records the folder (an absolute path outside `plugins-installed`) in the plugin's `link.json`, and a running server reads the plugin from there and reloads it when its files change; `trek-server plugin remove <id>` removes one, or a folder there named
as an id that is not listed (one whose manifest broke; never a symbolic link). They work on the
data dir's folder (`--data-dir`, else the config's `dataDir`, else the platform's; a config that
is there but cannot be read is a warning, and the platform's is used) with no connection to a
server, whatever `remoteInstall` says; one that is running picks the change up by its watch, or
within a minute. The Trek app's local server has a data dir of its own, which none of these
reach: `trek-server plugin add <source> --local` (and `list --local`, `remove <id> --local`)
works on it, with `--local-profile <name>` for a named profile, and takes neither `--data-dir`
nor `--config`.

**How a client uses one.** The Trek app and the web client (theme plugins phase 2) list the themes
in Settings → Appearance. The choice is the client's own, per server and project: the theme's `id`
and the `sha256` the user accepted. A window loads a theme only while its entry's `sha256` equals
the accepted one: it asks `plugins.bundle`, hashes the UTF-8 bytes of exactly the `client` text it
received, and imports the text only if that hash is the entry's. A client keeps `welcome.plugins`
current from `plugins.list`; an entry that carries `type` or `sha256` is never taken for a built-in
plugin of the same id. A `plugins.bundle` that answers `NOT_FOUND`, or a `sha256` other than the
listed one, means the list is about to change: the client waits for the next `plugins.list` rather
than reporting a failure. Trek's clients also ask again by themselves, in case no list follows: up
to 5 times, 3 seconds apart, and report a failure only if the answer is still the same after the
last. A theme whose bundle changed is not applied until the user accepts the
new one. The bundle is one ES module with no imports; it reads React, React's JSX runtime and the
plugin contract from `globalThis.__trekPlugin`, which the window sets first
([the example theme](plugins/example-theme/README.md)).
Where the welcome lists `pluginInstall`, the Trek app and the web client also offer
`plugins.install` (a picked file's text as `package`, or a typed `url`) and `plugins.remove` in
Settings; they check the URL's form and the file's size first, show the server's reason when it
refuses, and take the new list from `plugins.list`, not from the answer.

## Pull request watch

With the capability `prWatch` (phase 5c-1), the server watches a branch's linked pull request
(`branchData.pr`) with the GitHub CLI on its own machine, signed in as the server's user (`gh auth
login`); the server holds no GitHub token. A watch is the branch's `branchData.prWatch`, saved with
the project, so it survives a restart: `{}` until its first poll, then `{seen}`, what that poll saw
(the head commit and checks state, whether GitHub said it conflicts, the newest review or comment
time and how many were at that second). Only a canonical `https://github.com/<owner>/<repo>/pull/<n>`
URL is watched, and only while a worktree has the branch checked out; a watched branch with no
worktree drops its `seen`, so its next poll is a fresh baseline. `project.import` keeps a branch's
`prWatch` (it must be an object) but drops its `seen`.

Every 3 minutes the server runs one `gh api graphql` query for each watched branch, one at a time:
the PR's state, mergeable state, head commit and its first 100 checks, and the author and time of
its newest 100 reviews and comments (no bodies), plus gh's signed-in user. It compares the answer
with `seen`. The first poll is the baseline and reports nothing (unless the PR is already merged or
closed). After that it reports: checks failed (as soon as one has, with their names) or all settled
(a finished check whose conclusion is not a failure, `STALE` included, is settled), once per head
commit; new reviews or comments by anyone but the PR's author and gh's signed-in user (bots
count); a merge conflict when GitHub starts saying so (`UNKNOWN` keeps the last answer); merged;
closed. A report first loads the worktree if it is unloaded (as `worktree.load`: its sessions resume).
It is one prompt queued on the worktree's newest session that has not exited (the last of its
`sessions`; every v2 session runs an agent), saying what changed and which `gh` command shows it, and the
worktree's `prNotice` `{title, text, url, at}` (runtime only, like a status), which the `attention`
topic lists. A failed check's name in the prompt is one line without control characters, at most
100 characters, and at most 10 are named. With the newest session's queue full nothing is queued and
the notice says so; a session that refuses the prompt otherwise (closed meanwhile) passes it to the
next newest; with no session left a new one is started in the worktree, titled `PR <label>` (`PR #12`),
with the prompt as its first message (recorded as Trek's `session.started`), and the notice says
`prompt sent to a new session, PR #12`; one that can't start (the session cap) leaves the notice alone
to report it. After merged
or closed the watch removes itself; the link stays. A failed `gh` call leaves the watch as it was
and is logged once while it lasts; three failures in a row set the worktree's notice to `Can’t be
read: <reason>`, once, and the next good poll withdraws it.

| Method | Params | Result |
|---|---|---|
| `branch.setPrWatch` | `{projectId, repoId, branch, watch}` | `null`. On needs `prWatch` (else `TOOL_ERROR`) and a linked pull request link owned by a PR provider on for the project (else `BAD_REQUEST`); a watch already on keeps its `seen`; a new one is polled at once. Off always works |
| `prWatch.dismiss` | `{projectId, worktreeId}` | `null`: the worktree's notice is cleared (`NOT_FOUND` for an unknown worktree) |
| `pr.resolve` | `{projectId, repoId, input}` (`prResolve`) | `{url, number, label, providerId, headBranch}`: `input` (a link in any form a provider on for the project takes, or a number `12` / `#12` whose repository comes from a link already stored in the repository) read by the first provider that takes it, `url` its canonical link. `headBranch` is the PR's head branch, or `null` when the provider can't tell (GitHub: gh not signed in), git would refuse the name, or a local branch of that name exists and is not the PR's (see `worktree.create`'s `fromPr`); a client then names the branch `pr/<n>`. `BAD_REQUEST` naming what the providers take when none does, or when no PR provider is on for the project; `NOT_FOUND` for an unknown repository |

`branch.setPr` with a different URL, or none, also removes the branch's watch: it watched the old
pull request. The MCP tool `watch_pull_request` turns a watch on or off.

An agent can also read a linked PR at any time with the MCP tool `get_pull_request`, watched or
not. It runs the same query once, compares nothing and remembers nothing, so it never changes
what a watch reports.

## Automations

With the capability `automations`, a project holds scheduled prompts, `Project.automations`
(saved with the project, so they survive a restart, and published on the project topic). On its
schedule the server runs the automation's `prompt` as the first message of a new conversation with
`llm` (the project's Global agent when unset) in the automation's **run tab**, a Global session that
is titled `<name> · HH:MM` in the automation's timezone at each run: the slot's time, or the start
time for manual and missed runs.

**Run tab.** An automation has at most one Global session, the one whose `Session.context` is
`{kind: 'automation', automationId}` (the session's `context`, saved with it; absent on a normal
session; only the server sets it). Each run (scheduled, manual or missed):

- no run tab (never run, or the user closed it): the server starts a new Global session with the
  context, the prompt its first message;
- the run tab is **busy** (`working` or `attention`; an open `decision` unless it is `exited`; or
  its pty is the one a run of this automation started less than 10 seconds ago, by the
  scheduler's clock, since the agent may not have printed yet): the run is
  **skipped**, recorded with `outcome: 'skipped'` and `error: 'previous run still working'`; the
  tab is left alone;
- otherwise (`idle`, `done`, `complete`, `exited`): the server **renews** it: stops its pty if one
  runs (that pty's exit is not recorded), clears its queue, decision and exit code, sets its title
  and agent, and launches the agent as a brand-new conversation (never a resume) with the prompt.
  `Session.id` stays the same, so the tab keeps its place; it gets a new `ptyId`, and a new
  `agentSessionId` (Codex: unset until the new conversation is discovered). The status is `idle`.
  If the agent cannot be spawned the tab shows `exited` with `exitCode` -1 and without an
  `agentSessionId`, so a restart starts a new conversation. The checks that need no pty (the
  project has repositories, its first one's main worktree is not `missing`) are made before the
  running pty is stopped.

**Workflow automations.** With `automationWorkflows`, an automation can run a workflow instead of
sending a prompt: `Automation.workflow` is `{workflowId, worktree?: {repoId, branch}, inputs?}`. Each
run (scheduled, manual or missed) starts a run of that workflow through the engine, as `workflow.run`
does, with no run tab: on the worktree that has `worktree.branch` checked out in the repository
`worktree.repoId` at that moment (none: the workflow allows runs without a worktree), with `inputs`.
The run's `trigger.by` is `automation` for a scheduled or missed run, and `user` or `mcp` (with
`startedBy`, the MCP caller) for `automation.runNow`. The automation's history records `ran` with
`workflowRunId`, or `failed` with the engine's refusal (the workflow off, deleted or no longer Run by
hand, no worktree on the branch, inputs no longer right, `CONFLICT` from a `skip` concurrency setting),
never retried. A workflow automation has no `llm`, and its `prompt` is unused (may be empty).

Deleting an automation leaves its run tab open as a normal Global session (its `context` is
removed). `project.import` drops every session's `context` (automations are not imported). At most one run tab per automation means at most 50 per project.

An `Automation` is `{id, name, prompt, schedule: {cron, tz}, enabled, llm?, createdAt, lastSlot,
missed?, history}`. `schedule.cron` is five fields (minute hour day-of-month month day-of-week), no
names or macros, read as wall-clock time in the IANA timezone `tz`; it must match a date and its
slots must be at least 5 minutes apart. `lastSlot` is the latest slot handled (ran, failed or counted
as missed) and starts at `createdAt`. `history` is the last 20 runs, newest first, each `{at, slot?,
trigger: 'schedule' | 'manual' | 'missed', outcome: 'ran' | 'failed' | 'skipped', sessionId?, error?}`
(`sessionId`: the run tab, for `ran`; `workflowRunId` instead for a workflow automation's); a start that fails, or a skipped run, is recorded (`error`,
at most 200 characters) and never retried. `missed` is `{since,
count}`: the slots that passed while the server could not run them, waiting for the user's answer.

Every 30 seconds the server looks at each enabled automation's slots after `lastSlot` up to now. If
the latest is on time (at most 2 minutes old) it runs, earlier slots in that batch are dropped and
`missed` is cleared; if it is older, all those slots are added to `missed` (nothing runs) and
`lastSlot` moves to the latest. The server checks once as it starts, so downtime is reported at
once. Saving with a changed schedule, or re-enabling a disabled automation, sets `lastSlot` to now
and clears `missed`; disabling clears `missed`. Every "now" (`createdAt`, `lastSlot`, a run's `at`)
is the scheduler's clock.

| Method | Params | Result |
|---|---|---|
| `automation.save` | `{projectId, automation}` | `{id}`. `automation` is `{id?, name, prompt, schedule, enabled, llm?}`: no `id` creates, an `id` updates (`NOT_FOUND` if unknown); `llm` unset or `null` means the project's Global agent. `name` 1-80 characters without control characters, `prompt` 1-20000 after trimming, without control characters other than tab and newline. `schedule.cron` must be valid, match a date and run no more often than every 5 minutes, and `schedule.tz` an IANA timezone, else `BAD_REQUEST`. `llm.provider` must be a known agent that can use Trek's tools (MCP), else `BAD_REQUEST`. With `automationWorkflows`, `workflow` (absent: the stored one stays, so an older client's save keeps it; `null`: a prompt automation) must name one of the project's Run by hand workflows, with `worktree` (`{repoId, branch}`, `repoId` one of the project's repositories) unless the workflow allows runs without a worktree, and `inputs` that a run of it takes now; then `prompt` may be empty or absent and `llm` is dropped. `CAPACITY` at 50 automations per project |
| `automation.delete` | `{projectId, automationId}` | `null` (`NOT_FOUND` for an unknown automation). Its run tab stays, without `context` |
| `automation.runNow` | `{projectId, automationId}` | `{sessionId}` (the run tab), or `{workflowRunId}` for a workflow automation (its refusal is the method's error): runs it now, even when disabled, recorded in `history` as `manual`, leaving the schedule alone. The start's or renew's error is the method's error (e.g. `CAPACITY`) and is also recorded; a busy run tab is `CONFLICT` (recorded as `skipped`). `NOT_FOUND` for an unknown automation |
| `automation.resolveMissed` | `{projectId, run: string[], dismiss: string[]}` | `{started: [{automationId, sessionId?, workflowRunId?, error?}]}`. Clears `missed` on every listed id and runs each `run` id that had one pending (trigger `missed`), `error` when it failed or was skipped (`previous run still working`); ids with nothing pending (or unknown) are ignored, a repeated `run` id runs once, and an id in both lists runs (`run` wins). `BAD_REQUEST` unless both are lists of at most 50 ids |

For the smokes only: `TREK_SERVER_AUTOMATION_TICK_MS` (a whole number of milliseconds, at least
1000) replaces the 30-second tick, and `TREK_SERVER_AUTOMATION_CLOCK_FILE` names a file whose
number (milliseconds since the epoch) is the scheduler's "now", read at each use (`Date.now` when it
can't be read).

For the smokes and tests only: `TREK_SERVER_TICKET_WATCH_MS` (a whole number of milliseconds, at least 1000) replaces
the ticket trigger's 60-second read interval (see [Workflows](#workflows), "Ticket trigger"), and with `workflowExtras` the
60-second interval of the any-ticket trigger's search too (one value for both).

## Workflows

With the capability `workflows`, a project holds no-code processes: node graphs the server runs
step by step. A project's `Project.workflows` (saved with the project and published on the project
topic, like automations) carries each `Workflow`, with its newest run's summary as `lastRun`;
`Project.workflowRuns` lists the summaries of the runs that are `queued`, `running` or `waiting`.
With `workflowRequest`, `Project.pendingDecisions` lists the Request decision steps waiting for an
answer (see The Request decision step), oldest first; absent when none.
With `workflowTriggers` the server also sets three fields on a `Workflow`, which a save neither takes
nor bumps `version` for, and which are absent when cleared: `nextRunAt` (a schedule trigger's next slot, while the
workflow is on), `missed` (`{since, count}`: the schedule's slots that passed while it could not run, as
an automation's) and `lastTriggerProblem` (`{at, text}`: the latest event that could not start a run,
cleared by the next one that does). `scheduleState` is the server's own bookkeeping; clients ignore it.
The runs themselves (with their steps) live in the server's own store, apart from the project, so
step records never grow its patches: newest first, the last 50 ended runs per workflow are kept
(oldest dropped first, and sooner if a project's runs pass 16 MiB), and an ended run's `stdout` and
`stderr` are trimmed to their last 4096 characters. A window showing a run refetches it
(`workflowRun.get`) when its summary's `updatedAt` changes.

**Graph.** A `Workflow` is `{id, name, description?, enabled, version, inputs, nodes, edges,
settings, notes?, frames?, createdAt, updatedAt, lastRun?}`. `name` 1-80 characters, `description` at most 500,
at most 50 workflows per project (`CAPACITY`), 200 nodes, 400 edges and 20 inputs. `version` is 1
on create and bumped by every save that changes the workflow; a save whose stored result would be
identical (same name, description, `enabled` after the server's forcing, inputs, nodes with their
positions, edges and settings) changes nothing: no new `version` or `updatedAt`, no history, and it
returns the current `id`, `version` and `problems`.

- A **node** is `{id, kind, position: {x, y}, config, onError?}`; `id` is a letter then letters,
  digits or `_` (at most 40), unique in the workflow, and read as `steps.<id>`; `config` is an object
  of at most 32,000 characters as JSON (unknown keys are kept).
- An **edge** is `{id, from: {node, port}, to: {node}}`. Each port has at most one edge; nothing
  leads into the trigger.
- **Notes and frames** (the canvas's board, `workflowBoard`): `notes` is `[{id, position: {x, y}, size: {w, h}, text, color}]`,
  `frames` is `[{id, position, size, label, color}]`. `id` 1-40 characters, unique across both lists; `text` at most
  2,000 characters, `label` at most 80 (both may be empty); `w` and `h` 80-4000; `color` one of `yellow`, `green`,
  `blue`, `pink`, `grey`; at most 50 of each. They are visual only: never in problems or a run's `snapshot`. On
  `workflow.save` (and `save_workflow`) a list left out keeps the stored one, `[]` clears it; an empty list is stored
  absent. Changing them changes the workflow (new `version`) but records no `workflow.edited`, as moving nodes.
- **Ports.** Most nodes have one, `next`; `logic.if` has `true` and `false`; `logic.end` has none;
  `decide.ask` has its answer keys and `low_confidence` (below); `decide.request` its option keys,
  then `timeout` when it has a time limit.
  `onError` (absent: `fail`) says what a failing step does: `fail` fails the run, `continue` goes on by
  the step's one port (only for a step with one port), `route` adds an `error` port (not on a trigger
  or End) and leaves by it. The failed step's `steps.<id>.error` holds its message. A trigger can't fail:
  `onError` on it is a warning (`a trigger has no error handling: onError is ignored`).
- **Settings.** `settings.concurrency` is what a run does while another of the workflow is going
  (`queued`, `running` or `waiting`) with the same `concurrencyKey`, the subject worktree's id at
  start (`null` for a run without one): `parallel` runs both, `skip` refuses the new run (`CONFLICT`),
  `queue` holds it as `queued` until the others end, oldest first. The trigger's `allowNoWorktree`
  (`trigger.manual` config) allows runs without a worktree. With `workflowDecide`,
  `settings.decideProvider` (`auto`, `jev` or `agent`; any other value is `BAD_REQUEST`) is the
  provider a new Decide step takes in the canvas; absent reads as `auto` and is stored absent.
  With `workflowStepApproval`, `settings.stepApproval` (boolean; absent = off; anything else is `BAD_REQUEST`
  `settings.stepApproval must be true or false`) makes a run wait before each step (see [Approve each step](#approve-each-step)).
- **Inputs** are what a run is asked for: `{key, label, type, options?, required}`; `key` is a
  lowercase letter then letters, digits or `_` (at most 40), unique, read as `inputs.<key>`; `label` 1-80
  characters; `type` `string` (a run's value at most 10,000 characters), `number`, `boolean` or `enum`
  (`options`: 1-50 distinct non-empty strings). An optional input that is not given reads as empty.

| `kind` | config | outputs (`steps.<id>.…`) | ports |
|---|---|---|---|
| `trigger.manual` | `allowNoWorktree?` | none | `next` |
| `trigger.schedule` (`workflowTriggers`) | `cron` (5 fields; at most every 5 minutes), `timeZone` (IANA), `worktree?` `{repoId, branch}` (the run's worktree; none: the run has none until Create worktree) | none | `next` |
| `trigger.pr` (`workflowTriggers`) | `events`: 1-9 of `checksFailed`, `checksPassed`, `comments`, `conflict`, `merged`, `closed`, with `workflowWrites` `approved`, `changesRequested`, and with `workflowData` `opened`, each once | none | `next` |
| `trigger.task` (`workflowTriggers`) | none | none | `next` |
| `trigger.ticket` (`workflowTicketTrigger`) | `to`: 1-20 status names (the statuses that start it), `from?`: 0-20 status names (empty or absent: any status); each a name of 1-100 characters, trimmed, not a template, no control characters, once per list; `from` and `to` not the same single name. A name the provider doesn't list is no save error. With `workflowExtras`, `scope?`: `linked` (absent: the same) or `any`; with `any`, instead of `to` and `from`: `provider` (a ticket provider plugin's id, `linear`), `statuses` (1-20 status names, as `to`'s) and `assignedToMe?` (yes/no) (see Ticket trigger) | none | `next` |
| `logic.if` | `condition` (an expression) | none | `true`, `false` |
| `logic.end` | `outcome?`: `succeeded` (default) or `failed` | none | none |
| `logic.wait` | `minutes` (1-10080); waits | none | `next` |
| `action.createWorktree` | `repositoryId`, `source?` (`branch` default, or `pr`), `branch` (template) or `pr` (template) (`workflowReviewLoops`): source branch: a worktree already on the branch is used as it is, a local or remote branch is checked out, and only a branch that doesn't exist is created (cut from the default branch); source pr: `pr.resolve` gives the head branch (or `pr/<n>` when the provider gives none), an existing worktree on it is reused or the branch is fetched with `fromPr`, then the PR is linked with `branch.setPr`; the worktree becomes the run's subject. A new worktree's folder (`name`) is the branch's last part (`feature/eng-3150-tester` → `eng-3150-tester`; a bare number such as `pr/8` keeps the whole branch, `pr-8`). A branch that exists only on several remotes is ambiguous and git refuses it; a branch checked out in a missing worktree fails the step until it is restored or removed | `worktreeId`, `branch`, `created` (false when reused), `pr` (the PR link for pr, else null) | `next` |
| `action.startAgent` | `prompt` (template; with a `sessionTypeId` it may be empty), `title?` (template; newlines and tabs become single spaces, then cut to 80 characters), `llm?`, with `workflowTrekSteps` `sessionTypeId?` (a session type's id; absent: none, never `''`) and `where?` (`worktree`, the default, or `global`) (see Trek steps), `reuse?` (boolean), `reusePrompt?` (template) (`workflowSessionReuse`; see Start agents, "Reusing sessions"), `wait?`, `timeoutMinutes?` (1-1440, default 60) | `sessionId`, `status` (`started`, or with `wait` `done` / `complete` / `exited` / `timeout`), with `workflowFindings` `findings` (see Findings) | `next` |
| `action.startAgents` (`workflowAgents`) | `agents` (2-6 `{key, sessionTypeId?, prompt, title?, llm?}`: `key` /^[a-z][a-z0-9_]{0,23}$/ and unique in the step; the rest per agent as Start agent's), `where?` (`worktree`, the default, or `global`), `reuse?` (boolean), `reusePrompt?` (template) (`workflowSessionReuse`; one for all the agents), `wait?`, `timeoutMinutes?` (1-1440, default 60) (see Start agents) | `agents`: `{<key>: {sessionId, status}}` (`status` `started`, or with `wait` `done` / `complete` / `exited` / `timeout`), with `workflowFindings` `findings` (see Findings) | `next` |
| `action.closeSessions` (`workflowSessionReuse`) | `from` (ids of 1 or more Start agent, Start agents or Work through findings steps that run before it on every path, succeeded or not; each once). Closes every session those steps started in this run, across all their passes (only sessions this run started: a tab an earlier step only used stays open); needs no worktree and doesn't wait (see Start agents, "Reusing sessions") | `closed` (number) | `next` |
| `action.workFindings` (`workflowFindings`) | `from` (ids of 1 or more Start agent or Start agents steps that run before it on every path, succeeded or not; each once), `severities?` (1-3 of `critical`, `important`, `minor`, each once; default `critical` and `important`), `where` (`new` or `step`), `stepFrom?` and `agent?` (with `step`: as Send prompt's `from` and `agent`), `sessionTypeId?`, `title?` (template), `llm?` (with `new`), `prompt` (template; `finding.*` in scope), `timeoutMinutes?` (1-1440 per finding, default 60); always waits (see Findings) | `done`, `total` (numbers), `sessionId` (text or null) | `next` |
| `action.sendPrompt` | `from` (the id of a Start agent, or with `workflowTrekSteps` a Run quick button, or with `workflowAgents` a Start agents, step that ran before on every path, whose session gets the prompt), `agent?` (`workflowAgents`; with a Start agents `from`, required: the key of the agent whose session gets it), `prompt` (template), `wait?`, `timeoutMinutes?` (1-1440, default 60) | `status` | `next` |
| `action.shell` | `command` (a shell template, below), `timeoutMinutes?` (1-120, default 10) | `exitCode`, `stdout`, `stderr` | `next` |
| `action.setTag` | `tag` (a tag name, or `null` for none) | none | `next` |
| `action.setNote` | `note` (template), `mode`: `replace` or `append` | none | `next` |
| `action.setTicket` | `ticket` (template: an id or a link) | none | `next` |
| `action.linkPr` | `url` (template: a link or number), `watch?` | none | `next` |
| `action.readTicket` | `ticket` (template): a ticket id or link, parsed as `action.setTicket` parses it (`workflowReadTicket`). Reads the ticket now through the provider that owns its id (the plugin's `TicketWriter.detailsOf`); needs no worktree itself and doesn't change the run's subject (to run it with no worktree, the Run by hand trigger needs Allow runs without a worktree, `allowNoWorktree: true`); no run cache (each pass reads anew). No provider, no key, a tracker failure or a ticket the provider can't see fails the step; a server without reads fails it with `this server can't read tickets or pull requests` | `id`, `url`, `title`, `description` (at most 20,000 characters, longer text is cut and ends `…(truncated)`; the run record keeps one copy per read), `status`, `statusKind`, `assignee`, `assignedToMe`, `labels`, `priority`, `branchName` (the tracker's suggested git branch, `''` when none), `pullRequests` (`{url, state}` with state `open`, `merged`, `closed` or `unknown`, newest attached first, at most 50), `prCount`, `pr` (the newest open one, else the newest, else null). `pullRequests` is a list of objects: it can't go in a template (`{{ steps.<id>.pullRequests }}` fails at run time, as findings items do); use `prCount` and `pr` | `next` |
| `action.setTicketStatus` (`workflowWrites`) | `status`: a status name, 1-100 characters, not a template (see Writes) | `status`, `previous` (text), `changed` (yes/no) | `next` |
| `action.setTicketAssignee` (`workflowTicketAssignee`) | `assignee`: `me`, `nobody` or `person`; `person` (template; with `person`: a name or email, 1-200 characters as written and as rendered) (see Writes) | `assignee`, `previous` (the names, `''` for nobody), `changed` (yes/no) | `next` |
| `action.commentOnPr` (`workflowWrites`) | `body` (template; at most 10,000 characters as written and as rendered) | `url` (the comment's link, `''` when the provider gives none) | `next` |
| `action.quickButton` (`workflowTrekSteps`) | `buttonId` (a quick button's id), `where`: `new`, `global` or `step` (with `workflowExtras` also `globalTab`), `from` and `agent?` (with `step`: as Send prompt's), `tabTitle` (template; with `globalTab`: the title of the open Global tab it runs in), `inputs?` (one template per `{INPUT}` name in the button's text), `llm?` and `title?` (template; `new` and `global`), `wait?`, `timeoutMinutes?` (1-1440, default 60) (see Trek steps) | `sessionId`, `status` (as Start agent's) | `next` |
| `action.customTags` (`workflowTrekSteps`) | `add`, `remove`: lists of custom tag ids, at least one tag in all, none in both (see Trek steps) | `tags` (list of text: the branch's custom tags' names after the step) | `next` |
| `action.speak` (`workflowTrekSteps`) | `text` (template) (see Trek steps) | `played` (yes/no), `windows` (number) | `next` |
| `action.promote` (`workflowPrimary`) | `timeoutMinutes?` (1-1440, default 60: how long it waits for the main checkout); waits (see Promote and Return from primary) | `branch`, `notes` (list of text) | `next` |
| `action.startStack` (`stackLimit`) | `starter?`, `waitUntilRunning?` (default on), `runningTimeoutMinutes?` (1-240, default 30), `timeoutMinutes?` (1-1440, default 60: how long it waits for a slot), `keepRunning?`; waits (see Stack slots) | `slug`, `port` (a number or `null`), `appUrl`, `apiUrl` (`''` without a port), `state` (`starting` or `running`), `started` (yes/no) | `next` |
| `action.stopStack` (`stackLimit`) | none (see Stack slots) | `wasRunning` (yes/no) | `next` |
| `action.returnFromPrimary` (`workflowPrimary`) | none; some Promote must run before it on every path (see Promote and Return from primary) | `worktreeId`, `notes` (list of text) | `next` |
| `action.runWorkflow` (`workflowSubruns`) | `workflowId` (a Run by hand workflow of the project, not this one), `inputs?` (key → template text, number or boolean; text is read as the input's type when the step runs), `wait?`, `timeoutMinutes?` (1-1440, default 60) (see Run workflow): starts that workflow's run on this run's worktree (or none) with `by: workflow` and `startedByRun`; its concurrency applies (`skip`: the step fails; `queue`: the child is queued). With `wait`: a `run` wait until the child has ended and settled; a time limit that runs out fails the step (`timedOut`). Refused: a workflow already on the run's chain of starts, a chain of 10, and (with `wait`) a run holding a main checkout | `runId`, `status` (`started`, `queued`; with `wait` `succeeded`, `failed`, `cancelled`; `timedOut` on a failed step), `error` (text or null) | `next` |
| `decide.ask` (`workflowDecide`) | `mode`, `question` (template), `options`, `yesMeans?`, `noMeans?`, `state`, `context?` (template), `threshold`, `provider`, `agent?` (see The Decide step) | `answer` (a key, or `null`), `confidence`, `reason`, `provider` | the keys (or `yes`, `no`), then `low_confidence` |
| `decide.request` (`workflowRequest`) | `question` (template), `options` (2-6 `{key, label}`), `timeoutMinutes?` (1-10080); waits (see The Request decision step) | `answer` (a key, or `timeout`), `answeredBy` | the keys, then `timeout` when `timeoutMinutes` is set |

With `wait` on, Start agent, Send prompt and Run quick button park the run until the session settles (`done`,
`complete`, `exited`, or gone) or `timeoutMinutes` pass (the step then fails, `status` `timeout`);
Send prompt and a Run quick button in an earlier step's tab wait only once the session has been busy since the
prompt (it may already be `done`); a session that exits (or is stopped) resumes either at once, `exited`. With
`workflowReviewLoops`, a session `done` with an open decision (its agent called `request_decision`) has not settled:
the step waits on. A decision answered starts the agent's next turn, so the step settles only at a `done` after the
session has been busy again (`working` or `attention`); a decision dismissed settles a session that is `done` (or
`idle`: the agent's turn ended and the session was viewed, or went quiet) as `done`, or `complete` as `complete`.
`complete` (the user marked the session complete) always settles: with a decision open, and after an answered decision
whose turn hasn't run yet. Start agents counts each of its sessions the same way (`run.wait.busyNeeded` lists those whose answered
decision still needs them busy again, and with `workflowSessionReuse` the reused ones: a session that took a new prompt settles only once busy with it). With `workflowAgents`, Start agents waits for all of its agents' sessions (see Start agents). With `workflowFindings`, Work through findings waits on its fixer once per finding (see Findings).
The worktree and branch steps need a worktree (the run's, or the one Create worktree made); so do Set
ticket status, Comment on PR, Custom tags, a Run quick button with `where: new`, and with `workflowPrimary` Promote
and Return from primary. Start agent without one starts a
Global session (with `where: global`, always; a run that lost its worktree after a Promote fails it instead, see
Promote and Return from primary). Every change a step
makes (`worktree.create`, tags, note, ticket, pull request link, with `workflowWrites` a ticket's
status and a PR comment, with `workflowTrekSteps` custom tags, and with `workflowPrimary` a promote and a demote) is made as `trek` with the reason `workflow <name> run <id>`.

**Validation.** `validateWorkflow` (`src/shared/workflows/validate.ts`, also the canvas's) gives a
list of problems `{severity: 'error' | 'warning', message, nodeId?, edgeId?, field?}`. The main rules:
exactly one trigger; every edge joins known nodes by a port the source has, at most one edge per
port, none into the trigger; every port of a node the trigger reaches is connected (to the next
step or End); a node the trigger can't reach is a warning; a loop must have a Wait (or a Request decision) in it (an If on `steps.<id>.passes`, e.g. `steps.review.passes >= 3`, can end it); `continue`
only on a step with one port; each node's config values (the table above), each expression and template
checked against what the node can read (below), a Send prompt's `from` (and a Run quick button's with
`where: step`) naming a Start agent (or Run quick button, or with `workflowAgents` Start agents) that succeeded before it on every path (`<Send prompt|Run quick button>
needs that Start agent, Start agents or Run quick button step to run before it on every path`; with a Start agents step `agent`
must name one of its keys: `<step> started several agents; choose which one this step uses`, `<step> has no agent <key>`), with `workflowPrimary` a Return
from primary that some Promote runs before on every path (see Promote and Return from primary), and a node that needs a worktree
(the shell, tag, note, ticket and pull request steps, Custom tags, Promote, Return from primary, Run quick button with `where: new`; one with
`where: step` goes where its named step's tab is, which that step's own check covers) only where the run has one:
when the trigger forbids runs without one, or after a Create worktree that succeeded on every path in. With
`workflowTrekSteps`, `validateWorkflow(draft, refs?)` also takes the project's quick buttons, session types and
custom tags (`workflowRefsOf(settings)`) and checks the steps' references (see Trek steps); with `workflowExtras`,
`workflow.save` adds the project's ticket providers (`workflowRefsOf(settings, ticketProviders)`) and checks an any-ticket
trigger's `provider` (see Ticket trigger).

`workflow.save` never refuses a graph for its problems (a window saves as the user edits): it returns
them, and a workflow with any error is stored `enabled: false`. A malformed draft (a bad id, an unknown
kind, a missing field, a limit above) is `BAD_REQUEST`. With `expectedVersion` (a positive integer) an
update is refused with `CONFLICT` (`the workflow was changed elsewhere (version <stored>, expected
<given>): reload it`) when the stored workflow's `version` differs or the workflow is gone; left out, a
save overwrites whatever is stored. A create ignores it (once it is a positive integer). A run keeps a
snapshot of the graph it started with.

**Expressions and templates.** An `if` condition is an expression: literals (text in `"…"` or `'…'`,
numbers, `true`, `false`, `null`), property paths, `[a, b]` lists (only after `in`), `== != < > <= >=`,
`contains` (text in text, or an item in a list), `in`, `!`, `&&`, `||` and parentheses; no calls. It is
type-checked when saved (the result must be yes/no; `<` and `>` take two numbers or two dates; an enum
is compared only with its own values). Empty (null) is safe: it equals only `null`, so `x != 0` is true
for an empty `x`, and ordering and `contains` with an empty value are false. A template is text with
`{{ path }}` holes: paths only, no expressions. A hole whose value is empty in the run, or an object,
fails the step (a list of text, numbers or yes/no is joined with `, `); `\{{` writes a literal `{{`
in a shell command.

What a node can read (`src/shared/workflows/properties.ts`):

| path | type |
|---|---|
| `worktree.id`, `.name`, `.branch`, `.path` | text; `worktree` is empty when the run may have no worktree |
| `worktree.tag`, `.note` | text or empty |
| `worktree.customTags` | list of text |
| `ticket.id` | text; `ticket` is empty without a ticket |
| `ticket.title`, `.description`, `.status` (`workflowData`) | text (`description` `''` when none; `status` the tracker's name, `In Review`) |
| `ticket.statusKind` (`workflowData`) | `triage`, `backlog`, `unstarted`, `started`, `completed` or `canceled` |
| `ticket.assignee`, `.assignedToMe`, `.labels`, `.priority` (`workflowData`) | text or empty (empty: unassigned; `''`: no name); yes/no (the assignee is the tracker's signed-in user, the key's owner); list of text; `none`, `urgent`, `high`, `medium` or `low` |
| `pr.url`, `pr.watched` | text, yes/no; `pr` is empty without a pull request |
| `pr.number`, `pr.state`, `pr.mergeable` (`workflowData`) | number; `open`, `merged` or `closed`; `mergeable`, `conflicting` or `unknown` |
| `pr.checks`, `pr.failedChecks`, `pr.review` (`workflowData`) | `none`, `pending`, `passing` or `failing`; list of text (the failed checks' names); `approved`, `changesRequested` or `none` |
| `trigger.kind`, `trigger.by` | `manual`; `user`, `mcp` or `trek` (`workflow` with `workflowSubruns`: another run's Run workflow step started it) |
| `inputs.<key>` | the input's type, or empty when optional |
| `steps.<id>.<output>` | the step's outputs (table above); empty-able when the step may have been skipped or failed |
| `steps.<id>.error` | text or empty |
| `steps.<id>.passes` | a number: how many times the step has finished in this run (W8; a loop's passes, counted when the value is read) |

Only steps that ran on every path to the node are readable (`steps.<id>` of a step on one branch of an
`if` is not, after the branches join). A step that may have failed on the way (an `error` edge, or
`continue` on error) has all its outputs empty-able. The values are read when the step starts, so
they follow the worktree as it is then.

**The shell step.** Runs `sh -c` (POSIX; on Windows the `sh` on PATH, e.g. Git for Windows', and
exit code 127 without one) in the subject worktree's folder, with the server's environment less
`TREK_TERMINAL_ID`, `TREK_SESSION_ID` and `TREK_WORKTREE_*` (it is not one of the sessions), and the
run's values added. A value never enters the command's text: each `{{ path }}` becomes the variable
`TREK_WF_<i>` (i = 1, 2, ... in order of the holes), written as `"${TREK_WF_i}"` (`${TREK_WF_i}` when
already inside `"…"`), which the shell reads as plain text. So where the shell could evaluate the
text, a hole is refused (a save problem, and a failed step): inside `'…'` or `$'…'`, in `$( )` or
backticks, in or after a heredoc, in `${ }`, in `$(( ))`, `(( ))`, `$[ ]`, `[[ ]]` or an array
subscript, anywhere in a simple command with `eval`, `let`, `declare`, `typeset`, `local`, `export`,
`readonly` or `trap`; anywhere in a simple command whose command word (after assignments, reserved
words, `command`, `builtin` and `exec`) is `.`, `source`, `read`, `unset`, `alias`, `mapfile`,
`readarray` or `getopts` (they take variable names, whose subscripts the shell evaluates), or
`printf`, `test` or `[` with an unquoted `-v` word (`printf -vNAME` too); and at the start of
`printf`'s first argument (where it reads `-v`); and in two adjacent arguments of `test` or `[`, which
could make one value the operator (`-v`) and the next its variable name. `printf %s {{ x }}`,
`[ {{ x }} = 1 ]` and `[ {{ x }} = {{ y }} ]` render.
Holes in a comment are left alone. What the command does with its own arguments is the author's choice: `sh -c`, `python -c`,
`ssh host …`, `xargs sh -c`, `find -exec sh -c` and an integer `declare -i` variable evaluate them.

The step fails (its `outputs` kept) with a non-zero exit code, or when the command is still running
after `timeoutMinutes` (it is killed), or when stopped (the run was cancelled or ended, or the server
stopped: the step is `stopped`). A missing `sh` or folder is exit code 127. Each of `stdout` and
`stderr` keeps its first 64 KiB (`MAX_SHELL_OUTPUT`, in bytes; the rest is read and dropped). The
step owns the command's process group (POSIX): when `sh` exits, at the timeout, and on cancel, the
group is killed, so nothing started in the background outlives the step (on Windows only the tree
at the timeout or a stop). A long-running server belongs in the worktree's stack, not a step.

**Runs.** A `WorkflowRun` is `{id, projectId, workflowId, workflowName, workflowVersion, snapshot:
{inputs, nodes, edges}, subject, concurrencyKey, inputs, trigger: {kind, by, test, …the kind's fields}, status, steps, wait?, error?, startedBy?, startedByRun?, cancelledBy?, primary?, notes?, findings?, stepApproval?, paused?, startAt?, startedAt, updatedAt, endedAt?}`. `subject` is `{repositoryId,
worktreeId}` or `null`; Create worktree sets it, and with `workflowPrimary` Promote and Return from primary (the main
checkout's id, then the new worktree's) and the automatic return; a dropped hold points it at the worktree that has the
branch, else `null` (see Promote and Return from primary). `concurrencyKey` is the worktree id the run started
on (or `null`) and never changes. `trigger.kind` is the trigger node's kind without `trigger.` (`manual`, `schedule` with `slot`, `pr` with `event`, `checks`, `comments`, `task` with `task`, `ticket` with `from`, `to`, `byWorkflow`). `trigger.by` is the caller's actor for a hand run (`user`, `mcp`, `trek`), else the event's source (`schedule`, `pr`, `task`, `ticket`; with `automationWorkflows`, `automation` for a Run by hand run a workflow automation's schedule started; with `workflowSubruns`, `workflow` for a run another run's Run workflow step started, see `startedByRun`). `trigger.test` is true for a hand run with a test event (a run stored before `workflowTriggers` has none). A `WorkflowRunSummary` (in the
project and in `workflowRun.list`) is `{id, workflowId, status, subject, by, startedAt, updatedAt,
endedAt?, nodeId?, error?, test?, paused?, blocked?}`, `by` the run's `trigger.by` (who started it) and `nodeId` the step it is
on or ended at. `test` (true) marks a test run. `paused` (true, `workflowRunHandling`) marks a paused run. `blocked`
(`PrimaryBlock`), while the run's Promote waits for a main checkout, says why that checkout isn't free (see "Promote and
Return from primary"). `startedBy` and `cancelledBy` are `{terminalId?, sessionTitle?,
reason?, runId?}`: the MCP call that started the run (its `trigger.by` is then `mcp`) or cancelled it, with its session when
the call's `terminalId` named one of the project's and the reason it gave, and `runId` the run that session belongs to
when a workflow's Start agent, Start agents (each of its agents) or Run quick button step opened it (read from the session's `context`, never from the call); only the server
sets them, and a client's run or cancel has none. With `workflowSubruns`, `startedByRun` is `{runId, nodeId, workflowId, workflowName}` on a run a Run workflow step started: the parent run, the step and the parent's workflow (kept as the run's own copy, so the link holds after the parent's workflow is renamed or deleted). A run started over MCP is the calling session's in the project history (`actor` `{kind: 'mcp',
terminalId?, sessionTitle?}`), with its reason; a run an agent cancelled names the cancelling session and its reason
there too, and an MCP run a person cancelled still names its starting session but leaves the starter's reason out. The server cuts a caller's `terminalId` and `sessionTitle` to 200 characters and its `reason` to 500.

`status`: `queued` (held by `concurrency: queue`), `running`, `waiting` (parked on `wait`),
`succeeded`, `failed` (`error` is `<nodeId>: <message>`), `cancelled`. A run goes `queued` →
`running` ⇄ `waiting` → an ended status. It ends `succeeded` at an End step whose `outcome` is not
`failed`; `failed` at a failing step with `onError: fail`, at an End with `outcome: failed`, when a
port leads nowhere, or after 200 steps (`step limit reached (200)`).

A `StepRecord` is `{nodeId, kind, status, inputs?, outputs?, port?, error?, sessionId?, decision?,
answeredBy?, reads?, progress?, approval?, manual?, setAside?, startedAt, endedAt?}`: `status` `running`, `waiting`, `succeeded`, `failed`, `interrupted` or `cancelled`;
`inputs` the node's config with its templates rendered (a shell step: the command text with its
`TREK_WF_i` variables, never their values; a Decide step: `{question, context?}` rendered; a Request
decision: `{question}`); `port` the one it left by; `decision` a Decide step's record (below); `answeredBy` a
Request decision answered over MCP: `{kind: 'mcp', terminalId?, sessionTitle?, reason?, runId?}`; `reads`
(`workflowData`) `{ticket?, pr?}`, when the step's ticket and PR reads were made (ms; see Ticket and PR data). A
`WaitCondition`, `run.wait`, is `{kind: 'session', sessionId, timeoutAt, needsBusy?, busySeen?}`, for Start agents
(`workflowAgents`) `{kind: 'sessions', sessionIds, settled, timeoutAt, busyNeeded?}` (`settled`: the sessions that have, in that order; `busyNeeded`, `workflowReviewLoops`: see above, and Start agents, "Reusing sessions"),
`{kind: 'time', at}`, for a paused run (`workflowRunHandling`) `{kind: 'paused'}` (no timer; see [Handling a run](#handling-a-run)), for a Request decision `{kind: 'decision', question, options, timeoutAt?}`
(`question` rendered), for a Run workflow with `wait` (`workflowSubruns`) `{kind: 'run', runId, timeoutAt}` (the child run; see Run workflow), for a Promote (`workflowPrimary`) `{kind: 'primary', repositoryId, queuedAt, timeoutAt, position?, server?}`
(`position` filled by `workflowRun.get` only, never stored), or for a Start stack (`stackLimit`) `{kind: 'stackSlot', queuedAt, timeoutAt, position?, running?, max?}`
(`position`, `running` and `max` filled by `workflowRun.get` only, never stored; see Stack slots). With `workflowPrimary`, `primary` is `{repositoryId, branch,
mainWorktreeId, at, promoting?}` while the run holds a main checkout (`promoting: true` while the hold is provisional: its
Promote's promote has begun and not yet returned), a Promote's `StepRecord.promotingAt` is when its promote began (ms;
it stays on the record), with `workflowRunHandling` a Return from primary's `StepRecord.demotingAt` is when its demote began (ms; it stays on the record), with `stackLimit` `stacks` is `[{worktreeId, branch, at}]`, the dev stacks the run started and will stop when it ends, a Start stack's `StepRecord.stackStartingAt` is when its `stack.up` began (ms), and `notes` lists what the server did for the run outside its steps, and with `workflowRunHandling` each hand action on it and who took it (see [Handling a run](#handling-a-run)) (the newest 20 kept, each
cut to 500 characters, code points: `MAX_RUN_NOTES`, `MAX_RUN_NOTE`).

With `workflowFindings`:
- `findings` is `Finding[]` in report order, at most 200 (`MAX_RUN_FINDINGS`): `{id, nodeId, pass, sessionId, agent,
  severity, title, detail?, file?, line?, at}`. `id` is `f1`, `f2`…; `nodeId` the step that started the reporting session
  (its `context.nodeId`); `pass` that step's record index in `steps`; `agent` a Start agents agent's key, else the record's
  tab title (`inputs.title`), else the node id; `severity` `critical`, `important` or `minor`; `title` 1-200 characters,
  one line; `detail` at most 4000; `file` at most 500; `line` 1 or more; `at` ms. Nothing removes a finding, and the store
  keeps the findings it has whenever a run is saved (a copy read before a report never drops it).
- A Work through findings step's `StepRecord.progress` is `{index, total, ids}`: the finding it is on (0-based; `total`
  once all are done), how many it works through, and which (`ids`: the run's finding ids, in the order worked). The list
  is fixed by id on the step's first pass, so a finding reported later, even in the same millisecond, never shifts it.
  A failed step keeps its `progress` and its `outputs` (`{done, total, sessionId}`; `done` 0 and `sessionId` null when it
  failed before any session).

Cancelling (`workflowRun.cancel`) ends the run `cancelled` and its current step with it: a running shell
command is killed. After a server restart the engine recovers each unfinished run (`recover()`; runs a client started
before it, which the engine is already moving or has armed, are left alone), having first rebuilt
`Project.workflowRuns` and each workflow's `lastRun` from the store: waiting runs are re-armed (a
session that settled meanwhile, is gone, or that no agent runs, as every session is after a restart
until it is resumed, resumes the run at once, the last as `exited` (one marked `complete` keeps
`complete`, unless a Send prompt or Run quick button (in an earlier step's tab) wait still needs it to take up the prompt); a wait whose time or timeout has
come likewise; a Request decision without a time limit waits on); a queued run starts when its turn comes; a running run whose step
has no side effects (If, End, Wait, Decide, Request decision, the trigger) goes on by running that step again; one whose step acts
outside the run (everything else) fails, the step `interrupted` with `the server stopped during this
step`. With `workflowPrimary`, a running Promote whose promote hadn't begun goes back to waiting in line instead, and
runs that end holding a main checkout give it back (see Promote and Return from primary). With `stackLimit`, a Start stack that was only waiting for a slot, or looking for one (no `stackStartingAt`), goes back in line with its `queuedAt` and time limit; one whose `stack.up` had begun is `interrupted` (`the server stopped during this step`), the run fails, and the stacks it lists are stopped; runs that ended with stacks still listed have them stopped after recovery (see Stack slots). With `workflowAgents`, a `sessions` wait is re-armed with the sessions it had settled still settled; each of the others that has settled, is gone, or that no agent runs settles then. With `workflowFindings`, a Work through findings step waiting on its fixer fails then (`the fixer session ended at finding <i> of <n>`, its `progress` and `outputs` kept: no agent runs the fixer after a restart, so nothing can be sent to it again); one stopped while running (sending a finding) is `interrupted`, as any step with side effects.

| Method | Params | Result |
|---|---|---|
| `workflow.save` | `{projectId, workflow, expectedVersion?}`. `workflow` is `{id?, name, description?, enabled, inputs, nodes, edges, settings}`: no `id` creates, an `id` updates (`NOT_FOUND` if unknown) | `{id, version, problems}`. `BAD_REQUEST` for a malformed draft or an `expectedVersion` that is not a positive integer, `CAPACITY` at 50 workflows, `CONFLICT` for an update whose `expectedVersion` differs from the stored `version` (or whose workflow is gone). `lastRun` is kept; a save whose problems include an error stores `enabled: false`; a save identical to the stored workflow keeps its `version` and `updatedAt` |
| `workflow.delete` | `{projectId, workflowId}` | `null`; its runs are removed. `NOT_FOUND` for an unknown workflow, `CONFLICT` while a run of it is queued, running or waiting (cancel it first) |
| `workflow.run` | `{projectId, workflowId, worktreeId?, inputs?, trigger?, stepApproval?}` | `trigger` (`workflowTriggers`) is a test event for a workflow whose trigger is not Run by hand: a schedule's `{slot}`, a PR's `{event, checks?, comments?}` (`event` one of the trigger's events), a task's `{task: {id, title, description, branch}}`, a ticket trigger's `{from, to, byWorkflow?}` (`workflowTicketTrigger`: status names, not blank, of at most 100 characters, with no control characters, `to` one of the trigger's `to` names, `from` one of its `from` names when it has any, `byWorkflow` true or false, default false; the worktree must link a ticket: `this worktree has no linked ticket`), and with `workflowExtras` an any-ticket trigger's `{ticket: {id, status, title?, url?}}` (`id` not blank, at most 100 characters, no control characters, stored trimmed; `status` one of the trigger's `statuses`; `title` at most 500 characters and `url` at most 2000, absent: `''`; no other `ticket` field: `no test event field named ticket.<name>`; the run needs no worktree, and one given needn't link a ticket: the linked check is for linked triggers only); Run by hand takes none (`{}` or `null` too). A missing or malformed test event, or one with a field its kind does not have, is `BAD_REQUEST` (`this workflow's trigger needs a test event`, `no test event field named <name>`). `{runId, status}` (`running`, or `queued`) as soon as the run has started, not ended. `worktreeId` (`null` or absent: none) names a worktree of the project, its repository is found by the server. `BAD_REQUEST` for a disabled workflow, one with problems, no worktree where the trigger needs one, a worktree with no branch checked out (`the worktree has no branch checked out`), or bad `inputs` (a key that is not an input, a missing required one, the wrong type); `NOT_FOUND` for an unknown workflow or worktree; `CONFLICT` for `skip` while another run is going; `TOOL_ERROR` when the server runs no workflows; `stepApproval` (boolean, `workflowStepApproval`) overrides the workflow's `settings.stepApproval` for this run, and not a boolean is `BAD_REQUEST` |
| `workflow.resolveMissed` | `{projectId, workflowId, action}` (`workflowTriggers`): `action` `runOnce` or `skip` | `null`: `missed` is cleared, then `runOnce` starts one run for the latest missed slot (a start that is refused is kept as `lastTriggerProblem`). `BAD_REQUEST` for another action; `NOT_FOUND` for an unknown workflow; `TOOL_ERROR` when the server runs no workflows |
| `workflowRun.list` | `{projectId, workflowId?, limit?}` (1-200, default 50; else `BAD_REQUEST`) | `{runs: WorkflowRunSummary[]}`, newest first, active ones included |
| `workflowRun.get` | `{projectId, runId}` | `{run: WorkflowRun}`; `NOT_FOUND` for an unknown run |
| `workflowRun.cancel` | `{projectId, runId}` | `null`; `NOT_FOUND` for an unknown run, `BAD_REQUEST` when it has ended |
| `workflowRun.answer` | `{projectId, runId, nodeId, step, key}` (`workflowRequest`); `step` the waiting step's index in `run.steps` (`PendingWorkflowDecision.step`) | `null`, once the run has left the step by `key`'s port (the run is no longer `waiting` when the answer arrives). `BAD_REQUEST` for a missing param, a `step` that is not a whole number from 0, a `key` longer than 30 characters (`key is longer than 30 characters`), or a `key` that is not one of the step's options (`<key> isn't one of the options`); `NOT_FOUND` for an unknown project or run; `CONFLICT` when the run has ended (`the run already <status>`) or is not waiting for a decision at `nodeId` on step `step` (`already answered`: the first answer wins, and a click meant for a loop's earlier visit to the node does not answer a later one); `TOOL_ERROR` when the server runs no workflows or its engine has stopped (`the workflow engine is stopped`) |
| `workflowRun.pause` | `{projectId, runId}` (`workflowRunHandling`; see [Handling a run](#handling-a-run)) | `{run}`, the run as it is now, `paused` set: its current step goes on, and the run holds before its next one. `CONFLICT` for a queued run (`a queued run hasn't started: cancel it instead`), an ended one (`the run already <status>`), or one already paused (`the run is already paused`); `NOT_FOUND` for an unknown project or run; `TOOL_ERROR` when the server runs no workflows or its engine has stopped (`the workflow engine is stopped`) |
| `workflowRun.resume` | `{projectId, runId}` (`workflowRunHandling`; see [Handling a run](#handling-a-run)) | `{run}`: `paused` cleared, and a run held before its next step goes on. `CONFLICT` when the run isn't paused or has ended (`the run isn't paused`); `NOT_FOUND` for an unknown project or run; `TOOL_ERROR` when the server runs no workflows or its engine has stopped (`the workflow engine is stopped`) |
| `workflowRun.completeStep` | `{projectId, runId, step, port?}` (`workflowRunHandling`; see [Handling a run](#handling-a-run)); `step` the run's current record's index in `run.steps` (its last, `running` or `waiting`); `port` a way out of the step's node | `{run}`: the record ends `succeeded` by `port` and the run goes on. `CONFLICT` for a queued run (`a queued run hasn't started: cancel it instead`), an ended one (`the run already <status>`), a run held before its next step (`the run is paused before its next step: resume it first`), a `step` that isn't the run's last record or isn't `running` or `waiting` (`that step is no longer the one the run is on`), and while the step's change can't be stopped half-way: a Promote moving the branch into the main checkout (`the step is moving a branch into the main checkout and can't be stopped half-way: wait for it`), a Return from primary moving it out (`the step is moving the branch out of the main checkout and can't be stopped half-way: wait for it`), or a Start stack's `stack.up` itself (`the step is starting a dev stack and can't be stopped half-way: wait for it`; its running poll can be acted on); `BAD_REQUEST` for a `step` that is not a whole number from 0 (`step must be a whole number from 0`), a `port` longer than 30 characters (`port is longer than 30 characters`), no `port` when the node has several ways out (`choose how the step goes on: <ports>`), one that isn't among them (`<port> isn't one of the step's ways out: <ports>`), or a node with none but `error` (`this step has no way out to go on by`); `NOT_FOUND` for an unknown project or run; `TOOL_ERROR` when the server runs no workflows or its engine has stopped (`the workflow engine is stopped`) |
| `workflowRun.failStep` | `{projectId, runId, step}` (`workflowRunHandling`; see [Handling a run](#handling-a-run)) | `{run}`: the record fails (`marked failed by you`, or `marked failed by an agent` over MCP) and its node's On error applies (the run may have ended `failed`). Refusals as `workflowRun.completeStep`'s (the step ones) |
| `workflowRun.retryStep` | `{projectId, runId, step}` (`workflowRunHandling`; see [Handling a run](#handling-a-run)) | `{run}`: the record ends `cancelled` and set aside, and the step runs again in a new record. Refusals as `workflowRun.failStep`'s |
| `workflowRun.runFrom` | `{projectId, runId, step}` (`workflowRunHandling`; see [Handling a run](#handling-a-run)); `step` any record the run reached that isn't set aside | `{run}`, `running` again from that record's node. `CONFLICT` for an active run (`the run is still going`), one that ended `succeeded` (`only a failed or cancelled run can run again`), one whose cancelled Promote, Return from primary, Start stack or Stop stack is still in flight (`the run is still stopping its last step: try again in a moment`), one that still holds a main checkout, still lists dev stacks, or still has give-back work pending on a worker (`the run is still giving back its main checkout or stopping its dev stacks: try again in a moment`), and, unless the workflow's concurrency is `parallel`, another active run of the workflow on the same concurrency key (`another <name> run is active on this worktree`, or `in this project` for a run whose key is `null`: it started without a worktree); `BAD_REQUEST` for a `step` that is not a whole number from 0 (`step must be a whole number from 0`), set aside or past the last record (`choose a step the run reached that is not set aside`), a run at its step limit (`the run has reached its step limit (200)`), a workflow that is off (`the workflow is off: turn it on first`) or has error problems (`the workflow has problems: <first problem>`), a node no longer in it (`<nodeId> is no longer in the workflow`), and a worktree with no branch checked out (`the worktree has no branch checked out`); `NOT_FOUND` for an unknown project, run or workflow, and a run whose worktree is gone (`the run's worktree is gone`); `NOT_CONNECTED` when that worktree's worker is offline (`<server> is offline`); `TOOL_ERROR` when the server runs no workflows or its engine has stopped |
| `workflow.decideStatus` | `{projectId}` (`workflowDecide`) | `DecideAvailability` `{jev, agents, defaultAgent}`: `jev` whether the project's decision provider (the TypeSafe plugin, on there) has a key; `agents` the ids of the agents on there that answer Decide steps; `defaultAgent` the project's (else the server's) default agent when it is one of them, else `null`. `NOT_FOUND` for an unknown project. A client asks again on `plugins.changed` and when the project's settings change (plugins or agents switched on or off, the default agent) |
| `workflow.ticketStatuses` | `{projectId}` (`workflowWrites`) | `{provider, statuses}` or `{unsupported}`. `provider` is the name of the ticket provider that lists them (`Linear`): the first one on in the project whose plugin can list statuses; `statuses` are `TicketStatusChoice` `{name, kind?, color?, teams}` (each name once, `teams` the teams that have it, in the provider's order). `unsupported` says why there is no list: `no ticket provider is on`, `<provider> can't set statuses yet` (Azure DevOps), the provider's own words (`Linear has no API key: add it in Settings → Plugins → Linear`), or `<provider>: <error>`. A provider's failure is never an error of the call. `NOT_FOUND` for an unknown project. Read only; the client asks when a Set ticket status step's inspector opens |
| `workflow.ticketSearchProviders` | `{projectId}` (`workflowExtras`) | `{providers: TicketSearchProvider[]}`: each ticket provider on in the project (in the registry's order) as `{id, name, canSearch}`: its plugin's id (`linear`) and name (`Linear`), and whether its plugin's writer has `search` (Linear yes, Azure DevOps no), so a ticket trigger for any ticket can use it. `[]` when none is on. `NOT_FOUND` for an unknown project. Read only and asks no provider; the desktop asks when a ticket trigger's inspector opens (linked or any) |

**The Decide step.** With `workflowDecide`, a `decide.ask` node (palette group Decide) asks a
question and branches on the answer. Its config is `{mode, question, options, yesMeans?, noMeans?,
state, context?, threshold, provider, agent?}`. `mode` is `choice` (2-20 `options` `{key,
description}`), `yesno` (ports `yes`, `no`; `yesMeans` and `noMeans` say what each means) or
`score` (2-10 levels, lowest first). A key is `^[a-z][a-z0-9_]{0,29}$`, unique, and not
`low_confidence` or `error`. `question` and `context` are templates; `state` lists at most 50
property paths the step can read, sent as `{"<path>": value, …, "context"}` (a path with no value in
this run is `null`; `context` only when it renders to text; a top-level text value, and the context, longer than
20,000 characters is cut there and ends `…(truncated)`; text nested in a list or object is not cut). Its ports are the keys (or `yes`, `no`), then `low_confidence`, the one port that may be
left unwired. Its outputs are `answer`, `confidence` (the probability of the chosen answer, 0-1),
`reason` (the agent's sentence; empty for Jev) and `provider` (`jev` or `agent`).

`provider` is `auto`, `jev` or `agent`. `auto` asks Jev while the project's decision provider has a
key, else the agent, and falls back to the agent once when the Jev call fails or its answer can't be
read (never after the run is cancelled or stopped). `jev` with no key fails the step with `Jev needs a TypeSafe key (Settings →
Plugins → TypeSafe)`; a failed Jev call fails it with `Jev: <error>`. `agent` names an agent with the
decide hook (absent: the default agent when it has one, else `claude`); an agent without it, or off
in the project, fails the step with `<id> can't answer decisions`. After a fallback, every agent
failure's message ends `(after Jev failed: <error>)`. The server does not refuse a save or a run for these: the canvas
shows them as problems from `workflow.decideStatus`.

Jev is asked over HTTPS (`POST https://api.typesafe.ai/v1/systemone`, model `jev-latest`) with plain `fetch`, 30 s
an attempt, up to 3 attempts (waiting 1 s, then 4 s) on 429, any 5xx, a time-out or a network error
(the last error then ends `(tried 3 times)`); a 401 fails at once with `TypeSafe rejected the key`, any other refusal with `TypeSafe refused the
question: <message>`. The agent is asked once through its plugin's decide hook (Claude: `claude -p`,
no tools, no MCP), run through the user's login shell (`$SHELL -ilc`, with `set +m` first for POSIX
shells, so the step can stop all of it; on Windows the agent's line runs as it is) with the prompt on stdin, in the run's worktree (or a temp
folder), for at most 2 minutes. Its reply must be `{"answer", "confidence", "reason"}`; an invalid
one is asked again once, saying what was wrong. Still invalid, the step leaves by `low_confidence`
when that is wired (`answer: null`, `confidence: 0`, `reason` the problem), else fails with `the
agent gave no valid answer: <problem>`. A confidence under `threshold` (strictly less; default 0.6)
leaves by `low_confidence` when it is wired, else by the answer's port.

The step's `StepRecord.decision` is `{provider, agent?, fellBack?: {from: 'jev', error},
probabilities?, usage?: {inputTokens, outputTokens}, lowConfidence, state}`: `agent` the agent that
answered (or would have), `probabilities` and `usage` Jev's, `lowConfidence` whether the confidence
was under the threshold (also when the port was unwired) or an invalid reply took `low_confidence`, `state` what was sent. It is kept on a
failed step too, and never holds the key. The step has no side effects: after a server restart it
runs again.

**The Request decision step.** With `workflowRequest`, a `decide.request` node (palette group
Decide) asks the user to choose. Its config is `{question, options, timeoutMinutes?}`: `question` a
template, `options` 2-6 `{key, label}` (a key as for Decide, unique, and not `timeout` or `error`; a
label 1-60 characters once trimmed), `timeoutMinutes` a whole number from 1 to 10080. Running it
renders the question (trimmed and cut to 1000 characters, ending `…`; an empty one fails the step with
`Question is empty in this run`) and parks the run, `waiting` with `{kind: 'decision', question,
options, timeoutAt?, gate?}` (labels trimmed); the step's `inputs` are `{question}`. The project's
`pendingDecisions` then lists a `PendingWorkflowDecision` `{runId, workflowId, workflowName, nodeId,
step, question, options, worktreeId, since}` (`step` the waiting step's index in `run.steps`,
`worktreeId` the run's subject or `null`, `since` when the step started), oldest `since` first (then
by `runId`), and the `attention` topic an entry for it (see the topic's row). A client answers with
`workflowRun.answer`: the run leaves by that key's port, with outputs `{answer: <key>, answeredBy}`,
`answeredBy` the answering client's kind (`desktop` for a window, which sends none; `web` or
`phone`), as its `hello` declares it: a label for who answered, not proof of it; `mcp` for
`answer_workflow_decision`, whose session and reason the step keeps as its own `answeredBy`. With `timeoutMinutes` and no answer by then, it leaves by `timeout` with `{answer:
'timeout', answeredBy: ''}`. Cancelling the run clears it. After a server restart it waits on (its
timeout re-armed, or due at once). The MCP tool `answer_workflow_decision` answers it too (see
[MCP (trek-dev) on the server](#mcp-trek-dev-on-the-server)). A loop through a Request decision needs no
Wait, since the step waits for a person each time; but a failing Request decision (an empty question)
with `onError: route` whose `error` port leads back round the loop does not wait, and goes round until
the run fails at the step limit. The step has no side effects.

**Triggers** (`workflowTriggers`). A workflow has one trigger. Run by hand starts from `workflow.run`;
the others start on an event, through the server, as their `by` (`schedule`, `pr`, `task`, `ticket`), with no
inputs (a workflow whose trigger is not Run by hand may not have required inputs:
`An event can't fill <label>: make it optional`).
- A schedule trigger follows automations' rules. Every 30 seconds the latest slot since the last one
  handled runs if it is at most 2 minutes old. Older slots add to `missed`, which the client offers to
  answer with `workflow.resolveMissed`; a later slot that runs on time clears it too (automations' rule), so
  the missed-runs prompt can go away by itself. A save that turns the workflow on or
  changes its cron or time zone starts counting from then.
- A PR trigger starts on each of its `events` on any pull request linked to a branch of the project that
  has a worktree; the run's worktree is that one. A PR event on a branch with no worktree starts nothing
  (the server logs it). While the project has an enabled PR-triggered workflow, the server polls every
  such linked PR, watched or not, every 3 minutes: one read from the PR provider per linked branch that has a
  worktree, per round. An unwatched one gets no prompt, notice or push, and merged or closed ends its polls until the
  link changes or the polling pauses (no PR-triggered workflow on) and starts again. A PR's first poll since the server started, watched or not, starts nothing (a watched PR
  still reports a merge or close found then to the user, as before), so what changed while the server
  was down starts nothing. A PR that goes from watched to unwatched, and a pause while no PR-triggered
  workflow is on, each lose at most one round of changes.
- A task trigger starts from `task.start {workflowId}` on the task's new worktree.
- A ticket trigger (`workflowTicketTrigger`) starts when a ticket linked to a worktree changes status (see Ticket trigger);
  with `workflowExtras` and `scope: 'any'`, when any ticket of a provider enters one of its statuses, with no worktree.

An event that cannot start a run (the workflow off, invalid or busy, its pinned worktree gone) is kept as
`lastTriggerProblem` and is not retried. Only an event's start clears it: a hand run, a test event's
included, leaves it as it is. A run's expressions read `trigger.kind`, `trigger.by`,
`trigger.test` and the kind's own fields: a schedule's `trigger.slot`; a PR's `trigger.event`,
`trigger.checks` (failed checks' names) and `trigger.comments` (new comments); a ticket's `trigger.from`, `trigger.to`
(status names) and `trigger.byWorkflow`, or for any ticket (`workflowExtras`) `trigger.event` (`entered`) and
`trigger.ticket` (`{id, status, title, url}`). A task trigger also gives
`task.id`, `task.title`, `task.description` (the task's details) and `task.branch`.

**Writes** (`workflowWrites`). Three steps act outside Trek, through the plugins on in the project; core
picks the provider that owns the subject worktree's linked ticket id (`TicketProvider.owns`) or pull
request link, and names no tracker or host.
- **Set ticket status** sets the linked ticket's status by name, in the ticket's own team (Linear: the
  team's workflow state with exactly that name). Outputs `{status, previous, changed}`; setting the status
  it already has is `changed: false` and changes nothing. Failures, among them: `this run has no worktree (or its
  worktree is gone)`, `the worktree has no branch (detached HEAD)`, `this worktree has no linked ticket`,
  `no ticket provider knows <id>`, `<provider> can't set statuses yet` (Azure DevOps today), `Linear has no
  API key: add it in Settings → Plugins → Linear`, `<TEAM> has no status named <name>`, `Linear: <error>`.
- **Set ticket assignee** (`workflowTicketAssignee`) sets the linked ticket's assignee through the plugin's optional
  `TicketWriter.setAssignee`: `me` is the provider's signed-in user (Linear: the API key's own user), `nobody`
  unassigns, and `person` renders the template and matches it, case ignored and a leading `@` dropped, against the
  active members of the ticket's own team by email, then display name, then name. Outputs `{assignee, previous,
  changed}` (names as the tracker shows them, `''` for nobody); assigning whoever it already has is `changed: false`
  and changes nothing. Failures, among them: those of Set ticket status above, `this server can't set assignees`,
  `<provider> can't set assignees yet` (Azure DevOps today), `Person is empty in this run`, `<TEAM> has no member
  named <person>`, `Linear: <n> people in <TEAM> are named <person>: use their email`. The step's record keeps
  `{ticket, assignee}` (with `person` also `person`, as rendered).
- **Comment on PR** renders `body` and posts it on the linked pull request as the provider's signed-in user
  (GitHub: gh on the server's machine). A body empty after rendering (`the comment is empty`) or longer than
  10,000 characters (`the comment is longer than 10000 characters`) fails before posting. Outputs `{url}`.
  Failures, among them: `this run has no worktree (or its worktree is gone)`, `the worktree has no branch
  (detached HEAD)`, `this worktree has no linked pull request`, the body's template errors (`{{ x }} is
  empty in this run`), `no pull request provider knows <url>`, `<provider> can't comment on pull requests`,
  `gh is not signed in on the server`, `GitHub: <error>` (failures on the server's side too, such as gh
  missing or not answering in time).
- Neither is retried: a failure fails the step once, and its On error decides. Both act outside the run, so
  one running when the server stopped is `interrupted` and never repeated. A cancelled run stops a write in
  flight. The step's record keeps `{ticket, status}` or `{pr, bodyLength}`, never a comment's text; nothing
  logs a key, a token or a body.
- Comment on PR is not idempotent: if the provider times out after the comment was posted, the step fails,
  and running it again (a new run, or an On error route back to it) posts a second comment.
- A change is a worktree history line (actor `trek`, the run's reason): `ticket.status` (from / to the
  status names) and `ticket.assignee` (from / to the names; no `from` or `to` for nobody) unless nothing changed, and `pr.comment` (to: the body on one line, its first 120 characters).
- The PR trigger's `approved` and `changesRequested` fire when the pull request's overall review decision
  changes to that value (GitHub's `reviewDecision`; with none required, each reviewer's latest approval or
  change request: any change request wins), once per change; a PR's first poll is a baseline. They are
  trigger-only: the pull request watch shows no notice, push, prompt or history line for them. Their
  run values are `trigger.event`, `trigger.checks: []` and `trigger.comments: 0`, and a test event takes them
  as any other event.

**Ticket trigger** (`workflowTicketTrigger`). `trigger.ticket` starts a run when a ticket linked to one of the
project's worktrees changes status. Only linked tickets count: a branch's `ticket` (`branchData[branch].ticket`) on a
branch a worktree on disk has checked out; a ticket with no worktree never starts a run.
- While the project has an enabled ticket-triggered workflow, the server reads its linked tickets' statuses every
  minute: one read per ticket provider (the one on in the project that owns the id, as the ticket chip picks it),
  through its plugin's optional `TicketWriter.statusesOf`; a provider whose plugin can't read statuses (Azure DevOps
  today) is skipped. A project with none is not read. A read still going when the next is due makes that one skip.
- A change is a status name that differs from the last read's. Every enabled workflow whose trigger's `to` names the new
  status, and whose `from` is empty or names the old one (exact names, spaces around them aside), starts one run per worktree that links the
  ticket, as `by: ticket`, under its concurrency rule (keyed on the worktree). A → B → C between two reads is one
  change, A → C. A trigger whose `from` and `to` are the same single status never fires (a status doesn't change to
  itself): saving it gives the problem `From and To are the same status: this trigger never fires`. A status name
  can't have control characters (`<To|From>: a status can't have control characters`).
- Baselines start nothing: a ticket's first read (newly linked, the first read after the project's first
  ticket-triggered workflow is enabled, the first after the server starts), so a change made while the server was down
  or nothing listened never starts a run. What was read is per project: a second workflow enabled later shares it (its
  first change is the next real one, not a baseline).
  A ticket the provider leaves out of its answer, or that is no longer linked, is forgotten: its next read is a
  baseline. A renamed status (the same status id under a new name) is no change. What was read is kept in memory only.
  Linear: an issue it answers with `Entity not found` is left out (it is forgotten, and baselines again if it comes
  back); any other error, even beside other issues' data, makes that read a failed one (nothing is forgotten, the
  tickets are read again at the next tick).
- `trigger.byWorkflow` is true when the new status is the one a workflow's Set ticket status step set on that ticket in
  the last 10 minutes (once per step's change); otherwise false. Such changes start runs as any other does. The step's
  write is noted before it is made (a provider may apply it before it answers, and a read in between still reads
  `byWorkflow`); a write that fails or changes nothing takes its note back, and one the provider answers with another
  name notes that name. A note goes once a read made after the write answered finds the ticket without using it up (at
  another status, or already at the written one), so a later move back to that status is not the workflow's. Notes are
  per project: when two projects link the same ticket, a change made by a workflow of one reads `byWorkflow` false in
  the other.
- Loop guard: a workflow starts at most 10 runs per ticket in a rolling hour. A later change is refused and kept as
  `lastTriggerProblem` `<ticket> started this workflow 10 times in the last hour: skipped until <HH:MM>` (the server's
  local time, rounded up to the minute). Only runs that start count; a refusal, such as a busy workflow, doesn't. In
  memory: a restart resets it.
- Failures: a provider with no key, when the project links a ticket that provider owns, gives every listening workflow
  its words as `lastTriggerProblem` (`Linear has no API key: add it in Settings → Plugins → Linear`), once while they
  stay the same. Any other failure skips that provider's tickets for that read (nothing starts; what was read before
  is kept); a provider's read that doesn't answer within max(2 × the tick, 30 s) is aborted and counts as a failed
  read. After 5 failed reads in a row the
  listening workflows get `<provider>: <error>`, once while it stays the same; a good read resets the count. As for
  every trigger (W3a's rule), a ticket trigger's problem line (no key, 5 failed reads, the loop guard) stays on the
  workflow until its next successful start: adding the key or a good read doesn't clear it by itself. Nothing logs a
  key.
- A run's values: `trigger.from`, `trigger.to` and `trigger.byWorkflow`, and `ticket.id` as on every run with a
  worktree. A test event is `{from, to, byWorkflow?}` (see `workflow.run`).

*For any ticket* (`workflowExtras`, W7c). A ticket trigger with `scope: 'any'` starts a run when a ticket of its
provider enters one of its statuses, whether or not a worktree links it. Its config is `{scope: 'any', provider,
statuses, assignedToMe?}` (no `to` or `from`): `provider` is the ticket provider plugin's id (`linear`), `statuses` the
status names as the tracker spells them, and `assignedToMe` keeps it to tickets assigned to the tracker's signed-in
user (the key's owner). Absent `scope` (or `linked`) is the trigger above; the two never mix (below).
- Saving. The problems: `Choose a ticket provider that can search` (no `provider`), `Pick at least one status`,
  `Statuses: pick at most 20 statuses` and the status name rules of `to`, `Assigned to me must be yes or no`, and
  `Scope must be linked or any`. `workflow.save` also checks `provider` against the providers on in the project (the
  plugin registry's, as `workflow.ticketSearchProviders` lists them): one that can't search is the error
  `<provider> can't search tickets yet` (Azure DevOps today); one that isn't on is the warning `that ticket provider
  isn't on in this project`. Where nothing knows the providers (`list_workflows`' problems, a client's own checker) the
  provider isn't checked. A step that needs a worktree, with no Create worktree before it, is the problem `needs a
  worktree: start it from a linked ticket or add Create worktree before it`.
- The plugin contract. A ticket provider's plugin may give its `TicketWriter` (beside `statusesOf` and `detailsOf`) an
  optional `search(filter: TicketSearchFilter, signal?) → Promise<TicketSummary[]>`
  (`src/shared/plugins/server.ts`). `TicketSearchFilter` is `{statuses: string[], assignedToMe?: boolean,
  updatedSince?: number}` (exact status names, any of them matching, none matching nothing; `updatedSince` in ms
  since 1970: only tickets updated then or later). `TicketSummary` is `{id, status, statusKind, title, url}` (`id` the
  id a worktree would link, `ENG-12`; `statusKind` one of `TICKET_STATUS_KINDS`; `title` and `url` `''` when there is
  none). It answers at most `MAX_TICKET_SEARCH` (100) tickets, the most recently updated first, reads only, and
  rejects as the other writer methods do (`NOT_CONFIGURED` without a key, `UPSTREAM` when the tracker fails or sends
  an unknown status kind, `BAD_REQUEST` for a filter that isn't one; an abort as it came). Linear implements it, with one
  request per search (none for no status: `[]`); Azure DevOps doesn't. A provider without it can't back the trigger.
- Searching. While an enabled workflow has such a trigger, the server searches its provider every minute (the first
  search when the server starts), with the trigger's `statuses` and `assignedToMe` and no `updatedSince`. Triggers in a
  project with the same provider and filter (the statuses in any order) share one search per minute. A search that
  doesn't answer within max(2 × the interval, 30 s) is aborted and fails; a round still going when the next is due
  makes that one skip.
- Entering. What a trigger saw last is kept per trigger, in memory only. Its first good answer is a baseline: nothing
  starts. After it, each ticket in an answer that wasn't in the last one has entered, and starts one run: a ticket that
  moved into one of the statuses, and one seen for the first time (new, or newly assigned with `assignedToMe`). A
  ticket that stays starts nothing; one that leaves (missing from an answer) and comes back later enters again. A
  ticket twice in one answer counts once; one with no id (blank) is skipped, never started or kept. A full answer (100
  tickets) forgets nothing: a ticket missing from it may only have slipped past the cap, so it stays seen (at most 1000
  ids are kept). So with a filter that matches 100 tickets or more, a ticket that really left and came back may not
  start a run again. Another filter (a change of provider, statuses or `assignedToMe`), the workflow turned off and on,
  or deleted, and a server restart, each start a new baseline: a ticket that entered while the server was down, while
  the workflow was off, or before the filter changed, starts nothing, and nothing starts twice. Failed searches are not
  such a gap: a failed search keeps what was seen, and the next good answer is compared with it, not a baseline, so the
  tickets that entered during an outage start runs when the search recovers. A workflow edited during its search takes
  the answer only if its filter is still the same; one turned off then starts nothing.
- The run. Each ticket that entered goes to the router, which starts that workflow as `by: ticket` with no worktree
  (`subject` `null`) under its concurrency rule, keyed on the ticket: the run's `concurrencyKey` is `ticket:<id>`
  (never a worktree's id), so two entries of one ticket queue or skip (`<workflow> is already running for <id>`), and
  different tickets run side by side. Its trigger values are `{kind: 'ticket', by, test, scope: 'any', event:
  'entered', ticket: {id, status, title, url}}`, the ticket as the search found it with each field cut (`id` and
  `status` to 100 characters, `title` to 500, `url` to 2000; `status` the one it entered). Expressions read
  `trigger.event` and `trigger.ticket.*`; the root `ticket.*` is still the subject worktree's linked ticket, so `null`
  until a step gives the run a worktree that links one. An id that is blank once cut is refused (`the ticket has no
  id`). The loop guard counts these starts too: at most 10 runs per workflow per ticket in a rolling hour. A hand run's
  test event is `{ticket: {id, status, title?, url?}}` (see `workflow.run`).
- Apart from linked triggers. The linked ticket watch, its listeners (`workflowsListening`, `listeningWorkflowIds`) and
  a linked status change take linked triggers only, and the search only `scope: 'any'` ones. The engine refuses a
  start of the other scope: `this workflow's ticket trigger is for any ticket`, `… is for linked tickets` (a test event
  of the wrong shape included).
- Failures. A search that fails is the workflow's `lastTriggerProblem` at once (the linked watch's 5-failures rule
  doesn't apply), its text beginning `Ticket search failed: ` (`TICKET_SEARCH_FAILED`): the provider's own words
  (its no-key message, as the linked trigger shows it), `Ticket search failed: <provider>: <error>` (a timeout:
  `<provider>: didn't answer in <n> s`), `Ticket search failed: <provider> isn't on in this project`, or `Ticket search failed: <provider> can't search tickets yet`. It is logged and set once while its text
  stays the same, and the searches go on. The trigger's next good search clears it (its baseline too, so one stored
  before a restart goes), but only while the stored problem is still a search failure: a refused start (the loop
  guard, a busy `skip`) stays until a start clears it, as for every trigger; while the search keeps failing with the
  same text, such a refusal stays shown instead. The desktop's list row shows `Ticket search failed: …` in place of
  the run state while the workflow is on (the detail head: `Ticket search failed (<time>): …`), and the phone's card
  adds it to its trigger line (`Any ticket in In Review · Ticket search failed: …`). Nothing logs a key.

**Ticket and PR data** (`workflowData`). Beyond `ticket.id`, `pr.url` and `pr.watched` (local: from the
project), a run can read its ticket's and pull request's remote fields (the table above), as they are when
the step runs. Core names no tracker or host: the ticket provider that owns the id answers through its
plugin's optional `TicketWriter.detailsOf` (Linear: one issue query, plus its key's `viewer { id }` once
per key for `assignedToMe`), the pull request through its PR provider's `read` (GitHub: the watch's query).
- A step reads only what its expressions and templates use (`remoteReads`, `src/shared/workflows/reads.ts`):
  a remote field, or the root whole (a Decide step's `state` paths, its question and context, a Request
  decision's question included). A presence check (`ticket == null`, `pr != null`) and a shell command's
  escaped `\{{ … }}` are not reads. A root with nothing linked stays empty and is not read.
- The server reads just before the step runs (ticket and PR at once), each with a 15 s timeout and the
  step's cancel; a read of the same ticket or PR by the same run in the last 30 s is reused (in memory,
  dropped when the run ends). A failed read fails the step, and its On error applies: `<provider> can't
  read tickets yet` (Azure DevOps today), `Couldn't read ENG-7: Linear can't see it`, `Couldn't read ENG-7:
  Linear has no API key: add it in Settings → Plugins → Linear`, `Couldn't read ENG-7: Linear: <error>`,
  `…: timed out`, `Couldn't read PR #12: <error>`, and `this server can't read tickets or pull requests`
  (an engine whose env has no reads). A Set ticket status or Set ticket assignee step that succeeds drops the run's ticket read,
  so the next step that needs the ticket reads it again. A ticket or PR relinked while it was read fails the step too (`the ticket changed while it was
  being read`, `the pull request changed while it was being read`); that read is neither reused nor
  recorded. A Linear status kind outside the list fails the read (`Linear: unknown status kind <type>`).
- The step's `reads` records when each read it used was made (a reused read keeps its own time), also when
  the other one failed; the values are not stored beyond the step's rendered `inputs`. The desktop run view
  and the phone's step sheet show it as `Read ticket at 09:12 · Read PR at 09:12`; `get_workflow_run` gives
  the times as ISO strings.
- **Read ticket fields** (`workflowReadTicket`): `ticket.url`, `ticket.branchName`, `ticket.pullRequests`,
  `ticket.prCount` and `ticket.pr` (as the Read ticket step outputs them) come with the same read. The types live
  in the model file (`src/shared/model/workflows.ts`) and the plugin contract re-exports them: `TicketDetails`
  gains optional `url`, `branchName` and `pullRequests` (`{url, state}`, newest attached first). The server builds
  the read from the known fields only (a plugin's extra keys are dropped; a wrong type becomes `''`, `null`, `[]`
  or false), fills what a plugin leaves out (`url` from the provider's link form, `branchName` `''`,
  `pullRequests` `[]`), keeps one entry per URL (the first, newest), reads a state it doesn't know as `unknown`, reads a `statusKind` outside the list as `backlog` and a `priority` outside it as `none`,
  cuts `description` at 20,000 characters (`…(truncated)`) and keeps at most 50 pull requests. `pr` is the newest
  open one, else the newest, else null. `{{ ticket.pullRequests }}` and `{{ steps.<id>.pullRequests }}` can't be
  put in a template (a list of objects fails at run time, like findings items); use `prCount` and `pr`.
  Linear gives the issue's `url`, `branchName` and its GitHub pull request attachments (links normalized to
  `https://github.com/<owner>/<repo>/pull/<n>` and deduped, newest kept); the state comes from the attachment's
  `metadata.status`: `merged` is merged, `closed` is closed (case-insensitive), any other non-empty status is
  open, none is unknown. Azure DevOps gives none yet.
- The PR trigger's `opened` fires once for a pull request newly linked by `branch.setPr` (a different URL
  than before; also a workflow's Link PR step, which calls it; unlinking and linking the same URL again
  arms it again): it sets `BranchData.prOpenPending` (the URL) and `prOpenPendingAt` (ms). The mark is
  consumed by a watched PR's poll or, while a PR-triggered workflow is on, by an unwatched PR's poll; either
  fires it on the first read that finds that PR open within 24 h of the link (`PR_OPENED_WINDOW_MS`), not
  held back by the first-poll baseline; any read clears the mark, so a PR read merged or closed, or past the window, never fires. Unlinking clears
  it. The mark is saved with the project (a restart never repeats it), moves with the branch, and is
  dropped by `project.import`; a link made before W5 has none. Both fields reach clients in `branchData`
  but are the server's own: clients ignore them. `opened` is trigger-only (no prompt, notice, push or
  history line); its run values are `trigger.event`, `trigger.checks: []` and `trigger.comments: 0`.

**Trek steps** (`workflowTrekSteps`). Three steps do what a person does in Trek around an agent, and Start
agent takes a session type and a place. A step names the project's quick buttons, session types and custom
tags by id and looks them up when it runs, so it follows their edits. All three act outside the run: one
running when the server stopped is `interrupted`, never repeated.
- **Run quick button** (`action.quickButton`) runs one of the project's quick buttons with its current
  text, from the list the user sees under the tab it runs in: `settings.globalTerminalButtons` for a Global
  tab, else `settings.terminalButtons`. With `where: global` (and with `workflowExtras` `globalTab`) that is the Global list and with `new` the worktree
  list; with `step` it is the list under the `from` step's tab. A save and the editor tell that from the graph
  (`quickButtonListOf`, `src/shared/workflows/quickButton.ts`): the Global list when `from` is a Start agent with
  `where: global` or a Run quick button that runs in Global (`global`, `globalTab`, or `step` from one that does, followed
  along the chain), else the worktree list. A run looks at the target tab itself: a Global session's step picks
  from the Global list (so also a Start agent with the default place in a run without a worktree, which the save
  checked against the worktree list). The server fills the text as a click does
  (`quickButtonText`, `src/shared/workflows/quickButton.ts`, over `src/shared/quickButtonTemplate.ts`):
  each `{INPUT}` with its `inputs` template, rendered with the run's values (a hole empty in the run fails the
  step, as in any template), and each `[builtin]` from the run:
  - The worktree, repository, branch, workflow tag, labels, ticket (`[ticket_url]` through the tracker that
    owns it), pull request and note builtins describe the run's worktree while it is there, also for `where:
    global` (a Global button keeps the run's worktree); for `where: step` into a worktree tab, that tab's
    worktree (not necessarily the run's subject, which a later Create worktree may have moved). Empty for a
    run with no worktree.
  - `[terminal_id]`, `[session_title]` and `[session_id]` are the target tab's with `where: step` and `globalTab` (`[session_id]`
    the agent's own session id, empty until it is known), and empty with `new` and `global` (the tab doesn't
    exist yet). `[worktree_terminal_id]`, `[worktree_session_id]` and `[worktree_session_title]` are the same
    tab's when it is a worktree tab, and empty for a Global target tab and for a new tab.
  - `[agent]` is the label of the agent the tab runs: with `where: step` the tab's; otherwise the one a new tab
    there starts with the step's `llm` (the pick, else the project's Global agent or its or the server's
    default). Empty when it can't be told (an unknown pick, or an agent turned off: the start then fails the
    step).
  - `[date]` and `[time]` are the server's clock in the server's local time zone (`YYYY-MM-DD`, `HH:MM`).
  - A builtin with no value is empty, as when a click's prompt is left blank.

  `new` starts a tab in the run's worktree and `global` a Global tab, either with the filled text as its first
  message, the agent `llm` (absent: that place's default) and the title `title` (rendered, one line, at most 80
  characters; absent or rendering empty: the button's label). `step` sends the text (`session.sendPrompt`) to
  the session that the step `from` (a Start agent, Start agents or Run quick button) started in this run, as Send
  prompt does; from a Start agents step (`workflowAgents`), `agent` names which of its agents (its key) gets it.
  With `workflowExtras`, `globalTab` sends it the same way, waiting as `step` does, to an open Global tab found by
  its title when the step runs: `tabTitle` rendered with the run's values and trimmed is compared with each Global
  tab's title, trimmed, exactly (case counts). Open means not `exited`; among the matches the step takes the newest
  one whose agent runs, newest by when the tab was opened (the project's Global list, where a tab is added when it
  opens: restarting a tab doesn't move it). It never starts a session, and needs no worktree; the worktree builtins
  describe the run's worktree as with `global`. Its own failures, before the others: `the tab title is empty in this
  run`, `no open Global tab named <title>`, and `the Global tab <title> has no agent running: restart it` (only
  matches whose agent isn't running, as after a server restart until the user restarts the tab). The editor offers
  it, with a Tab title field, only with `workflowExtras`, and a save checks `Tab title is empty`; the step uses no `title`
  or `llm` (the editor drops them when the place changes to it).
  The step records its session, so a later Send prompt or Run quick button can name it. Its `inputs` are
  `{button, text, where, agent?, tab?}`: the button's label, the filled text, the place, with `step` from a Start
  agents step the agent's key (an `agent` beside another kind of `from` is ignored, not recorded), and with
  `globalTab` the rendered title (`tab`). Failures, in
  this order: `step <from> started no session in this run`, from a Start agents step `step <from> started several
  agents; choose which one this step uses` (no `agent`) and `step <from> started no agent <key> in this run`, and
  `step <from>'s session is gone` (closed, or removed with its worktree), `the quick button <id> isn't in this project any more` (the step stores only the id; not in the list
  under its tab), `this run's worktree is gone` (`new`, checked before the text is filled), `the quick button <label> has no text` (the filled text is blank),
  a template's own errors, and with `wait` the timeout, as Start agent's.
- **Start agent's session type and place.** `sessionTypeId` is looked up when the step runs and passed to the
  session's start as the + menu passes it, so the type's system prompt and icon apply. The agent: in a
  worktree the step's `llm`, else the type's, else the project's default; in a Global tab the step's `llm`, else
  the project's Global agent, never the type's own (the desktop has no Global typed sessions). With a type the
  Prompt may be empty: a prompt that renders blank sends the type's `initialMessage` (none: the session starts
  with no message), any other is sent instead of it. A session that starts with no message never works, so a
  Wait on it could only time out: a save refuses that case with the error `<type name> has no first message:
  give a Prompt, or turn off Wait` (field `prompt`; with `wait` on, a Prompt that is absent or blank, and a type
  whose `initialMessage` is absent or blank). It is a reference check (below): a Prompt that renders blank only
  at run time, or a type's message emptied after the save, still starts the session with no message and waits. A title absent or rendering empty is the type's name. The
  step's `inputs` say what the session got: `{prompt, title, sessionTypeId, where?}`, the type's message and name
  standing in. `where: global` starts a Global tab even when the run has a worktree (`where` absent or `worktree`:
  the run's worktree, or a Global tab for a run without one, as before). Failure: `the session type <id> isn't in
  this project any more` (by id: its name is gone with it).
- **Custom tags** (`action.customTags`) edits the subject branch's custom tags (`branchData[branch].customTags`):
  `add` appended in order (an id the project no longer has is skipped: it could not show), `remove` dropped
  (whether or not the project still has it), the rest kept in their order. Written with `branch.setCustomTags`
  (`null` when none are left); nothing changed: no write. `inputs` `{add, remove}` and `outputs.tags` are names
  (an id without a tag reads as the id). Failures: `this run has no worktree (or its worktree is gone)`, `the
  worktree has no branch (detached HEAD)`.
- **Speak** (`action.speak`) renders `text`, collapses its whitespace, trims it, cuts it to `MAX_SPOKEN_CHARS`
  (400 UTF-16 units, never splitting a surrogate pair; `spokenText`, `src/shared/plugins/speech.ts`) and says it
  through the project's speaker as `Workflow: <workflow name>`. Its `inputs` are `{text}` (what was said), its
  outputs `{played, windows}`. Needs no worktree.

  | Case | Step |
  |---|---|
  | The text is blank | fails: `nothing to say` |
  | No plugin on in the project speaks (voice off there) | fails: `No plugin can speak in this project` |
  | The speaker rejects with `NOT_CONFIGURED` (no key or voice) | fails: `Voice isn't set up on this server` |
  | Any other rejection (`UPSTREAM`: the provider's failure) | fails: `Couldn't speak: <message>` |
  | Not done within 35 s (`SPEAK_TIMEOUT_MS`; the voice plugin's own 30 s request limit usually answers first) | fails: `Couldn't speak: timed out` |
  | No window has the project open (nothing is synthesized), or after synthesis the event reached none (every window with it open more than 4 MiB behind, or the plugin switched off there meanwhile) | succeeds, `{played: false, windows: 0}` |
  | Played | succeeds, `{played: true, windows}` |

  A cancelled run stops it, and stays cancelled (never `Couldn't speak`); the voice plugin then plays nothing.
- **The Speaker hook.** A plugin's server half may offer `speaker?: Speaker` (contract `src/shared/plugins/server.ts`):
  `speak(projectId, text, source, signal?)` → `{played, windows, reason?}`, `played: false` with a reason when
  nobody would hear it; it rejects with a coded error, `NOT_CONFIGURED` when speech isn't set up and `UPSTREAM` on
  the provider's failure (its message, never a key). `source` names who speaks, for the windows' bubble. The
  registry refuses a plugin whose `speaker` has no `speak` function; core takes the first plugin on in the
  project that has one (`PluginRegistry.speaker`). The voice plugin's goes through `speak_summary`'s steps (set
  up, someone has the project open, synthesize, emit), checks the signal before synthesizing and before emitting,
  and sends `voice.summary` `{projectId, sessionId: '', source, text, audio}`: no tab is marked. A W6a desktop
  labels the clip with `source`; an older desktop, which reads an empty `sessionId` as Settings' test, labels it
  `Test`. The phone plays no voice summaries.
- **References.** A save (`workflow.save`, `save_workflow`) checks the steps against the project's lists
  (`validateWorkflow(draft, workflowRefsOf(settings))`): `that quick button isn't in this project` (error; the list
  under the step's tab, as above), `Fill <NAME>: the quick button asks for it` (error, an `{INPUT}` with no or a blank
  template), `the quick button doesn't ask for <NAME> any more` (warning; the entry is kept), `that session type
  isn't in this project` (error), `<type name> has no first message: give a Prompt, or turn off Wait` (error, above), `a tag isn't in this project any more (<ids>)` (warning, per list). An error
  stores the workflow `enabled: false`, as any error does. Starting a run (`workflow.run`, `run_workflow`, a
  trigger) doesn't check them, so a button, type or tag deleted after the save doesn't stop every path of the
  workflow: the step that names it fails when it runs, and its On error applies. So `list_workflows` can list
  such a problem on a workflow it still calls `runnable`. The desktop's editor and Workflows list check with the
  project's lists, as a save does; the phone checks without them, as a run's start does.

**Promote and Return from primary** (`workflowPrimary`). Two steps take a repository's main checkout for the run's
branch and give it back, unattended: no window confirms them, unlike `promote_to_primary`. Both need a worktree.
An agent's `run_workflow` can start an enabled workflow with a Promote, so it is a promote no window confirms.
- **Promote** (`action.promote`) acts on the run's worktree (its `subject`). Before anything else, each time it runs,
  it fails `this run's worktree is gone` (no worktree, or it no longer exists), `this run's worktree is already the
  main checkout`, `the worktree has no branch (detached HEAD)`, `this run already has a main checkout; return it
  first` (a run holds at most one main checkout, so a flow over two repositories needs a Return between its
  Promotes), `the repository's main checkout is missing`, or `this server can't promote from a workflow`. Its `inputs`
  are `{branch}`.
  - It waits until the repository's main checkout is *free*: present, on the repository's default branch, with no
    uncommitted changes (untracked files count), and no promote, demote or other operation changing or blocking it
    (`mainCheckoutFree`, `server/src/promote/promoteHandlers.ts`). The default branch is the one `worktree.demote` goes
    back to (`defaultBranch`, `src/host/gitService.ts`): what `origin/HEAD` names, else the first of `origin/master`,
    `origin/main`, `master`, `main` that exists. So without a recorded `origin/HEAD`, `master` wins over `main` when
    both exist, and a repository whose default has another name (`trunk`, `develop`) and no `origin/HEAD` naming it is
    never free: its Promote waits until its time limit. A look that fails counts as not free.
  - Runs wait for a main checkout in a queue per project and repository, first come, first served. The step's wait is
    `{kind: 'primary', repositoryId, queuedAt, timeoutAt, server?}` (`server` 2c-2b: the worker whose main checkout), `queuedAt` the step's start. Only the first in line (the
    oldest `queuedAt`, then the lower run id) may take it, and one run at a time; a run that reaches Promote while
    others wait queues behind them, even when the main checkout is free. A Promote first tries at once, and goes on at
    once when it is first and the main checkout is free.
  - The server looks at the first in line every 10 s (`QUEUE_POLL_MS`) while any run waits; when the repository's
    worktree activity says one changed (`worktree.head`: the git poller saw a worktree's HEAD commit move;
    `worktree.created`, `worktree.removed`); when a run's Return or automatic return lets go of it, or its Promote
    step ends; and when a waiting run leaves the queue (its time limit, a cancel). Uncommitted changes coming or going
    raise no event, and a window's own promote or demote is no nudge of its own, so a main checkout that becomes free
    may be seen only at the next poll; so may a worktree change during a look already under way.
  - The first in line, when the main checkout is free, runs the step again (in the same step record, with its
    `queuedAt` and `timeoutAt`): it looks once more, and goes back to waiting if it is no longer free. The wait is
    stored with the run, so a restart re-arms it with its `queuedAt`; at `timeoutAt` (`timeoutMinutes`, default 60) the
    step fails `the main checkout wasn't free within <n> minutes` (`1 minute` for 1), at once when that time passed while the server was
    stopped.
  - When its turn comes it promotes as `worktree.promote` does, in the server (`promoteToPrimary`), with the teardown
    items `worktree.teardownPlan {op: 'promote'}` ticks by default (`defaultTeardown`). Nobody is there to tick the
    rest, so it refuses (`CONFLICT`, nothing changed): `couldn't check <ids> before promoting; nothing was changed`
    (a participant whose plan failed), and `<label> is running and a promote would leave it behind; stop it first`
    (`<a>, <b>, <c> and <n> more are running and a promote would leave them behind; stop them first` for more: an
    item running but not ticked by default, which would be left behind with its worktree gone).
  - A busy agent in the worktree is stopped and resumed in the main checkout, as with a window's promote.
  - Besides promote's own refusals (`worktree.promote`'s errors, as their messages), it refuses, both before and
    inside the repository's lock, a main checkout no longer on its default branch (`the main checkout <path> isn't on
    <branch>`), and files in the worktree flagged skip-worktree or assume-unchanged whose changes a promote would lose
    (`1 file flagged skip-worktree or assume-unchanged has changes a promote would lose: <file>`, or `<n> files …
    have …`, the first five named, then `, and <m> more`). Any of these fails the step (its On error applies).
  - The worktree's ignored files and folders are deleted with it. `outputs` are `{branch, notes}`: the promote's notes,
    and when any ignored entries were deleted `deleted 1 ignored file or folder with the worktree` or `deleted <n>
    ignored files and folders with the worktree`.
  - Afterwards the run's `subject` is the main checkout and later steps (and `worktree.*`, `[worktree_path]`,
    `[branch]`) act there; `concurrencyKey` doesn't change. Sessions that moved keep their ids, so a later Send prompt
    or Run quick button naming an earlier step still reaches its session; a session the promote closed is gone for it:
    `step <id>'s session is gone`. The run then *holds* the main checkout: `run.primary` `{repositoryId, branch,
    mainWorktreeId, at, moved}` (`moved`: the ids of the sessions the promote moved). The worktree history records `promoted` on the branch, as `trek` with the run's reason.
  - Just before the promote begins (after its last cancel check) the step stores `promotingAt` and a provisional hold
    (`primary.promoting: true`); the promote's result replaces it. A promote that throws drops it, so the run holds
    nothing (On error applies).
- **Return from primary** (`action.returnFromPrimary`) needs some Promote (any one) before it on every path: with every
  Promote taken out of the graph the trigger must not reach it (`Return from primary needs a Promote before it on every
  path`). Two Promotes on the two branches of an If satisfy it, and so does a Promote with On error continue. It acts on
  the run's hold, not on the subject's worktree. Its `inputs` are `{branch}`.
  - It fails `this run doesn't have the main checkout` without a hold (for example, after a Promote that failed and
    continued).
  - When the main checkout is no longer on the branch (changed meanwhile: returned from a window, say), there is
    nothing to return and the step succeeds: the hold is dropped and the run's `subject` becomes the worktree that now
    has the branch, else `null`. `outputs` are `{worktreeId, notes}`: that worktree's id or `null`, and one note,
    `<branch> is already back in a worktree (<path>); nothing to return` or `the main checkout isn't on <branch> any
    more; nothing to return`. With no worktree a later Start agent fails `this run's worktree is gone` rather than
    opening a Global tab, and the worktree steps fail as in a run with no worktree.
  - Otherwise it demotes as `worktree.demote` does (`demoteFromPrimary`), recorded as `demoted` by `trek` with the
    run's reason: the branch and its uncommitted work go into a new worktree at the default path, and the main
    checkout goes back to its default branch. Only the run's own sessions follow the branch (`demoteFromPrimary`'s
    `carry`): those in `primary.moved` and those the run started (`Session.context` `{kind: 'workflow', runId}` of this
    run); the user's other sessions in the main checkout stay there, as sessions that can't follow do. A window's
    `worktree.demote` still takes every session that can follow and belongs to the branch. Any other failure (`<path> already exists`, `this server can't return
    from a workflow`, …) fails the step and keeps the hold; the automatic return tries again when the run ends.
  - Afterwards the subject is the new worktree, the run holds nothing, and the next run in line may take the main
    checkout. `outputs` are `{worktreeId, notes}`.
- **Who follows the branch.** When a Promote, Return, automatic return or dropped hold moves a run's subject off a
  worktree, the runs of the same workflow queued behind it (`concurrency: queue`, same `concurrencyKey`) on that
  worktree move with it; their `concurrencyKey` stays. A run left with no worktree leaves them as they are.
- **Automatic return.** A run that ends while it holds a main checkout gives it back as Return does (only its own
  sessions follow the branch), whatever ended it:
  an End, a failure, a cancel, or a restart that interrupted it. The run's status doesn't change. The server adds one
  note to `run.notes`, and the hold goes whatever happened:
  - `Returned <branch> from the main checkout to <path>`: the subject is then the new worktree.
  - `<branch> is already back in a worktree (<path>); nothing to return`, or `the main checkout isn't on <branch> any
    more; nothing to return`: the subject follows the branch, as for a dropped hold.
  - `the promote of <branch> didn't go through; nothing to return (the server stopped during it)`: a provisional hold
    whose promote never finished.
  - `Couldn't return <branch> from the main checkout: <message>`: the branch stays in the main checkout for the user,
    and runs in line wait until it is free.

  The next queued run of the same workflow and key starts only once the automatic return is done (`settled()` waits
  for it too). A run cancelled while its Promote or Return is in flight waits for that step, which can't be stopped
  half-way (the env checks the cancel only before the promote or demote starts): it keeps what the step did (a
  Promote that went through adds the note `<branch> was promoted after the run was cancelled`, or `… was over`), then
  gives a hold back. Any other step doesn't delay the return. The turn a cancelled Promote took is let go at once
  unless its promote had begun.
- **Restarts.** A Promote running when the server stopped goes back to waiting (same `queuedAt` and time limit) when
  its promote hadn't begun (no `promotingAt`); with `promotingAt` it is `interrupted`, the run fails, and the
  provisional or real hold is given back (or noted as not gone through). A Return running then is `interrupted` and
  its hold, still set, is given back. After recovering the active runs the server gives back the main checkouts of
  ended runs that still hold one (a stop during their automatic return), and a queued run waits while an ended run
  of its key still holds one.
- **Cancel.** A run cancelled while it waits in line leaves the queue; one woken for its turn but not yet promoting
  lets the turn go at once.
- `workflowRun.get` fills a waiting Promote's `wait.position`: 1 + the runs waiting ahead of it (a run taking or
  holding the main checkout isn't counted), so 1 is next. The desktop's run view and the phone show `Waiting for the
  main checkout (2nd in line)` (`Waiting for the main checkout` without a place), and `Holding the main checkout` (`Moving <branch> into the main checkout…` while the
  hold is provisional), and list the run's notes; the place in line is as of the last time the run was read.
- **Why it waits.** Each look of the queue at a main checkout that isn't free keeps why (a `PrimaryBlock`:
  `{reason: 'changes', count}` uncommitted changes in `count` paths, `{reason: 'branch', branch, want}` off its default
  branch `want` (`branch` null: a detached HEAD), `{reason: 'missing'}`, or `{reason: 'busy'}`: a promote or return
  moving it, an operation blocking it, or a look that couldn't tell). It is kept in memory only (never stored; a restart
  looks again), set on the `WorkflowRunSummary.blocked` of every run waiting for that checkout (the project's
  `workflowRuns` and the workflow's `lastRun` are published again when it changes, at the next look: within 10 s, or at
  once on a worktree change), on `workflowRun.list`'s summaries, and on `wait.blocked` by `workflowRun.get`. The desktop's
  run view, the waiting worktree's workflow strip and the phone's run screen show `Blocked: the main checkout has 3
  uncommitted changes. Commit, stash or discard them to let the promote go.` (`… is on <branch>, not <want>. Switch it
  back …`, `… folder is missing.`; nothing for `busy`), and the main checkout's own workflow strip shows `<workflow> is
  waiting to promote into this checkout.` before it, with Open run. A client that doesn't know `blocked` ignores it.
- A person's own promote or demote in a window isn't blocked by a run. A run whose main checkout was changed under it
  fails its Return, or notes it when it ends.
- **Per server (2c-2b).** Each server's main checkout has its own line: the `primary` wait is `{kind: 'primary', ..., server?}` (`server` the worker's id, absent for home) and a Promote on a worker's worktree waits for that worker's main checkout (`worktree.primaryFree {server}`), apart from home's queue. `run.primary` and the run's hold (`RunPrimary`) carry `server` (`{id, name}`) for a worker's main checkout. The Promote promotes through `worktree.promote {strict: true, teardown: 'default'}` and notes the ignored entries it deleted from the result's `ignoredCount`. The Return demotes through `worktree.demote {server, expectBranch, carry}`; the automatic return on a worker carries the sessions the run started there (`workerSessions`) as well as those its Promote moved.
- **Known gaps.** The queue is per project and server: a repository registered in two projects has two queues, and two runs from
  them that both see it free race; the repository's lock and the in-lock re-check fail the second (`the main checkout
  <path> isn't on <branch>`, or another `CONFLICT`) instead of making it wait. A promote or demote can't be aborted
  part-way. A promote that throws after it could not put things back (`… so it was not put back: it is on <branch>
  …`) leaves the branch in the main checkout with no hold, so nothing gives it back: its error says what to check,
  and runs in line wait until the main checkout is free again. A main checkout loaded in another project (with
  running sessions there) makes Return fail `IN_USE` (`<path> has running sessions in <project>; unload it there
  first`), and the automatic return then notes it (`Couldn't return <branch> from the main checkout: …`). Ended runs are pruned to `MAX_KEPT_RUNS` per workflow;
  in theory one still giving its main checkout back could be pruned first.

**Stack slots** (`stackLimit`). A project can cap how many dev stacks run at once (`maxRunningStacks`; see Docker,
environments and stacks), and two steps start and stop a worktree's stack within it. Both need a worktree (the
run's `subject`): without one, or when it is gone, they fail `this run's worktree is gone`, and they fail `the worktree has no docker/stack/stack.sh` for a worktree without a stack.
- **What counts.** A worktree whose stack is *starting* (its `up` lives, no containers yet) or *running*, in any of
  the project's worktrees, however it was started (a window, an agent's `start_stack`, a workflow). A stack that is
  stopping doesn't count, and a project without `maxRunningStacks` has no limit, so a Start stack never waits.
  `stack.usage` is the count: `{running, max}`.
  **Per server (2c-2b).** `maxRunningStacks` counts each server's stacks apart: home's own, and each worker's (the
  machine that runs them), so every server has its own line (queue) and its own count. A worker's count is its
  `stack.usageInternal`, compared with this project's limit; `stack.usage {server}` reads it.
- **Start stack** (`action.startStack`). Config: `starter` (restore a new stack database from the starter dataset),
  `waitUntilRunning` (default on; off goes on once `stack.sh up` has started, the stack still `starting`),
  `runningTimeoutMinutes` (1-240, default 30: how long it waits for the containers; the step fails `the stack wasn't
  running within <n> minutes`, or at once `the stack stopped before it was running: see its log …` when `up` ended;
  with `waitUntilRunning` off, that too when a stack this step started is stopped already right after `up`),
  `timeoutMinutes` (1-1440, default 60: how long it waits for a slot) and `keepRunning`. Its `inputs` are `{worktreeId,
  starter}`; its `outputs` are `{slug, port, appUrl, apiUrl, state, started}` (`started`: this step started it).
  `state` is `running` with `waitUntilRunning` on; with it off, `starting` or `running` (and, for a stack it didn't
  start, whatever the stack is in at that look: `stopping` or `stopped` when someone stopped it meanwhile).
  - A stack already starting or running succeeds at once with `started: false` and nothing recorded: the run didn't
    start it and won't stop it. So two runs on one worktree at the same time share a stack: run B finds run A's up
    (`started: false`), and A's end stops it under B.
  - A stopped stack starts once the project has a free slot and the run is first in line (below). A stack that is
    still *stopping* waits in line without taking a turn until it has stopped, then starts.
  - Unless `keepRunning`, the run records the stack (`run.stacks`) just before `stack.up`, so a run that ends,
    however it ends, stops it. With `keepRunning` nothing is recorded: the stack keeps its slot when the run ends.
- **The wait.** `{kind: 'stackSlot', queuedAt, timeoutAt, server?}` (`queuedAt` the step's start; `server` (2c-2b) the worker's id, absent for home), the run `waiting`. Runs
  wait in a queue per project and server, first come, first served: only the first in line (the oldest `queuedAt`, then the lower
  run id) may take a slot, one run at a time, and a run that reaches Start stack while others wait queues behind them,
  even when a slot is free. It is not a wait for a particular worktree. The server looks at the queue every 10 s
  (`QUEUE_POLL_MS`) while any run waits, and at once when a stack of the project starts or stops (a Stop stack, a
  run's end stopping its stacks, a `stack.up`, `stack.down` or `stack.destroy` from a window or an agent, success or
  failure), when a run leaves the queue (a cancel, a time limit, a Start stack's `stack.up` returning), when one of
  the project's worktrees is removed, and when `project.updateSettings` sets or clears `maxRunningStacks`. Each look
  first reads `stack.status` for every waiting run's worktree: a run whose own stack is already starting or running
  (started outside it, or found already up by its Start stack before a restart) needs no slot, so it goes at once, out of turn, and its Start
  stack succeeds with `started: false` (a look that fails leaves that run in line). The first in line of the
  others, with a free slot, runs the step again in its own record
  (it looks once more, and goes back to waiting when the slot went meanwhile); the turn is kept until `stack.up` has
  started, so the next run in line sees the stack as starting. At `timeoutAt` the step fails `no dev stack slot was free
  within <n> minutes` (`1 minute` for 1), at once when that time passed while the server was stopped. The queue
  isn't shared with Promote's: a run waits for one thing at a time.
- **Stop stack** (`action.stopStack`). Runs `stack.sh down` for the run's worktree (its containers go, its database
  stays), frees its slot, and takes the stack off `run.stacks` so the run's end won't stop it again. A stack that is
  stopped already succeeds (`wasRunning: false`); one already *stopping* succeeds without `stack.sh down`
  (`wasRunning: true`); `stack.sh down` failing fails the step (`stack.sh down exited with
  code <n>: see the stack's log`).
- **When the run ends.** An ended run stops each stack in `run.stacks` (`stack.sh down`, one at a time; a stack
  already stopping is not stopped again and counts as stopped), whatever
  ended it (an End, a failure, a cancel, a restart that interrupted it), and adds one note to `run.notes` for each: `Stopped the dev
  stack of <branch>`, or `Couldn't stop the dev stack of <branch>: <message>` (`stack.sh down` exited with a code, or the call failed). Each stack
  leaves `run.stacks` whatever happened: a failed stop is not retried, and is the user's to look at in the note and
  the stack's log. The run's status doesn't change. A Start or Stop stack still running when the run is cancelled
  is waited for first. The next run of the same workflow that was queued behind it (`concurrency: queue`) starts only
  once its stacks are stopped, and `settled()` waits for it too, so it never finds the stack stopping.
- **Restarts.** A Start stack waiting for a slot, or looking at the usage (no `stackStartingAt`), is put back in
  line with its `queuedAt` and time limit. One whose `stack.up` had begun (`stackStartingAt`, stored just before it) is `interrupted`
  (`the server stopped during this step`) and the run fails: its stacks are stopped as for any ended run, and after
  recovering the active runs the server stops the stacks of ended runs that still list some (a stop during their
  end).
- **Cancel.** A run cancelled while it waits for a slot leaves the queue; one woken for its turn but with no `stack.up`
  begun lets the turn go at once.
- `workflowRun.get` fills a waiting Start stack's `wait.position` (1 + the runs waiting ahead of it, so 1 is next),
  `wait.running` and `wait.max` (the `stack.usage` of the wait's server as the queue last counted them, `max` `null` for no
  limit; absent before its first count). The desktop's run view and the phone show `Waiting for a dev stack slot (2nd in line · 3 of 3 running)`
  (without a place or a count when the fields are missing, and `1 running` without a limit) and
  `Stops the dev stack of <branch> when it ends` (`<n> dev stacks`; `Stopping the dev stack of <branch>…` once it has ended), and list the run's notes; the place in line
  and count are as of the last time the run was read.
- **Known gaps.** The queue is per project: a repository registered in two projects has two queues, and the limit
  counts only each project's own worktrees. A stack started outside a workflow can take a slot between the look and
  the `stack.up`: the limit is best effort for them (MCP `start_stack`, a window's start), and a workflow's Start stack
  can then start one over the limit. A failed run-end stop is not retried. The count is read with one `docker ps` per
  stack worktree, so a look takes longer with many worktrees.

**Start agents** (`workflowAgents`). One step starts 2 to 6 agents at once and, with `wait`, waits until all of them
have finished: the run stays at one step with one wait (there are no parallel paths in the graph).

- Config: `agents`, 2-6 `{key, sessionTypeId?, prompt, title?, llm?}`. `key` names the agent in the step
  (`/^[a-z][a-z0-9_]{0,23}$/`, each once); the rest are Start agent's, per agent: with a `sessionTypeId` the `prompt` may
  be empty (the type's first message is sent); a `title` that is absent or renders empty is the type's name, else
  `<workflow name> · <node id> · <key>`. `where`, `wait` and `timeoutMinutes` (1-1440, default 60) are the step's. As
  Start agent, a run without a worktree starts the agents as Global tabs, and one whose worktree is gone fails the step.
  The step's own check: `Start agents needs 2 to 6 agents`, `Each agent needs a key and a prompt or session type`,
  `Agent <n> has no key`, `"<key>" isn't a usable key: …`, `"<key>" is used twice`, `<key>: Prompt is empty`,
  `<key>: choose a session type, or none` (each on its field `agents.<index>.<field>`).
- Running: every agent is made ready first (its session type looked up, its prompt and title rendered); one that can't
  be fails the step `couldn't start <key>: <message>` with none started. Then each starts in order as Start agent starts
  one (`context: {kind: 'workflow', workflowId, runId, nodeId}`, recorded in the history as `trek`). A start that fails
  fails the step `couldn't start <key>: <message>`: the agents already started keep running, and the step's
  `outputs.agents` lists them. On error applies.
- Records: `inputs` `{agents: {<key>: {prompt, title, sessionTypeId?}}, where?}` (what each session got); `outputs`
  `{agents: {<key>: {sessionId, status}}}`, stored as soon as the agents start (`status` `started`). The step has no
  `sessionId` of its own. Later steps read `steps.<id>.agents.<key>.sessionId` and `.status`. A step whose start failed
  records no `inputs`: only `outputs.agents` with the agents it started (none when the first failed or an agent couldn't be
  made ready).
- Waiting: with `wait`, the run waits on `{kind: 'sessions', sessionIds, settled, timeoutAt}`. A session settles when it
  reaches what Start agent's wait accepts (`done`, `complete`, `exited`), is gone, or no agent runs it; `settled` is stored
  each time, so a restart keeps it. Once all have settled the step goes on, each agent's `status` its session's then
  (`done`, `complete` or `exited`; one busy again reads `done`, one gone or stopped `exited`). At the timeout the step
  fails `<keys> didn't finish within <n> minutes` (`luffy and franky`, `luffy, franky and nami`; `1 minute`), and those
  agents' `status` is `timeout`.
- Later steps: a Send prompt, or a Run quick button with `where: step`, whose `from` is a Start agents step names one
  agent with `agent` (its key); the prompt or button goes to that agent's tab, and the step's `inputs` add `agent`. A Run
  quick button there picks its button from the list under that agent's tab (the Global panel's when the tab is a Global
  one: the step ran with `where: global` or without a worktree; the checker follows `where` alone) and fills its session
  builtins from it. `agent` on a step whose `from` is another kind is ignored.
- Reusing sessions (`workflowSessionReuse`): with `reuse: true` on Start agents (or Start agent), a later pass of the step
  in the same run prompts the sessions it started before instead of opening new tabs, so a review loop (Start agents,
  findings check, Work through findings, back to Start agents) keeps its reviewers. `reusePrompt` (a template, the same
  scope as `prompt`; checked when present, kept but unused with reuse off) is the prompt sent into a reused session, one
  for all the agents of a Start agents step; empty or absent: the agent's own prompt again, as the first pass sent it.
  The first pass, and a step with `reuse` off, start new sessions as before.
  - Which session: per agent (Start agents: each key of the current config; Start agent: its one session), the step's
    earlier records in the run are searched newest first for the first that lists a session for it
    (`outputs.agents.<key>.sessionId`, or `sessionId`); a record that failed, or listed only some agents, is passed over,
    and an agent key added since has none. A session that isn't where this pass would start one, in another worktree
    than the run's now (after Create worktree or Promote/Return) or, for `where: global` or a run without a worktree,
    not in the Global panel, counts as fresh.
  - What is done with it: **reused** when an agent runs it, it hasn't exited, and its status is `complete`, or `done` /
    `idle` with no open decision (the prompt goes in as Send prompt's does, with the run's reason); **fresh** when it is
    gone, exited, or no agent runs it (a new session starts as on the first pass, with the first pass's prompt, title,
    type and `llm`); **busy** (`working`, `attention`, or an open decision) fails the step before anything is sent or
    started: `<key> is still working on its last pass` (Start agent: `the agent is still working on its last pass`).
    Every agent is checked first, so a failure sends nothing. Then the prompts and starts go out in agent order; a send
    that fails fails the step `couldn't prompt <key>: <message>` (Start agent: `couldn't prompt the agent: <message>`),
    the agents already handled kept on its `outputs.agents`.
  - The reused prompt: `reusePrompt` rendered; when empty, the agent's own prompt as the first pass got it. When that is
    empty too (a typed agent with no prompt whose type has no first message), the step fails before anything is sent:
    `<key> has nothing to send on a later pass: set Prompt on later passes` (Start agent: `the agent has nothing to send
    on a later pass: set Prompt on later passes`). When `reusePrompt` is used and a later step reads the step's
    findings, the findings note is added after it, as on a first message (the agent's own prompt already has it).
  - Record: `inputs.agents.<key>.prompt` (Start agent: `inputs.prompt`) is the text that agent got this pass, and
    `inputs.reused` is `[<keys>]` (Start agent: `true`) when any session was reused; `outputs.agents` lists every agent
    with its session id, the reused one or the new one, `status` `started`. A finding is filed under the latest record
    of the step that lists its session, so findings reported from then on count for this pass alone: `steps.<id>.findings`
    and Work through findings see this pass's findings only, and ones reported before the send stay with the earlier pass.
  - Waiting: with `wait`, the `sessions` wait lists the reused sessions in `busyNeeded` (Start agent: its `session` wait
    has `needsBusy: true`), so a reused session still reading `done` from its last pass settles only once busy again
    with the new prompt (or exited). New sessions wait as before.
  - Close sessions (`action.closeSessions`): collects every session id its `from` steps started in this run (a record's
    `sessionId` and `outputs.agents.<key>.sessionId`, across all passes; Work through findings' fixer is its `sessionId`),
    each once, in record order, and closes each with `session.close` and the run's reason. A busy session is closed too.
    Only sessions this run started are closed (the session's `context` is `{kind: 'workflow', runId}` of this run); a
    session an earlier step only used (Run quick button into an open Global tab, Work through findings in another step's
    tab) is left open.
    One not in the project any more, or whose close answers `NOT_FOUND`, is skipped. A close that fails otherwise fails
    the step `couldn't close <session title or id>: <message>`, with `outputs.closed` counting those before it.
    `inputs` is `{from}`; `outputs` `{closed}`. It needs no worktree (a Global session closes too) and doesn't wait.
    Closing emits `session.closed`, which a wait reads as `exited`; a reuse step that runs after it starts new sessions
    (rule above: they are gone). A `from` naming another kind, or a step that doesn't run before it on every path, is a
    problem: `Close sessions needs <id> to be a Start agent, Start agents or Work through findings step that runs before it on every path`.
- Cancelling the run leaves its agents running, as Start agent's.

**Findings** (`workflowFindings`). An agent a workflow started reports what it found with the MCP tool `report_finding`;
the run keeps each one (`run.findings`, see Runs).

- Reporting: `report_finding {terminalId, severity, title, detail?, file?, line?}` from a session whose `context` is a
  workflow's (Start agent, each agent of Start agents, or Run quick button; in a worktree or the Global panel). The
  finding belongs to the last record of the session's step (`context.nodeId`) that lists the session (its `sessionId`,
  or one of its `outputs.agents`): that record's index is its `pass`. A Run quick button session's findings are stored but
  no step output reads them. The checks, in this order:
  1. `terminalId` names a session of the project (`terminalId is required`, `BAD_REQUEST`; an unknown one `NOT_FOUND`).
  2. Its `context` is a workflow's, else `this session wasn't started by a workflow, so there's no run to report to`.
  3. The server runs workflows, else `TOOL_ERROR` `this server runs no workflows`.
  4. The arguments: `severity must be critical, important or minor`, `title is required`, `title is longer than 200
     characters` (once whitespace runs become one space and it is trimmed), `detail must be text`, `detail is longer than
     4000 characters`, `file must be text`, `file is longer than 500 characters` (each trimmed; empty ones are dropped),
     `line must be a whole number from 1`.
  5. The run: `the run that started this session has ended` (or is gone), `a Work through findings fixer can't report
     findings; only the agents of Start agent and Start agents steps can` (the session's step is a Work through findings),
     `this session's step has no record in its run (the server may have stopped while starting it)`, `this run already
     has 200 findings` (nothing stored).

  Every refusal but an unknown session (`NOT_FOUND`) and 3 is `BAD_REQUEST`. The answer is `{recorded: true, id}`.
  `terminalId` is self-reported, as for every tool that takes one: any session of the project that passes a workflow
  session's id reports on its behalf (the MCP endpoint's trust model). The bot's policy denies the tool.
- The findings note (`workflowReviewLoops`): when a later step uses a Start agent or Start agents step's findings (a Work
  through findings names it in `from`, or any expression, template or Decide state reads `steps.<id>.findings`), each of
  its agents' first message gets this paragraph after the prompt (or after the session type's first message when the
  prompt is empty), separated by a blank line, and the step's recorded prompt (`inputs.prompt`, or each
  `inputs.agents.<key>.prompt`) shows it:
  `This session was started by the workflow "<name>". Report each problem you find with the report_finding tool (pass your $TREK_TERMINAL_ID), one call per problem, as well as anything else you were asked to write.`
  A step whose findings nothing uses gets no note; Work through findings' fixer gets none.
- Reading: Start agent and Start agents have the output `findings`: `{critical, important, minor, total, items:
  [{severity, title, detail, file, line, agent}]}`, the findings of that record's pass, most severe first, then in report
  order (`detail` and `file` `''`, `line` null when not given). It is computed when read, never stored in `outputs`:
  `steps.<id>.findings` counts the pass of that node's last finished record, so a finding reported after the step ended
  counts for later steps, and a loop's earlier pass never counts for its latest. An If reads it as
  `steps.<id>.findings.critical > 0`. Reading findings never calls a ticket or PR provider.
- Work through findings (`action.workFindings`): on its first pass it takes the findings of its `from` steps' latest passes
  with one of `severities`, reported no later than the step began, most severe first, then in report order, and keeps
  their ids in `progress` (see Runs). None: it succeeds at once with `{done: 0, total: 0, sessionId: null}`. Otherwise it
  sends them one at a time to one fixer, waiting after each until the fixer settles, all in one step record:
  - `where: new` starts a tab as Start agent does (`sessionTypeId`, `title`, `llm`; in the run's worktree, a Global tab
    in a run without one, and the step fails `this run's worktree is gone` when the run's worktree is gone; title default
    `<workflow name> · <node id>`, with a session type the type's name), with the first finding's prompt as its first
    message, and waits for it to settle;
  - `where: step` sends each prompt to the tab of `stepFrom` (and `agent`), as Send prompt does;
  - every prompt into a running tab waits for the fixer to be busy, then settle (as Send prompt's).

  The prompt is rendered for each finding with `finding.severity`, `finding.title`, `finding.detail`, `finding.file`,
  `finding.line`, `finding.location` (`file:line`, `file` or `''`) and `finding.agent`, all text, `''` when not given;
  `finding.*` is in scope in this step's `prompt` only. A new step's prompt is
  `Fix this {{ finding.severity }} finding from {{ finding.agent }}: {{ finding.title }}`, then `{{ finding.location }}`,
  a blank line and `{{ finding.detail }}`. `inputs` are `{where, total, agent?}` (the same on every finding); `outputs`
  `{done, total, sessionId}` and `progress` are kept as it goes. Failures (On error applies; `progress` and `outputs` kept):
  `finding <i> of <n> didn't finish within <m> minutes` (`1 minute`); `the fixer session ended at finding <i> of <n>` (it
  exited, or before a prompt no agent runs it any more); the Send prompt errors on `stepFrom` and `agent`; a session type
  gone (`the session type <id> isn't in this project any more`). A cancel ends the run at once; a prompt being sent when it
  comes still goes, and none follows it. After a restart, see Runs.
- Checks: `Choose the Start agent or Start agents steps whose findings it works through`, `A step is listed twice`,
  `Choose at least one severity: critical, important or minor`, `Where must be one of new, step`, `Prompt is empty`,
  `Choose a session type, or none`, `Timeout must be a whole number from 1 to 1440`, `Work through findings needs <id> to
  be a Start agent or Start agents step that runs before it on every path` (field `from`); with `where: step`, `Session is
  empty`, `Agent must be an agent's key` and Send prompt's rules on `stepFrom` and `agent` (`Work through findings needs that Start agent, Start agents or
  Run quick button step to run before it on every path`, `<id> started several agents; choose which one this step uses`,
  `<id> has no agent <key>`); and against the project's lists (`where: new`), `that session type isn't in this project`.
- Clients: the desktop's run view lists a Start agent(s) step's findings by severity (title, agent, `file:line`, detail
  folded) with its counts; the phone shows the counts (`2 critical, 1 important`) on the step and the list in its sheet;
  Work through findings reads `fixing 3 of 7` while it goes on, `fixed 5 of 7` once it ended, or `no findings`.

**Run workflow** (`workflowSubruns`). `action.runWorkflow` starts another Run by hand workflow of the project as the
run's child, on the run's own worktree (or none), and with `wait` waits for it. The child is an ordinary run: its
checks, its disabled/invalid refusals and its concurrency apply (`skip` while another run is going fails the step
with `couldn't start <name>: …`; `queue` queues the child, and the step's `status` is `queued`). Its `trigger.by` is
`workflow` and its `startedByRun` names the parent run and step. The target is read when the step runs: a workflow
gone from the project fails the step.
- **Chain.** A run's chain is its workflow and the workflows of the runs that started it (`startedByRun`), at most
  10 runs. The step is refused (and fails) when the target is already on the chain (`<name> is already running in
  this chain of workflows (A → B → C): a workflow can't start itself`) or the chain already has 10. Two chains can
  still wait on each other through queued concurrency (A waits on B, queued behind another B run that waits on C,
  which starts A, queued behind the first A): the guard can't see it, and the waits end at their time limits. The engine's chain follows `startedByRun` only, not a run an agent started over MCP (`startedBy`): when A's agent
  starts B with `run_workflow` and B's Run workflow step starts A, that start goes through once; the MCP guard refuses
  the next hop (A's agent can't start B again).
- **Inputs** (`childInputs`, `src/shared/workflows/subruns.ts`). Each `inputs` text is rendered, then read by the
  target's input type: `string` as it is; `number` a plain decimal (`12`, `-3.5`, `1e3`; not `0x10` or `Infinity`),
  else the step fails `<label>: "<text>" isn't a number`; `boolean` `true` or `false` in any case (else `isn't true or
  false`); `enum` trimmed. An empty (or blank) value is left out, as is a key the target doesn't declare; the start's
  own check then says when a required input is missing. A number or boolean literal (not text) must match the type:
  a wrong one fails the step, except a number for a text input, which becomes its text.
- **Without `wait`** the step goes to `next` at once with `status` `started` or `queued`; the child runs on its own
  and is not cancelled with the parent. A parent that didn't wait is never moved: if its child promotes the shared
  worktree, the parent's later worktree steps fail as any run's would.
- **With `wait`** the run waits (`{kind: 'run', runId, timeoutAt}`) until the child has fully settled: ended, and
  with any main checkout it held given back by its automatic return. It then leaves by `next` with the child's
  `status` (`succeeded`, `failed` or `cancelled`) and `error`; an If on `steps.<id>.status` branches on it. A child
  that failed doesn't fail the step. A parent whose worktree is gone by then (the child promoted it, and its return
  brought the branch back under a new id) follows the child's final worktree; a parent whose worktree still exists
  never moves. If the child's automatic return failed, that final worktree can be the main checkout. The step fails
  when the time limit runs out (`status` `timedOut`; the child is not cancelled), when the child is no longer in the
  store (`the workflow run it started is gone`), and at once, before starting the child, when the run holds a main
  checkout (`Return from primary first: the workflow it starts can't promote while this run holds the main
  checkout`). The wait is checked again when armed: after a server restart a child that ended meanwhile settles it, a
  missing one fails the step. Cancelling a run that waits on a child cancels the child too, with a note on the child
  (`Cancelled with its <name> run`); a child of a step without `wait` is left running.
- **References.** A save checks the step against the project's workflows (`runWorkflowProblems`, with
  `workflowRefsOf`): errors for a missing target (`that workflow isn't in this project`), the workflow itself (`a
  workflow can't start itself`), a target that isn't Run by hand, a required input not filled
  (`Fill <label>: <name> needs it`), an enum literal (no `{{`) that isn't one of the target's options, and a target
  that needs a worktree started from a step where the run may have none (`… add Create worktree before it, or let
  <name> run without one`). A key the target no longer has is a warning. An error stores the workflow `enabled:
  false`, as any error does. Starting a run doesn't check them (the step fails when it runs).

**Sessions.** A session that Start agent (or with `workflowTrekSteps` Run quick button, or with `workflowAgents` each agent of Start agents) starts carries the server-only `Session.context`
`{kind: 'workflow', workflowId, runId, nodeId}`, titled `<title>` (default `<workflow name> · <node id>`, a Start agents agent's `<workflow name> · <node id> · <key>`; with a
session type the type's name; a quick button's label) and
sized as an automation's run tab until a client attaches. It is not a run tab: every run starts its
own, an ordinary session the user can close, and a worktree's when the run has one; without a
worktree (or with `where: global`) it is a Global session and shows in the Global drawer. A `context` param of `session.start`
is still `BAD_REQUEST`. It is recorded in the project history as started by `trek`, with the reason
`workflow <name> run <id>`.

### Approve each step

With `workflowStepApproval`, a run with `stepApproval: true` (the workflow's `settings.stepApproval`, or a hand run's
`workflow.run` `stepApproval`, fixed at start) waits before every step but the trigger, End and Request decision (it
already waits for a person, and a gate before it would share its run, step and index, so a late gate answer could
answer its question). The step's record is
added as `waiting` (no inputs yet: its templates render when it runs) and the run waits on
`{kind: 'decision', gate: true, question: 'Run step <id> (<kind label>)?', options: [run "Run step", rest "Run the rest", stop "Stop run"]}`
with no time limit. It is a pending decision like a Request decision's (`Project.pendingDecisions`, the `attention`
topic, `workflowRun.answer`, MCP `answer_workflow_decision`). `run` runs the step in that record (its `startedAt` the
answer's time, `approval: {key, by, at}` kept on it); `rest` does too and clears `run.stepApproval`, so later steps
don't wait; `stop` cancels the run (the record `cancelled`; an MCP answer's caller becomes `cancelledBy`). A record
that runs again (Work through findings' next finding, a Promote woken from its queue) doesn't wait again. The gate
survives a restart; a server stopped after an approval but before the step ran handles that step as any step it
stopped during (a side effect is interrupted; any other waits at its gate again), and a Promote approved but not yet
started goes back into its main-checkout queue.

### Handling a run

With `workflowRunHandling`, a client or an agent (over MCP) can pause a run, act on its current step, and run a failed
or cancelled run again. Each method returns `{run}`, the run as it is now, and the run's other changes reach the client
as any run's do. Who acted is `by`: the client kind (`desktop` for a window, which sends none; `web` or `phone`, as its
`hello` declares it: a label, not proof), or `mcp` with `agent`, the calling session and reason (`RunCaller`
`{terminalId?, sessionTitle?, reason?, runId?}`, as `startedBy`'s). It is kept as `WorkflowRun.paused` `{by, at,
agent?}` or a record's `StepRecord.manual` `{action, by, at, agent?}`, `action` `complete`, `fail`, `retry` or
`runFrom`. A newer action on the same record replaces its `manual` (a Run from here point already marked by hand keeps
only `runFrom`). Each action also adds one note to `run.notes` naming who did it: `by you` for a client, `by
<sessionTitle> (agent)` over MCP (`by an agent` when the session has no title), and the agent's reason after a colon
when one was given: `Paused by you`, `Resumed by Reviewer (agent): <reason>`, `Marked <nodeId> complete by you` (`Marked
<nodeId> complete (by <port>) by you` when the node has more than one way out), `Marked <nodeId> failed by you`,
`Retried <nodeId> by you`, and Run from here's note below with the same tail. A note made while the run's loop still
holds an older copy of the run (a pause while a step runs) is kept when that copy is saved, as the pause is.

- **Pause** (`workflowRun.pause`, a `running` or `waiting` run). The current step goes on and finishes; the run then
  holds before its next step: `status: 'waiting'`, `wait: {kind: 'paused'}`, no timer. A pause holds only before a new
  step: what belongs to the current step still runs first (a Work through findings step going on to its next finding,
  an approved gate's step, a Promote or Start stack woken from its queue), so the run pauses after it. A paused run keeps
  its main checkout, its dev stacks, any queue place, and its place as the concurrency holder. Cancelling a paused run
  ends it as any run; an ended run is never `paused`. A pause survives a server restart, held or not yet held (a held
  run stays held; a run stored `running` and paused holds at its next step).
- **Resume** (`workflowRun.resume`). Clears `paused`. A run held before its next step goes on now; one whose step hasn't
  finished yet just isn't paused any more.
- **Mark complete** (`workflowRun.completeStep`). For a stuck step: `step` must be the run's current record (its last,
  `running` or `waiting`), so a click meant for an earlier pass is refused. `port` is required when the node has more
  than one way out (its ports but `error`: an If's `true`/`false`, a Request decision's option keys…); with one, it is
  used. What the step was doing stops: its handler is aborted and its late result dropped (a command is killed), its
  wait goes, and a run waiting in a queue (a main checkout's, stack slots) leaves it, so the next in line looks. The
  record ends `succeeded` by `port` with the outputs it has (none: `{}`, so later steps read `null` for them), and the
  run goes on as after any success (an End step ends it per its outcome). Per wait: an approval gate's step is skipped
  without running; a Request decision is left unanswered (no `answer` output) and its pending decision goes; a Run
  workflow step's child run keeps running, with the note `Left the run <runId> going: <nodeId> no longer waits on it`;
  agent sessions stay open; a Promote or Return from primary marked complete changes no hold or subject. Refused while
  the step's change can't be stopped half-way: a Promote moving the branch into the main checkout (`promotingAt`), a
  Return from primary moving it out (`demotingAt`), or a Start stack's `stack.up` itself (`stackStartingAt`; the step's
  later running poll can be completed); and while the run is held paused (there is no current step: resume it first).
- **Fail step** (`workflowRun.failStep`). The same checks; the step stops as above and fails with `marked failed by you`
  (`marked failed by an agent` over MCP). Its node's On error applies: the run fails, goes on by its first way out, or
  takes its `error` port.
- **Retry step** (`workflowRun.retryStep`). The same checks; the step stops as above, its record ends `cancelled` with
  `setAside: true`, and the node runs again from the beginning in a new record (after an approval gate first, with
  Approve each step). Sessions the old record started stay open; a Start agent or Start agents step (with `reuse` too)
  starts new ones, since a set-aside record's sessions aren't reused. A Run workflow step's child keeps running (with
  the note above).
- **Run from here** (`workflowRun.runFrom`). A `failed` or `cancelled` run goes on again, in place, from `step`: any record
  it reached that isn't set aside (the failed one included). The run takes the workflow as saved now (a fix applies):
  `snapshot`, `workflowVersion` and `workflowName` are replaced. That record and every later one are set aside, and
  that record's `manual` is `{action: 'runFrom', …}`. `error`, `endedAt`, `cancelledBy` and `wait` are cleared, the
  note `Ran again from <nodeId> (<kind label>) on version <n> by you` (or `by <sessionTitle> (agent): <reason>`, as above) is added, and the run is `running`, making a new record for
  that node. Its `inputs` are kept as they were and aren't checked again against the new version (an input the new
  version added is `null` to templates); its `subject`, `stepApproval`, findings and earlier records stay. A run a Run
  workflow step started may run again; its parent already went on and isn't told again. A Work through findings step
  run again works the findings of the latest live (not set-aside) reviewer pass. While no other run of the workflow is
  active, the rerun run becomes the workflow's `lastRun` again (after a restart, the summary rebuilt from the store may
  show a newer run until the rerun run saves again). The project history records each end of the run: the first as
  `workflow-run:<runId>`, the end after the n-th Run from here as `workflow-run:<runId>:<n>`.
  - It is refused while the run is still going, while a cancelled Promote, Return from primary, Start stack or Stop
    stack is still in flight (try again in a moment; any other step still stuck in its handler is dropped and the run
    goes), and while the ended run still holds a main checkout, lists dev stacks or has give-back work pending on a
    worker (its automatic return and stack stop run first). A hold or stacks given back at the run's end aren't taken
    again: a later Promote or Start stack takes them anew.
  - Unless the workflow's concurrency is `parallel`, another active run of the workflow on the same concurrency key
    (`concurrencyKey`, else the subject's worktree) refuses it: nothing is queued. The refusal says `on this worktree`
    for a key that names one (even when the run's subject has since changed or gone), else `in this project`.
  - An ended run's shell steps keep only the last 4096 characters of their `stdout` and `stderr` (as stored), so a
    rerun's later steps read those tails for the earlier steps.

**Set-aside records.** A record with `setAside: true` (a retried record; every record from a Run from here point on) stays
in `steps` and in the run's history, but no longer counts: `steps.<id>.*` and `steps.<id>.passes` skip it, the run never
goes on from it (the next step follows the last live record, or `startAt`), and its findings no longer count (a
Work through findings step works the latest live pass's). A session of a set-aside pass can't report findings
(`report_finding`: `this session's pass was set aside: its findings no longer count`). `MAX_RUN_STEPS` (200) counts every
record, set-aside ones included. `WorkflowRun.startAt` `{nodeId}` is the node the run's next record is for (Retry step,
Run from here), stored so a server restart before that record still starts it there; it is cleared in the save that adds
the record. After a restart, a retried or rerun record that was running with no side effects starts again at that same
node (whatever the edges say), as any such step does; one with side effects is interrupted as usual.

**Known limits.** A retried or completed step's sessions stay open, and a Run workflow child keeps running (with a note);
the run's inputs aren't checked again against the version a Run from here takes; a main checkout or stacks given back at
the run's end aren't taken again; ended runs keep only output tails.

### Worker worktrees

Capability `workerWorkflows` (worker servers 2c-1; see [Worker servers](#worker-servers)). A workflow run stays on
home, and so do its saved data and history. Its lookups read the combined view (home's rows plus the workers'), and
its calls go through the hub as a client's wire calls do (`routeInternal`): `session.*` and `worktree.create` with a
`server` reach the worker, and the hub's placement rules and errors apply. A call that reaches an offline worker fails
the step with `NOT_CONNECTED`.

- **Starting a run.** `workflow.run` naming a worker's worktree is answered by home (`HOME_ANSWERED`, not forwarded).
- **Sessions.** Start agent, Start agents (and their reuse), Work through findings and Run quick button start their
  sessions on the worker when the worktree is its; the worker gets no `context`. Home keeps them in
  `WorkflowRun.workerSessions` (`{[sessionId]: {nodeId, workerId, name}}`), saved with the run. `report_finding` and
  the own-run guards (a run's session can't cancel or answer its own run) read it for a worker session, and
  `request_decision` from one reaches the worker as `session.requestDecision`.
- **`StepRecord.server`** (`{id, name}`) names the worker a step's session or new worktree is on. Absent on home.
- **Waits.** A session wait follows the worker's sessions through home's mirror of them. While the worker is offline
  the wait stays open, the step has `StepRecord.offline: true` and its time limit still applies. When the worker
  reconnects the wait is checked again: a session that ended meanwhile, or is gone, counts as exited. A session that
  was stopped counts as exited. Detaching the worker ends those waits as exited.
- **Create worktree** has `server` and `requires` (a list of labels, see [Server labels](#server-labels)). Empty or
  `home` means home; Needs labels with no server means `auto`; otherwise a worker's id. On a worker the step tries the
  existing branch, then a new one (never a failure for a branch that exists). Source `pr` works on any
  target: `pr.resolve` and `branch.setPr` run on home, and the hub turns the create's `fromPr` into `fromPrRef` for a
  worker (2c-2a).
  The `server` output is the id of the server it went to (`home` when home); `worktree.server` is the server's name.
- **Run command** (2c-2a) runs on the worker that holds the worktree: home renders the command and its `TREK_WF_<n>`
  values and sends `worktree.exec` through the hub, with a fresh `callId`; cancelling the run sends
  `worktree.execCancel`, and so does home giving up on a call that answered `TIMEOUT`. Its outputs and failures are
  as on home. A worker known to be offline fails the step with "`<name>` is offline"; one that drops during the call
  fails it with "`<name>` went offline while the command ran" (`NOT_CONNECTED`). Home waits up to the step's time
  limit plus 30 s for the answer.
- **Decide in agent mode** (2c-2a) on a worker's worktree asks the agent on home, in a temporary folder (as a run
  with no worktree does).
- **Run quick button** (2c-2a): `[repo_path]` of a worker's worktree is the worker's clone (`Worktree.serverRepoPath`);
  text sent into a Global tab about a worker's worktree starts with the line "(paths are on `<name>`)".
- **Start stack, Stop stack** (2c-2b) run the stack on the worker (`workerStacks`); its URLs are the worker's own
  (they open on that machine). `maxRunningStacks` counts each server's stacks apart, one line per server.
  **Promote, Return from primary** (2c-2b) use the worker's own main checkout (`workerPromote`), one line per server.
  These four steps fail at once while the worker is offline ("`<name>` is offline") or detached ("`<name>` is no
  longer attached to this project"). A Promote or Start stack already waiting in line keeps waiting, with the offline
  note, and looks again when the worker is back (a Promote also when the worker's rows change). A detach fails it with
  "`<name>` is no longer attached to this project". A Start stack waiting until its stack runs keeps looking while
  the worker is offline. A run that ends while its worker is offline leaves the stack running (note "Dev stack of
  `<branch>` left running: `<name>` offline") or the branch in the worker's main checkout ("`<branch>` left in
  `<name>`'s main checkout: offline"). Home stops or returns it when the worker is back, with a second note. The list
  is in home's memory: a home restart loses it, and the stack keeps running or the branch stays in the worker's
  main checkout until the user stops or returns it. A worker that drops during the run-end stop or return
  (`NOT_CONNECTED`, not detached) leaves it the same way, with the same note. While a stop or return is left for a
  worker, that worker's stack slots or main checkout wait for it: a run in line goes after it, and a Start stack on
  the worktree whose stop is left waits in line (as for a stack still stopping) rather than take the stack that stop
  takes down. One that fails because the worker dropped again stays left for its next return. A detach drops it
  with a note.
- **Triggers** (2c-2a). The PR and ticket triggers read the combined view: a PR linked to a branch checked out on a
  worker, or a ticket linked on one, starts its runs on the worker's row (the PR watch polls it with home's provider;
  its prompts and notices stay on home's worktrees). A schedule's pinned worktree may be a worker's too. While that
  worker is offline, the start is **held**: one per workflow and worktree, a newer event replacing it. It starts when
  the worker is back online. It is dropped when the workflow is turned off, deleted or given another trigger, when
  the worktree leaves the project (removed, worker detached), or when the start is refused then (that refusal is the
  workflow's last trigger problem). A restart of home loses it. Each step is a `workflow.held` history entry on the
  workflow: "PR event for `<branch>` waiting for `<worker>`", "… started", "Held … dropped: `<why>`" ("home
  restarted" after a restart).

## Tasks

With the capability `tasks`, a project holds a to-do list, `Project.tasks` (in list order, saved
with the project and published on the project topic; absent when empty). The setting
`ProjectSettings.tasksEnabled` (absent = on; set with `project.updateSettings`) switches Tasks off
for a project: while it is `false`, every `task.*` method and every task MCP tool fails with
`TOOL_ERROR` "Tasks is turned off in this project's settings". The tasks stay in the project.

```ts
interface Task {
  id: string
  title: string          // 1-200 characters, one line
  details?: string       // markdown, at most 20000 characters; absent when empty
  status?: string        // free text, one line, at most 80 characters; absent when empty
  createdAt: number      // ms since the epoch
  updatedAt: number      // bumped by every change, and always strictly greater than before
  completedAt?: number
  archivedAt?: number
  starts?: TaskStart[]   // newest last, the last 20
}
interface TaskStart {
  at: number
  repositoryId: string
  worktreeId: string
  branch: string
  sessionId?: string     // absent when the worktree was made but its session failed to start
}
```

Titles are not unique. A project holds at most 500 tasks. `title` and `status` are trimmed and
may not contain control characters (C0, DEL or C1), line or paragraph separators (U+2028,
U+2029), or bidi overrides and isolates (U+202A–U+202E, U+2066–U+2069); `details` is trimmed,
may hold newlines and tabs, and may not contain the other control characters or the bidi
overrides and isolates.

| Method | Params | Result |
|---|---|---|
| `task.save` | `{projectId, task, expectedUpdatedAt?}` | `{id, updatedAt}`. `task` is `{id?, title, details?, status?}`: no `id` creates the task at the end of the list (`CAPACITY` at 500), an `id` updates it (`NOT_FOUND` if unknown). An update replaces the text fields: `details` or `status` left out, `null` or `''` clears it. With `expectedUpdatedAt` (an integer) an update fails with `CONFLICT` when the stored `updatedAt` differs. `BAD_REQUEST` for a missing or empty title, a field that is too long or the wrong type, or control characters |
| `task.setCompleted` | `{projectId, taskId, completed}` | `null`. Sets `completedAt` (keeping the first time) or clears it; `NOT_FOUND` for an unknown task, `BAD_REQUEST` for a non-boolean. Setting the state it already has is a no-op: nothing is saved or published and `updatedAt` stays |
| `task.setArchived` | `{projectId, taskId, archived}` | `null`; as `task.setCompleted`, for `archivedAt`. A task can be both completed and archived |
| `task.delete` | `{projectId, taskId}` | `null`. `BAD_REQUEST` unless the task is archived; `NOT_FOUND` for an unknown task |
| `task.reorder` | `{projectId, taskIds}` | `null`. `taskIds` is every task id of the project exactly once, in the new order; anything else (a missing, repeated or unknown id, a non-list) is `BAD_REQUEST` |
| `task.start` | `{projectId, taskId, repositoryId, llm?, workflowId?}` | `{worktreeId, sessionId, branch, linkWarnings?}`, or with `workflowId` `{worktreeId, branch, runId?, runError?, linkWarnings?}`: see below |

Every method also answers `NOT_FOUND` for an unknown project.

**`task.start`** makes a new worktree for the task in the repository `repositoryId` (`NOT_FOUND` if
the project has no such repository) and starts an agent session in it. `BAD_REQUEST` for an
archived task, or when no free branch name is left; `GIT_ERROR` when git cannot read the
repository's branches. Before any worktree is made, an `llm` the session would refuse or an agent
turned off in the project is `BAD_REQUEST`, and a project or server at its session limit is
`CAPACITY`. A completed task can be started.

The branch is `task/<slug>`, the slug being the title in lower-case ASCII letters, digits and single
dashes, at most 40 characters (`task` when none are left). When that branch exists locally, or the
default worktree folder for it exists, `task/<slug>-2` up to `-99` are tried, and `BAD_REQUEST`
follows if all are taken. The worktree is made as `worktree.create` with `createBranch: true` makes
one (its errors are `task.start`'s, and its `linkWarnings`, when it has any, are in the result).

The session starts in it as `session.start` does, titled with the task's title (cut to the title
limit), with `llm` (the project's default agent when unset, as `session.start` picks it). Its first
message is the task's title, a blank line, its details (when set), a blank line and `This is Trek
task <id> ("<title>"). Use the get_task tool to reread it and complete_task when it's done.`. The
start is recorded in the task's `starts` and its `updatedAt` bumped; if the task changed meanwhile it
is recorded on what is stored, and if the task was deleted meanwhile nothing is recorded.

With `workflowId` (`workflowTriggers`) no session starts: once the worktree is made the workflow's
task trigger starts a run on it, `task.*` being the task (its details as `task.description`). Before any
worktree is made, an unknown workflow is `NOT_FOUND`, one that is off `CONFLICT` (`the workflow is off`),
one whose trigger is not a task trigger `BAD_REQUEST` (`the workflow doesn't start on a task`), and a
server that runs no workflows `TOOL_ERROR`; `llm` is refused (`BAD_REQUEST`, `llm doesn't apply when a
workflow starts the task`) and the session limit is not checked. The result's
`runId` is the run; a start the workflow refuses keeps the worktree and answers `runError` (also kept
as the workflow's `lastTriggerProblem`). The task's `starts` entry has `workflowId` and no `sessionId`.

If the session cannot start, the worktree stays (as after `create_worktree` followed by a failed
`start_session`), the start is recorded without `sessionId`, and the method fails with the session
failure's error code (`TOOL_ERROR` when it has none a client may see), its details when it has any,
and the message `Created the worktree on <branch>, but its session did not start: <reason>`.

The task MCP tools (`list_tasks`, `get_task`, `save_task`, `complete_task`, `archive_task`) are in
the table under [MCP tools](#mcp-trek-dev-on-the-server); they resolve a task by id, then by title.

## Changes tab review

With the capability `review` (phase 5c-2), a client can pick what the Changes tab compares and
write line comments on the diff, which go to one of the worktree's sessions as one queued prompt.
The tab stays read-only: nothing stages or reverts.

`worktree.changes` and `worktree.diff` take an optional `source`:

| `source` | Compares |
|---|---|
| absent, or `{kind: 'branch'}` | The branch against its base: the merge-base with the default branch (`origin/HEAD`, else `origin/master`, `origin/main`, `master`, `main`) to the working tree, untracked files included. The only view a server without `review` has |
| `{kind: 'uncommitted'}` | Staged, unstaged and untracked work against `HEAD` (the empty tree before the first commit); `base` is `null` |
| `{kind: 'commit', sha}` | One commit against its first parent (the empty tree for a root commit), without the working tree; `base` is `null`. `sha` must be a full lowercase hex object id (40 or 64 characters, else `BAD_REQUEST`, before git runs) that names a commit in the repository (else `GIT_ERROR`). A shallow clone's boundary commit, whose parent the clone lacks, is `GIT_ERROR` too, rather than a diff of its whole tree |

`worktree.diff` also takes an optional `paths`: at most 100 file paths, each checked as a
comment's `path` (else `BAD_REQUEST`). It then returns only those files' patches, each the same as
the whole diff's (a path is literal, never a pattern; a rename is still paired with its other
side), and runs git and reads untracked files for those only. The 8 MiB total counts only them.

`worktree.commits` `{projectId, worktreeId}` returns the newest 100 commits on the worktree's
`HEAD`, newest first, as `{sha, subject, author, at}` (`at`: the author time, epoch ms; `subject`:
the first line, at most 200 characters); none before the first commit. A user's `log.showSignature`
is ignored. Merges are listed, and
their diff is against their first parent. Any commit can be asked for, not only these.

A worktree's draft is its `review` in the project topic, `{revision, comments}`, saved with the
project (it survives a restart). At load and at `project.import` a comment that `review.add` would
refuse, or that repeats an id, is dropped, as is a draft left with none or whose prompt no longer
fits in one queued prompt; a revision below 1 or above 2^50 is replaced with one above the
worktree's `reviewRevision`.
Every client sees it, and every change to it, in the topic's patches. Each comment is `{id, source,
path, side, line, lineText, body, at}`: the diff it was written on, the file's path there, `side`
`old` (a removed line, numbered in the old file) or `new` (an added or unchanged line, in the new
file), the 1-based line, the line as it read then (without the diff's `+`, `-` or space), the
comment, and when it was written or last edited (the server's clock).
A comment an agent wrote through `add_review_comment` also has `by: {kind: "mcp", sessionTitle?}`
(the session's title when the call named one); only the server sets it, a `by` in `review.add`'s
params is ignored, and `review.edit` keeps it. At load and import a `by` of another shape is
dropped, and a `sessionTitle` that is not one line of at most 200 characters without control
characters is left out. The server never re-reads the
line: a client shows a comment whose line no longer reads the same as outdated, and it is still sent
with the text it was written on. `revision` goes up by one with every change and never repeats on a
worktree: the worktree's `reviewRevision`, saved with the project, is the last one handed out and
stays when the draft is sent, discarded or emptied, so a client holding an old revision gets
`CONFLICT`. The draft goes away when its last comment does.

| Method | Params | Result |
|---|---|---|
| `review.add` | `{projectId, worktreeId, source, path, side, line, lineText, body}` | `{commentId}`. `path`: 1–4096 characters; `line`: 1–10,000,000; `lineText`: at most 500 characters, empty for a blank line (clients cut a longer line, and drop its control characters); neither holds a control character (C0, DEL or C1) but a tab; `body`: not blank, at most 4000 characters, no control character but a tab and a line break (LF); at most 100 comments; and the prompt the draft would send must fit in one queued prompt (100,000 characters). Else `BAD_REQUEST` |
| `review.edit` | `{projectId, worktreeId, commentId, body, expected?}` | `null`. `expected`: the body the edit started from (`CONFLICT` if it changed); the same limits as `review.add` |
| `review.remove` | `{projectId, worktreeId, commentId}` | `null` (`NOT_FOUND` for an unknown comment) |
| `review.clear` | `{projectId, worktreeId, revision}` | `null`: the draft is discarded. `revision`: the draft the client showed (`CONFLICT` if it changed) |
| `review.send` | `{projectId, worktreeId, sessionId, revision}` | `null`: the draft is queued on `sessionId`, one of the worktree's sessions (`NOT_FOUND` otherwise; a dormant session of an unloaded worktree is accepted too, though the app offers only a loaded worktree's open agent sessions), as one prompt, and cleared, in one change to the project (one patch). `revision`: the draft the client showed (`CONFLICT` if it changed, so nothing unseen is sent). `BAD_REQUEST` when the draft is empty or the session's queue is full (100 prompts); then nothing changes |

The prompt lists every comment, grouped by the diff it was written on (`## Uncommitted changes`,
`## The branch against its base`, `## Commit <sha7>`), then by file and line, each as `<path>, line
<n>:` (or `removed line <n>`), the line quoted (`> <lineText>`) and the comment
(`reviewPrompt` in `src/shared/review.ts`; control characters are dropped from the worktree's name
there). Like every queued prompt it is not sent on its own: the
user sends it from the session's queue. An agent can read a worktree's draft with the MCP tool
`get_review_comments` (with each comment's `outdated` and who wrote it), add a comment with
`add_review_comment` and remove an agent's with `remove_review_comment`; no tool edits, clears
or sends a draft.

## Moving a worktree between servers

With the capability `move` (phase 5d) on both, a client can move a worktree from one server (the
source) to another (the target). The servers never talk to each other: the client relays, over its
two connections. The branch travels through `origin` (both clones need it, the same repository);
the uncommitted work travels as one patch; a Claude session's history is copied so it resumes on
the target. Only a worktree on a branch moves, never a repository's main checkout.
The branch's history travels too (see [Worktree history](#worktree-history)).

The client's order, and what each step leaves behind when it fails:

1. `move.prepare` on the source (read only) and `move.candidates` on the target: what moves, and where.
2. `worktree.unload` on the source, if it is loaded (`move.export` refuses a loaded worktree, `IN_USE`).
3. `move.export` on the source: changes nothing.
4. `worktree.push` `{setUpstream: true}` on the source: the branch is on origin. A failure here, or
   a cancel up to here, changes nothing but the push itself; the client loads the source again.
5. The histories, if any session is carried: `move.begin` on the target opens a transfer, then for
   each session, in order, `move.history` on the source reads a chunk (at most 4 MiB, base64) and
   `move.upload` on the target appends it at its `offset`. A failure or a cancel here: `move.abort`
   on the target, and the source is loaded again.
6. `move.receive` on the target, with the `transferId`: builds the worktree, or undoes everything it
   did and fails. Either way it takes the transfer and removes its staged files. Its fetch alone may
   take 5 minutes, so the client waits longer than that (the Trek app: 7 minutes) before it calls
   the answer lost.
7. Only when the client tears the source's Docker VM or dev stack down (the user ticked it): `move.finish`
   `{verifyOnly: true}` on the source (the same checks, nothing removed; on `CONFLICT` or `IN_USE`
   as below), then `stack.destroy` and `env.destroy` on the source. This is the point of
   commitment: they are never torn down before the target has the worktree and the source is
   checked unchanged, and they need the worktree's folder, so they come before step 8.
8. `move.finish` on the source: removes its copy, only if it is unchanged since step 3 (its HEAD,
   its uncommitted work and the carried histories). On
   `CONFLICT` or `IN_USE` the client undoes the target's copy with `move.unreceive` (the
   `undoToken` from step 6: the worktree, the branch it created, the branch data, the PR watch and
   the histories it wrote all go back) and loads the source again. Should `move.unreceive` refuse
   (`NOT_FOUND` after a target restart, `IN_USE` or `CONFLICT` when the target's copy was loaded or
   changed meanwhile), both copies stay; the Trek app does not fall back to `worktree.remove`,
   which could neither tell the target's copy is unchanged nor put its branch data and histories
   back. The exception: once step 7 tore the source's VM or stack down, a `CONFLICT` or `IN_USE`
   here keeps both copies (no `move.unreceive`), since the source's machine state is already gone;
   the client says so, for the user to compare them and delete one. Any other failure here keeps
   both copies too, and the client loads the source again; a lost answer (`NOT_CONNECTED`,
   `TIMEOUT`) means the source's copy may or may not have been removed, so the client says to check.

| Method | Params | Result |
|---|---|---|
| `move.prepare` | `{projectId, worktreeId}` | `{branch, origin, repoName, dirty, loaded, sessions, reviewComments, queuedPrompts, prWatch, ignored, ignoredCount, hiddenChanges, hiddenChangesCount, nestedRepos}`. `origin`: `git remote get-url origin` of its repository, or `null`. `sessions`: each `{title, provider, carried, reason?}`; a second session resuming the same `agentSessionId` as a carried one is not carried. `ignored`: the worktree's ignored files and folders outside its linked symlinks (the `linkedDirs` entries that are, in this worktree, symlinks into the main checkout; one that is a real folder here is the worktree's own and is listed like any other) (`git ls-files --others --ignored --exclude-standard --directory`, a folder ending in `/`), `hiddenChanges`: its files flagged assume-unchanged or skip-worktree and present on disk (`git ls-files -v`); neither moves, and both are deleted with the source. Each at most 50 paths, sorted; the counts are all of them. `nestedRepos`: its untracked folders that are git repositories of their own (`git ls-files --others` lists them as folders), without the trailing `/`, at most 50, sorted: `move.export` refuses while there is one. `BAD_REQUEST` for a main checkout or a detached HEAD |
| `move.export` | `{projectId, worktreeId}` | `{branch, head, patch, sessions, notCarried, branchData, fingerprint, history, serverName}` (the last two: see [Worktree history](#worktree-history)). `patch`: every change against HEAD, untracked files included and ignored ones not, built in a throwaway copy of the index (`GIT_INDEX_FILE`: `git add -A`, then the plumbing `git diff-index --cached -p --binary --full-index --no-textconv --no-ext-diff --no-renames --src-prefix=a/ --dst-prefix=b/ -U3 HEAD`, with `core.quotepath=false` and `diff.suppressBlankEmpty=false`), so the worktree's own index is never touched and no git config or `.gitattributes` diff driver (textconv, `diff.noprefix`, `diff.context`, `diff.suppressBlankEmpty`, renames, color) shapes it; of the repository's `linkedDirs` (normalized as for `repo.update`), those that are in this worktree symlinks into the main checkout (what worktree creation links) are left out, since the target links them itself; one that is a real folder or file here (checked in, or never linked) is carried like any other path, and a target that links it instead refuses the move (`move.receive` below); `''` when clean, and refused (`GIT_ERROR`) when it is empty while the work tree differs from HEAD outside the linked symlinks. At most 8 MiB, the untracked files measured before git hashes them (`BAD_REQUEST`, as is a patch too big to read), valid UTF-8 (a text file in another encoding would not survive the frame), no untracked nested git repository (`git add -A` would carry only a gitlink; the message names it), and the whole answer at most 14 MiB as JSON (the escaping of quotes and control characters can grow a patch past the 16 MiB frame, and `move.receive` carries it again), else `BAD_REQUEST`. `sessions`: the carried ones, each `{title, llm, agentSessionId, historyBytes, historySha256, sessionTypeName?, systemPrompt?, complete?}` (the history's bytes travel by `move.history`). `notCarried`: one line per session left behind. `branchData`: `{note?, tag?, customTags?, ticket?, pr?, prWatch?, env?, prOpenPending?, prOpenPendingAt?}`, the tags by name, `prOpenPending` `true` with `prOpenPendingAt` while `pr`'s workflows' `opened` mark is set (`workflowData`; a target without it drops them), `env` the branch's Docker `.env` text, also in `pluginSettings.env.env`, which it mirrors (a client leaves both out for a target without `env`). `fingerprint`: a hash of `head`, `patch` and each carried history's `agentSessionId`, size and sha256. `IN_USE` while loaded |
| `move.history` | `{projectId, worktreeId, agentSessionId, offset}` | `{data, offset, total, done}`: base64 of at most 4 MiB of the session's history from byte `offset`; `done` once `offset` plus the chunk reaches `total`. Only a carried session (a Claude one with a saved history of at most 64 MiB) of an unloaded worktree (`IN_USE`; `NOT_FOUND` for another session; `BAD_REQUEST` for an offset past the end). Only the conversation's `<id>.jsonl` travels: Claude's `<id>/` folder beside it (subagent transcripts, tool results) stays in the source machine's `~/.claude`; the resumed conversation still reads, but its subagents' transcripts are not there |
| `move.finish` | `{projectId, worktreeId, fingerprint, verifyOnly?, toServer?, teardown?}` (`toServer`: see [Worktree history](#worktree-history); `teardown`: see [Worktree teardown](#worktree-teardown), not with `verifyOnly`) | `null`: with `verifyOnly`, only the checks below, nothing removed; else the worktree is removed (`git worktree remove --force`, then from the project, with its sessions and its review draft), and the branch's PR watch ends. `CONFLICT` if its HEAD, its uncommitted work or a carried session's history changed since `move.export` (`fingerprint`; a patch that can no longer be built, too big or not UTF-8, counts as changed), `IN_USE` if it was loaded again; then nothing changes. `CONFLICT` too while the worktree is being torn down |
| `move.candidates` | `{origin, branch}` | `[{projectId, projectName, repoId, repoName, path, blocked?}]`: each project's registered repository whose origin names the same repository (ssh, https and `file://` forms compare equal: `normalizeOrigin` in `src/shared/move.ts`), with the default worktree path (`<repo>-<branch>`), and `blocked` when the branch name is not valid there (`git check-ref-format`), the branch is checked out there already, the path exists, or the path is outside what the server may use |
| `move.begin` | `{projectId, repoId}` | `{transferId}`: a staged upload for one move into this repository: a 0700 temp directory on the target. At most 4 at once (`CAPACITY`); one nobody has written to for 10 minutes is removed (swept by every later `move.begin`, `move.upload` and `move.receive`) |
| `move.upload` | `{transferId, agentSessionId, offset, data}` | `{size}`: appends `data` (base64, 1 byte to 4 MiB) to that session's staged history. `offset` must be what is staged for it so far (else `CONFLICT`), so chunks go one at a time, in order. At most 64 MiB a session, 50 sessions and 512 MiB a transfer (`BAD_REQUEST`); `NOT_FOUND` for a finished, aborted or swept transfer |
| `move.abort` | `{transferId}` | `null`: the transfer and its files go; an unknown one is fine. One with a chunk being written is gone at once (`NOT_FOUND` from then on) and its files go when the write ends |
| `move.receive` | `{projectId, repoId, branch, head, patch, sessions, branchData, transferId?, history?, fromServer?}` (`history`, `fromServer`: see [Worktree history](#worktree-history)) | `{worktreeId, dropped, undoToken, serverName}`. See below. `dropped` can also get up to two lines about history: entries it could not read, and oldest entries left out over the 500 kept. `transferId` is required when `sessions` isn't empty, and must be a transfer begun for this repository. `undoToken`: for `move.unreceive`, within an hour, on this server (kept in memory only) |
| `move.unreceive` | `{projectId, repoId, undoToken}` | `null`: undoes that `move.receive` whole, once: the new worktree is removed (`--force`) with its row and sessions, the branch the receive created is deleted (or one it fast-forwarded moved back) if still at `head`, the branch data is put back as it was before (a PR watch the receive started ends), and the history files and the history folder the receive created are removed (a history it replaced keeps the moved copy). `NOT_FOUND` for an unknown, used or expired token (or one for another repository); `IN_USE` if the new worktree was loaded since; `CONFLICT` if its HEAD or uncommitted work changed since the receive, or while a `move.receive` of the same branch into the repository runs (the two share one lock); then nothing changes |

`move.receive`, in order: refuses (`CONFLICT`) a branch already checked out in the repository or a
default path that exists, or one another `move.receive` is bringing into the repository right now; fetches (within 5 minutes) `refs/heads/<branch>` from origin into `origin/<branch>` and
refuses (`CONFLICT`) when it is not at `head`; creates the local branch tracking it (or
fast-forwards an existing one that is behind `head`; `CONFLICT` when it has commits `head` lacks);
checks it out at the default path (linking the repository's `linkedDirs`), checks `HEAD` is
`head`, applies `patch` (`git apply --binary -p1 --whitespace=nowarn`, with `apply.ignoreWhitespace=no`: all of it unstaged, staged files included; a file under a `linkedDirs` entry this server linked, where the source had a real folder, is refused, `GIT_ERROR` naming it), then builds this worktree's own patch the way `move.export` does and refuses (`GIT_ERROR`) unless it is `patch` exactly (compared by sha256, each hunk header's function context aside), so a target whose git sees the work differently (another `core.autocrlf`, excludes file or filter) never takes the move; checks each
session's staged history has its `historyBytes` and `historySha256` (else `BAD_REQUEST`: it did not
arrive whole; `sessionTypeName`, like `title`, at most 200 characters) and copies it to `~/.claude/projects/<the new path, encoded>/<agentSessionId>.jsonl` (mode
0600) under the server user's HOME; and adds the worktree's row, unloaded, with one saved session
per carried one (a new `id`, the same `agentSessionId`, `idle` or `complete`, an empty queue; its
session type by name), and the branch data on top of what the project already has for the branch,
the tags by name. A failure at any step undoes the ones before it (the worktree, the branch it
created or moved, the history files it wrote and the history folder if it created it) and answers the error. `dropped`: what did not come
across, one line each (a tag or session type the project lacks, a PR watch on a server whose gh
is not signed in). Limits: at most 50 sessions, only Claude ones (`agentSessionId` a session id, no
two alike), each history 1 byte to 64 MiB, an 8 MiB patch, the project's 500 sessions.

What moves: the commits (through origin), the uncommitted work (unstaged), Claude sessions that
have a saved history of at most 64 MiB (copied, not moved: the source's file stays), the note, the workflow and custom
tags (by name), the ticket, the pull request link and its watch, the branch's Docker `.env` text. What does not: other agents'
sessions (closed with the source), queued prompts, the review draft, the staged/unstaged
split, ignored files, and changes to files flagged assume-unchanged or skip-worktree (the last
two are deleted with the source; `move.prepare` lists them so the client can warn). A Docker environment (VM) or dev stack for it on the source's machine is not moved: the app
tears it down (step 7) when the user leaves "Tear down its VM and stack" ticked, and refuses to
move while one runs when they untick it (a stopped one then stays behind).

## Worker servers

Capability `worker`. One project can run its worktrees on several servers. The project lives on one
**home** server (settings, tasks, workflows, automations, history, branch data); the user attaches
**worker** servers, each holding a clone of the same repository. Clients keep one connection, to
home: the home server connects to its workers (as an ordinary v2 client), merges their worktrees into
the project topic and routes calls for them. Both home and the worker must advertise `worker`.

**Attaching.** The client calls `server.mintWorkerToken {homeServerId, homeName}` on the worker over
its own connection; the worker creates a named token (`worker-<homeName slug>-<8 hex>`, full access; the worker logs which token minted it) and
returns `{token, name}`, the plaintext once. The client then calls
`project.attachWorker {projectId, url, token}` on home, which stores the token in its 0600 secrets
(keyed by the worker id), saves the entry and connects; the answer is `{workerId}`. The token is a full-access token on the
worker, and home connects out to the URL as given: only a signed-in client of home can ask it to, and agents'
MCP tools, workflows and automations cannot attach, detach or route through workers. On each
connection home calls `worker.bind {homeServerId, homeProjectId, homeProjectName, repos: [{repoId, origin}], settings?}`
on the worker. The worker creates, or reuses (same `workerOf`), a project holding, for each home repository,
the registered repo whose origin names the same repository (`normalizeOrigin`), and answers
`{projectId, repos: [{homeRepoId, repoId | null}]}`. A `null` repoId means the repository is not on that
worker: nothing for it is placed there. `settings` carries the home project's settings a session start
reads (`sessionTypes`, `llmDefault`, `sessionSystemPrompt` and `plugins`; not the agent plugins' own launch
settings, which may name a path on home's machine: a worker launches with its plugins' defaults). The worker stores them in
its hidden project, replacing that subset on each bind (a key home no longer has is removed), checked as
`project.updateSettings` checks them: a value that fails there (a session type naming an agent the worker
lacks) is left out, not the bind; of `plugins` only the worker's agents' plugins' entries are taken. Without
`settings` (an older home) nothing changes. Home binds again whenever that subset of its settings, or its repositories, change. `project.detachWorker {projectId, workerId}` disconnects, drops
the overlay and the token; the worktrees stay on the worker, and attaching again brings them back.
The worker's token is not revoked by it. Deleting the home project drops its workers' tokens from home's
secrets too. `project.setWorker {projectId, workerId, accepting}` sets
whether Auto may place new worktrees there. A second entry that reaches a server already attached under
another URL (the same serverId) stays `incompatible` ("already attached as <name>") and never binds. `project.reattachWorker {projectId, workerId, token}` replaces
a worker's stored token (after `needs-auth`, with one newly minted on the worker) and reconnects with it;
the answer is `null`, and an unknown worker is `NOT_FOUND`.

**Agents on a worker (2a).** An agent in a hidden worker project keeps the worker's MCP URL and token. When the
project was bound by a home that sent `homeTools` (and `homeInstructions`), the worker answers `initialize` with
`homeInstructions` and `tools/list` with `homeTools`, and each `tools/call` becomes a
`worker.toolCall {projectId, callId, tool, args}` event on the connection that bound the project. Home runs it on
the home project. A `worktree` argument in such a call resolves in the combined view, and a path that worker shares
with home or another worker names that worker's own row. Where `terminalId` is the caller (`$TREK_TERMINAL_ID`: `get_current_session`, `request_decision`,
`report_finding`, the attribution `terminalId` of the worktree, review, automation and workflow tools, the plugins'
tools, and any other tool's),
home runs it as that session, which must be one of that worker's rows as home publishes them (one of home's own,
another worker's, one two workers both report, or one home has not seen yet is `FORBIDDEN`). Where `terminalId` is
the session the tool acts on (`send_prompt`, `enqueue_prompt`, `remove_queued_prompt`, `send_keys`, `read_terminal`,
`close_session`, `rename_session`, `mark_session_complete`, `restart_session`, `focus_session`), it is not checked:
a worker's agents act on home's sessions as home's own agents do (a worker's session is `NOT_FOUND` until 2b); these
tools record no attribution from it. Home answers `worker.toolResult {projectId, callId, result | error: {code, message}}` (answer `null`),
accepted only from the binding connection for an open call; one with neither `result` nor `error` is a `null` result
(JSON drops `result: undefined`), and one with both is `BAD_REQUEST`. Machine-local tools (`sim_*`, `get_stack`,
`start_stack`, `stop_stack`, `read_stack_log`) answer "not available on worker servers yet". A call waits at most
16 minutes (the longest tool wait, `promote_to_primary`'s 15 minutes for a window's answer, plus a minute); a dropped binding connection fails open calls with
`NOT_CONNECTED`, and later calls answer "the home server is not connected" (also when the connection closed while
the bind was still running, or a call could not be sent on it). A bind with `homeTools` also saves `workerOf.bridged: true` on the worker
project: after the worker restarts, until home binds again, its `tools/list` is empty and every `tools/call` (a tool
listed before the restart too) answers `NOT_CONNECTED` "the home server is not connected", never the worker's own
tools. A re-bind without `homeTools` removes the bridge and the flag (the
agents get the worker's own MCP back), and deleting the worker project removes the bridge; either fails its open calls with
`NOT_FOUND` ("the project was removed"). Home sends `homeTools` only to a worker
whose welcome lists `workerTools`, and leaves the machine-local tools out of them. Home answers a call it had
running when the worker went offline on a still-open connection (a failed re-bind, say) with `NOT_CONNECTED` at once,
and a new call that comes while it is offline the same way ("the home server lost this worker; try again"). Home
binds again whenever its tool list for the project changes (a tool added or removed, or a description, input schema
or the instructions changed).
Trust: a call without `terminalId` runs unattributed on the home project, like any home agent's, so an attached
worker's agents can do what home's agents can (start sessions, run workflows): attach only workers you trust as much
as home. After 2a, tools naming a worker's worktree or session still answer `NOT_FOUND` (2b).
`load_worktree`, `unload_worktree`, `start_session` and `remove_worktree` run home's own handlers: a call through the
bridge that names a worker row (one with `server`, the calling worker's or another's, by path, branch or id) is
refused before anything runs with `BAD_REQUEST` (reason `worker`) "`<tool>` isn't available for worktrees on worker
servers from an agent yet".

**Model.** `Project.workers` (saved on home): `[{id, url, name, accepting}]`. Published only while
`workers` is non-empty: `Project.workerStatus[workerId]` = `{state, message?, load?, unmatchedRepoIds?}`
(`state`: `connecting`, `connected`, `offline`, `needs-auth`, `incompatible`) and `Project.homeLoad`
(`{runningAgents, loadavg1, cpus}`). A worker's worktrees, its main checkout included (2c-2b), are appended to the
matching home repository's `worktrees[]` with `server: {id, name}`, and `serverOffline: true` while the
worker is not connected (its last known rows). Worker worktree and session ids are kept as they are; a worker
row whose id, or a session id in it, is one of home's, or whose id another worker's row already has, is left
out (and logged): the overlay refuses only id clashes. A worker row may share its `path` with one of home's rows or
another worker's (a worker's clone at home's path, on a machine with the same folder layout): clients tell rows apart
by id, never by path. An MCP tool given such a path takes the calling server's row (a call an agent on that worker
sent through the bridge), otherwise home's.

**Path-keyed clients.** A client older than the same-path follow-up maps a path to one row, so a second row at the same
path would make it send home's row's calls (a discard, a stack, a remove) to the worker. A connection whose `hello` does
not declare `rowsById` therefore gets each project topic without the worker rows at one of home's repository or worktree
paths, or at a path a worker row before it in the project already has (the first one, in topic order, stays): its
subscribe snapshot and every `state.patch` are of that view, at the topic's own rev (a publish that changes nothing
in the view sends it an empty patch, so revs stay in step). Its `attention` topic leaves out those rows' entries too.
Everything else in the project (`workers`, `workerStatus`, home's rows, the other worker rows) is the same, and calls
still go by id. A connection that declares `rowsById` gets every row. Known gap: when a change on home alone hides or
shows a worker row (home makes or removes a worktree at that path), a path-keyed connection's `attention` topic follows
at the next attention change, not at once. A worker project home cannot read (not the expected shape, or over 5000 worktrees or 5000
sessions) is not taken: home keeps its last good rows and shows the worker `offline` with a message until a
good one comes.
Note, tags, custom tags, ticket and PR link for a worker worktree's branch live in home's branch data. A
branch checked out anywhere in the project (home or any connected worker) is refused on another server with
`CONFLICT`; home's main checkout counts, so a worker cannot take the branch home's main checkout is on. On the worker, the project made by `worker.bind` has `workerOf: {serverId, projectId, bridged?}`: it is
left out of that server's `project.list`, its `server` topic project list and its `attention` topic.

**Main checkout rows (2c-2b).** A worker's main checkout is a row of the overlay too (`isMain: true`, with `server`): clients label it "main checkout · `<name>`" and use it for that worker's Stack panel and Promote. Home's own main checkout is the only `isMain` row without `server`; "the main checkout" of a repository is per server. A branch on home and on a worker (a worker's main checkout is on its default branch too) names home's row when a client or an MCP tool resolves it by branch or name. A worker's main checkout may be at the same path as home's: it is still its own row.

**Placement.** `server.load` answers `{runningAgents, loadavg1, cpus}` (`loadavg1` is `null` on Windows, else rounded to 0.1).
Home polls each connected worker every 15 s and reads its own load in process. `worktree.create` takes
`server?: 'auto' | 'home' | <workerId>`; absent means `'home'`, so a client that does not send it keeps
today's behaviour. `auto` picks, among home and the connected, accepting workers that have the repository,
the fewest `runningAgents`, then the lowest `loadavg1 / cpus` (null counts as 0); ties go to home. The
result has `server: 'home' | <workerId>`. On a worker a new branch is cut from origin's default branch, as on
home; an existing branch is fetched from origin first (best effort). `path` (a path on home's
machine) is refused on workers (`BAD_REQUEST`, reason `worker`). `fromPr` on a worker (2c-2a) is resolved by home's
PR provider into `fromPrRef: {number, ref}` and forwarded with the call's `branch` (`prRefCreate`; a worker without
it answers the update message); home's resolution errors answer as home's own `fromPr` would; with `path`, `auto` picks home; `name` is
passed on. A server that runs no worker links (it has no serverId) answers `NOT_FOUND` for a worker id and
creates at home for `auto`.

**Routing.** Home keeps an index of which worker owns each worktree, session and pty. These are
forwarded to the worker, with `projectId` (and `repoId`) rewritten to the worker's, when the worktree,
session or pty they name is a worker's: `worktree.remove`, `worktree.teardownPlan`, `worktree.load`,
`worktree.unload`, `worktree.pull`, `worktree.push`, `worktree.changes`, `worktree.diff`, `worktree.commits`,
`worktree.dirty`, `worktree.exec`, `worktree.execCancel`, `worktree.promote`, `stack.status`, `stack.up`, `stack.down`, `stack.destroy`, `stack.log`, `session.start`, `session.restart`, `session.close`, `session.rename`, `session.sendPrompt`,
`session.enqueue`, `session.setQueue`, `session.dequeue`, `session.markComplete`, `session.seen`,
`session.dismissDecision`, `session.requestDecision`, `review.add`, `review.edit`, `review.remove`, `review.clear`, `review.send`, and
the `pty.*` calls. After a forwarded call succeeds, home waits until its mirror of the worker has reached the
worker's response rev and the overlay is republished, then answers with its own project rev (a client never
sees a worker's rev). `session.start` and `session.restart` answer the new pty's id as home publishes it
(`w<n>:<ptyId>`). A worker's error passes through unchanged (code, message, details). A call to an offline
worker answers `NOT_CONNECTED`. A forwarded call is recorded (worktree history, who did it) on the worker, under
home's token there, not in home's history (phase 2). Home's call to the worker times out after the SDK's 60 s,
except `worktree.create` (7 minutes: it may fetch), `worktree.remove` with a `teardown` (10 minutes, as a
client's own teardown request) and `worktree.pull` / `worktree.push` (3 minutes); 2c-2b adds `stack.down` / `stack.destroy` (5 minutes: `stack.sh` first waits up to a minute for a running `up` to exit) and `worktree.promote` / `worktree.demote` that are not a dry run (10 minutes); a timeout answers `TIMEOUT`.
`worktree.exec` and `worktree.execCancel` (2c-2a) are forwarded for home's own workflow steps only: a client's wire
call naming a worker's worktree answers `UNAUTHORIZED`. `worktree.exec` waits for its own `timeoutMs` (at most 120
minutes) plus 30 s.

`worktree.demote`, `worktree.primaryFree` and `stack.usageInternal` (2c-2b) are routed by their `server` param
(absent or `'home'`: home; a saved worker id: forwarded without `server`; another: `NOT_FOUND` "no worker `<id>` in
this project"). `worktree.primaryFree` and `stack.usageInternal` are home's own (INTERNAL_ONLY, like
`worktree.exec`; its workflow steps): a client's call naming a worker answers `UNAUTHORIZED`. `stack.usage {server:
<worker>}` is answered by home's hub: the worker's `stack.usageInternal` count with home's `maxRunningStacks`.
`worktree.promote` with a `requestId` is always answered by home (it binds the request, then forwards a plain
promote). A worker that lacks the capability a forwarded method needs (`workerStacks`, `workerPromote`) answers
`BAD_REQUEST` "`<name>` needs an update to run stacks / promote" (`details.reason: 'worker'`). On the worker,
`worktree.primaryFree` and `stack.usageInternal` are accepted from home's link token only (`UNAUTHORIZED` for any
other token) and act only in a worker project; `worktree.demote` is an ordinary method there, which any token may
call, as on any server.

`workflow.run` naming a worker's worktree is answered by home (`HOME_ANSWERED`). Home's own callers (workflow steps,
the MCP tools `create_worktree` and `request_decision`) route through the hub the same way (`routeInternal`).

Any other wire method naming a worker's worktree, session or pty (env, Docker, move, PR watch,
worktree history) answers `BAD_REQUEST` with `details.reason: 'worker'` ("not available on worker servers yet").
A call naming one of home's own worktree or session ids is home's, whatever a worker has. Only wire calls are
routed: home's MCP tools, workflows and automations naming a worker's worktree or session get `NOT_FOUND` in
phase 1 (the MCP stack tools and `promote_to_primary` on a worker's row, 2c-2b, and workflow steps are routed through the hub). `branch.*` stays on home. Sessions running on
a worker reach that worker's own `trek-dev` MCP, scoped to its hidden worker project.

**Terminals.** A pty on a worker is published with the id `w<n>:<ptyId>` (n is the worker's index in home's
runtime table), so it never collides with home's. When a client attaches to one, home attaches to it on the
worker once (shared by all of home's clients attached to it) and relays `pty.data` (including replay),
`pty.write` and `pty.resize`; it detaches from the worker when its last client detaches or disconnects.
Each client's attach is a `pty.attach` of home's on the worker, one at a time per pty, so the worker's replay
for it goes only to the client whose attach is in flight, which gets live output once its replay has begun (the
replay carries what came before); live output, `pty.exit` and `pty.resized` go to every client attached through
home. A client already attached sees no second replay; `seq` is the worker's, so its live `seq` keeps
increasing. A client that detaches or disconnects while its attach waits its turn is never attached. An attach
waiting behind the pty's exit answers `PTY_NOT_FOUND`, behind a lost worker connection `NOT_CONNECTED`; a client
with more than 4 MiB unsent is refused `CONGESTED`, as on home. `pty.write` and `pty.resize` need the client to be
attached through home, and home applies the reply-owner rule itself: query replies go to the worker only from the
earliest client still attached through home. A
`w<n>:` id whose worker index is unknown answers `NOT_FOUND`; a call for a pty of an offline worker answers
`NOT_CONNECTED`, except `pty.detach`, which always answers.

While a worker is not connected its sessions are published without `ptyId`, and home's relays for it are
cleared without any event. A client must detach when a session's `ptyId` disappears, even briefly, and attach
again when it returns (the desktop and the phone do): it then gets a fresh replay. Known limit (phase 1): home
relays live output to its clients always; the worker pauses the pty only for home's own connection's backlog,
so a slow client of home is not throttled for (home's socket buffers it), and a `CONGESTED` from the worker is
home's connection's.

**Failures.** A worker that is unreachable keeps its rows with `serverOffline: true` and its sessions greyed;
calls answer `NOT_CONNECTED` (a workflow step whose call reaches it fails so, while a session wait on it stays open); home reconnects with the SDK's backoff. A refused token is `needs-auth` (the client
offers to re-attach: it mints a new token and calls `project.reattachWorker`). A worker without `worker` or with a too-old protocol is
`incompatible`. When a worker restarts, home resubscribes and replaces that worker's overlay (the worker's revs
start again at 0; a pending rev wait fails with `NOT_CONNECTED`). If the worker's project ends (`topic.ended`),
home calls `worker.bind` again. A forwarded call whose answer is lost passes the SDK's `TIMEOUT` or
`NOT_CONNECTED` through. Older clients see the worker rows in the same tree and their calls are routed on the
server, but they show no server badge.

**Attention.** Home's `attention` topic lists its workers' flagged sessions under the home project. A worker
session's `since` is the time home first saw it flagged; it is dropped once the session is not flagged or its row
is gone. Known limit: after a home restart, worker sessions already flagged get a new `since` and are pushed again.

**Left on the worker.** Detaching a worker, or deleting the home project, leaves the worker's hidden project, its
worktrees and their sessions (still running) on the worker, and home's token there; attaching again binds to the
same hidden project. A home whose serverId changes binds as a new home, and its old hidden project stays behind.
A clone registered on the worker after a bind is taken into the hidden project on the next bind (each reconnect,
or a change to home's repositories or synced settings).

### Server labels

Capability `serverLabels`. Every server (home and workers) carries **labels**: what its machine has, found
by the server (`detected`), and tags the user sets (`custom`). A `worktree.create` can `requires` labels, and
home then places the worktree on a server that has them.

**Syntax.** A label is `name` or `name:version`: lowercase, at most 64 characters; `name` is
`[a-z0-9][a-z0-9._-]{0,47}`, `version` `[0-9a-z][0-9a-z._-]{0,31}`. A requirement is a label, or `name>=version`.
A label meets a requirement when the names are equal and: for `name`, always; for `name:ver`, the label's
version is `ver` or begins with `ver.` (whole parts: the label `macos:15.2` meets `macos:15`, not `macos:1`); for `name>=ver`, the label has a version and it is at least `ver`, compared part by part on `.`
(both parts numeric: as numbers; else as strings; a missing part is 0). A label without a version never meets
`name:ver` or `name>=ver`. `requires` is up to 16 strings (deduped); a bad one is `BAD_REQUEST`.

**Detected labels.** Found by a detection pass at server start (not blocking it) and on `server.detectLabels`.
Every probe runs at once with 10 s, a probe that fails or times out adds nothing and detection never fails. On
POSIX a probe's command runs in the user's login shell (`$SHELL -ilc`), so it sees the PATH agents get; on
Windows it runs directly. The result is deduped, in probe order.

| Probe | Labels |
|---|---|
| OS | macOS: `macos`, `macos:<productVersion>`; Windows: `windows`, `windows:10` or `windows:11` (build 22000 and up), `windows-build:<build>`; Linux: `linux`, the `/etc/os-release` `ID` (`ubuntu`) and `<ID>:<VERSION_ID>`; any other platform: its name |
| CPU | `process`'s arch (`arm64`, `x64`) |
| Xcode (macOS) | `xcode`, `xcode:<version>` from `xcodebuild -version` |
| Docker | `docker`, `docker:<version>` from `docker --version` |
| Node | `node:<version>` from `node --version` |
| Android SDK | `android-sdk` when `ANDROID_HOME`, `ANDROID_SDK_ROOT` or the platform's default SDK folder exists |

A plugin adds labels with its server `labels()` hook, run in the same pass (10 s, a throw adds nothing, each
label must be valid or is dropped with a warning). The sim plugin adds `ios-simulator` (macOS, `trek-sim` usable
and an available iOS simulator runtime); the GitHub plugin adds `gh` and `gh:<version>` (just `gh` when the
version cannot be read), so core detection stays neutral to PR providers. A plugin installed while the server runs
adds its labels at the next pass.

**Custom tags.** `config.tags`: at most 32, each a valid label, saved in the server's config file and trimmed,
lowercased and deduped by `server.setTags`; editing the file works too.

**The server's own calls.** `server.labels {}` answers `{detected, custom}` (`detected` is `[]` until the first
pass ends). `server.setTags {tags}` replaces the custom tags and answers the labels; a bad tag, a non-array or
more than 32 is `BAD_REQUEST` naming it, and nothing is saved. `server.detectLabels {}` runs a pass (one shared
while it is in flight) and answers the labels. `welcome.labels` carries them at connect. `server.labelsChanged
{labels}` goes to every authenticated connection when the custom tags change (a call or the file) or a pass finds
a different detected list. A pass that throws keeps the old detected labels and counts as ended.

**Through home.** `project.setWorkerTags {projectId, workerId, tags}` and `project.detectWorkerLabels {projectId,
workerId}` call the worker's `server.setTags` / `server.detectLabels` over home's link and answer its labels
(the change reaches clients by the worker's `server.labelsChanged`). `NOT_FOUND` for a worker not in the project,
`NOT_CONNECTED` when it is not connected (the worker's own errors, `BAD_REQUEST` for a bad tag, pass through). A
worker older than server labels (its welcome has no `labels`) has only its OS label, taken from its `platform`
(`macos`, `windows`, `linux`), and its tags cannot be edited here: `BAD_REQUEST` "Update <name> to edit its tags".

**What clients see.** `WorkerStatus.capabilities` (2c-2b: the worker's `workerStacks` / `workerPromote`, from its last welcome; kept while it is offline, absent before its first welcome) and `WorkerStatus.labels` (`{detected, custom}`; kept while the worker is offline, absent before
its first welcome) and `labelsReadOnly: true` for that older worker; `Project.homeLabels` is home's own. Both are
runtime: published only while the project has workers, never saved. A client of home sees every server's labels
in the project topic and by `server.labelsChanged` for home's own connection.

**Placing by labels.** `worktree.create` takes `requires?: string[]` next to `server` (see
[Worker servers](#worker-servers), "Placement"). A `requires` with no `server` is Auto, so a client that sends
`requires` needs no `server`. The candidates are home and the project's workers; a server that cannot take the
worktree whatever its labels is not eligible, with a reason: `still detecting labels` (home, until its first
detection pass has ended; a failed pass also counts as ended), the worker's state (`offline`, `connecting`,
`incompatible`), `needs re-attach` (`needs-auth`), `connecting` (not yet bound), `not accepting` (Auto only: with
a named worker `accepting` does not matter), `no clone of this repository`. Among the eligible servers that meet
every requirement the Auto rule picks (fewest `runningAgents`, then lowest `loadavg1 / cpus`; when none has a load
yet, the first, home). A named `server` is the only candidate, even with a `path`; Auto with a `path` keeps home
(the path is on home's machine). When none fits, the call is `NO_MATCHING_SERVER`, the message
`no server has <requires> (<name>: no <x>, no <y>; <name>: <reason>)`, and `details.missing` maps each candidate
server's id (`home` or a worker id) to the requirements it does not meet as written (`xcode>=27`), or to `[reason]`
when it could not be checked at all. A `requires` placed at home answers `server: 'home'`, as an explicit `server`
does. Once placed, the worker call is as without `requires` (it is not sent), so its errors (`NOT_CONNECTED`,
`TIMEOUT`, `CONFLICT`, ...) pass through. A server with no worker links (no `serverId`) takes `requires` too:
home is the only candidate, with the same errors and reasons.

## Promote to primary

With the capability `promote` (phase 5e) a client can check a worktree's branch out in its
repository's main checkout (**promote**), or move the main checkout's branch into a worktree of its
own (**demote**, "Promote branch to worktree" in the app). Each is one request on one server, which
does all of it or puts everything back; `dryRun: true` answers the plan the confirmation shows,
after the same checks, and changes nothing.

| Method | Params | Result |
|---|---|---|
| `worktree.promote` | `{projectId, worktreeId, dryRun?, requestId?, teardown?}` (`teardown`: see [Worktree teardown](#worktree-teardown); `BAD_REQUEST` with `dryRun`) | With `dryRun`, the plan: `{branch, mainPath, worktreePath, mainBranch, dirty, loaded, otherLoaded, sessions, reviewComments, reviewCarried, ignored, ignoredCount, hiddenChanges, hiddenChangesCount, mainIgnored, mainIgnoredCount, overwrittenIgnored, overwrittenIgnoredCount}` (`mainBranch`: what the main checkout is on now, `null` when detached; `sessions`: each `{title, provider, carried, reason?}`; `ignored` and `hiddenChanges` as `move.prepare`'s: they are deleted with the worktree; `mainIgnored`: the main checkout's ignored files and folders, which stay; `overwrittenIgnored`: those of its ignored files the branch tracks, which the switch overwrites, as git does without asking; each list at most 50, the counts complete; `outgoing?`: `{branch, worktreePath, sessions}` when the main checkout's branch moves out to a worktree first, see below). Else `{worktreeId, moved, notes, recoveryFile?, promotedOut?}`: the main checkout's worktree id, the ids of the sessions that moved, one line per thing that did not come along, the copy of the work kept when the worktree's folder could not be fully removed, and `{worktreeId, branch, path, moved}` of the outgoing branch's new worktree. `requestId`: the `promote.request` this promote answers (see below): it must be this project's and this worktree's (`NOT_FOUND`, `BAD_REQUEST`), not claimed by another connection (unless `claimToken` is the claim's: a new connection of the claimant takes it back) or already running (`CONFLICT`); the server settles it with this promote's result. `BAD_REQUEST` for a main checkout, a detached HEAD, an untracked nested git repository, or uncommitted work over 64 MiB or not UTF-8; `CONFLICT` when the main checkout has uncommitted changes, the outgoing branch's worktree path exists or the branch is checked out in another worktree too, the worktree is locked (`git worktree lock`), something changed while it ran (see below), while another promote or demote changes the repository, or while another operation (a remove, a move) has the worktree's or the main checkout's path blocked or is tearing the worktree down (a dry run too); `IN_USE` when another project has the worktree loaded | **Worker rows (2c-2b, `workerPromote`).** A worker's worktree is promoted into that worker's own main checkout. Home's hub forwards `worktree.promote` to the worker that holds the worktree, with a plain call: a client's `requestId` is not forwarded. A promote with a `requestId` (an agent's `promote_to_primary` request for a worker's row) is always answered by home: home binds the request to this worktree, forwards a plain `worktree.promote` (no `requestId`, no claim token: those are home's), and the worker's answer, success or failure, settles the request (`promoted` or `failed`). Two params, which only narrow what a client could already ask and so any caller may send them: `strict` (boolean) also refuses a main checkout off its default branch and hidden changes in the worktree, as a workflow's Promote does; `teardown` may be `'default'`, the items the plan ticks by default (BAD_REQUEST with `dryRun`, as for a list). The result gains `ignoredCount`: the ignored files and folders deleted with the worktree. A forwarded promote that is not a dry run waits up to 10 minutes (as a client's own teardown request); a worker without `workerPromote` answers `BAD_REQUEST` "`<name>` needs an update to promote".
| `worktree.demote` | `{projectId, repoId, dryRun?}` | The same plan (`worktreePath`: the new worktree, `<repo>-<branch>`; `mainBranch`: the default branch the main checkout goes back to; no `ignored` or `hiddenChanges`: the main checkout keeps them; `mainIgnored`: its ignored files, which stay there, so the new worktree does not have them; `overwrittenIgnored`: those the default branch tracks; a session that belongs to another branch, the default one, is listed with `kept: true` and stays), else `{worktreeId, moved, notes}` with the new worktree's id (the main checkout's, with `moved` empty and a note, when the worktrees could not be re-read after the commitment). `BAD_REQUEST` when the main checkout is on the default branch, on a detached HEAD, or the default branch can't be told (`origin/HEAD`, else `master`/`main`); `CONFLICT` when the default branch, or the branch itself, is checked out in another worktree, the path exists, something changed while it ran, another promote or demote runs, or another operation has the main checkout's or the new worktree's path blocked; `IN_USE` when another project has the main checkout loaded | **2c-2b (`workerPromote`).** Params `{projectId, repoId, dryRun?, server?, expectBranch?, carry?}`. `server` (absent or `home`: home's main checkout) names whose main checkout goes back: home's hub forwards a saved worker id to that worker, without `server`; an id that is not the project's worker answers `NOT_FOUND` "no worker `<id>` in this project". `expectBranch` refuses (`CONFLICT`, `details.reason: 'primaryMoved'`) a main checkout that is not on that branch. `carry` (session ids, at most 1000) only narrows: of the sessions that can follow and belong to the branch, only those it lists follow; it never adds one that would stay (a workflow's Return sends the run's own sessions). A demote that is not a dry run waits up to 10 minutes through the hub.
| `worktree.primaryFree` (`workerPromote`) | `{projectId, repoId, server?}` | `{free, blocked?}` (`blocked`, a `PrimaryBlock`, when not free: why; a worker without it is read as `busy`): whether the repository's main checkout is free for a workflow's Promote (present, on its default branch, clean, nothing changing or blocking it; the same check as the Promote step). On a worker: home's link token only (`UNAUTHORIZED` for any other caller), in a worker project (`NOT_FOUND` otherwise). INTERNAL_ONLY at home's hub: `server` names the worker, a client's call naming one answers `UNAUTHORIZED`. On home, `server` absent or `home` |
| `promote.listen` | `{projectId, listen?}` | `null`: this connection can confirm promote_to_primary's requests for the project (`listen: false`: no longer). Only listening connections that are subscribed to the project's topic count as windows and get `promote.request`; a closed connection stops listening |
| `promote.claim` | `{projectId, requestId, claimToken?}` | `{accepted, claimToken?}`: the user confirmed a `promote.request`. Sent before anything else (the teardown included); the first claim wins and gets a `claimToken`. Sent again by the claimant (or with the token, from a new connection of it, which takes the claim back) before its promote starts, it refreshes the claim (the same token). `false` when the request is unknown, ended, started, or claimed by another connection |
| `promote.answer` | `{projectId, requestId, outcome, error?, claimToken?}` | `{accepted}`: `outcome` `declined` (while nobody has claimed the request, or by its claimant before its promote starts), `failed` with an `error` of at most 2000 characters (only by its claimant, before its promote starts: a teardown that failed), or `unknown-worktree` (this window doesn't list the worktree; while nobody has claimed it: once every listening window has said so, the request fails with `no open window lists that worktree`). `claimToken` as `promote.claim`'s. `promoted` is refused (`BAD_REQUEST`): the claimant's `worktree.promote {requestId}` settles it. `false` when late, or not the claimant's |

While a promote or demote runs, `worktree.remove`, `worktree.pull` and the `move.*` methods that read
or change a checkout of that repository (`prepare`, `export`, `history`, `finish`, `receive`,
`unreceive`) answer `CONFLICT`.

`worktree.promote`, in order, with the worktree's and the main checkout's paths blocked for
`session.start` and `worktree.load` from before its checks are made again (the worktree's until its
row is gone, the main checkout's until the sessions resume): the worktree is unloaded (whatever the
check read) and the server waits for its agents' processes to exit (5 s, then SIGKILL, then 1 s
more; one still running is `CONFLICT`; each pty's process group gets SIGKILL too, so a background
child that ignores SIGHUP does not write on: node-pty makes the agent its session's and group's
leader on macOS and Linux); its uncommitted work is packed as `move.export`'s patch is
(the same config-proof plumbing, its linked symlinks left out) and saved to a recovery file,
`<data dir>/promote-recovery/<repo>-<branch>-<time>.patch` (0600; the server deletes those older
than 30 days when it starts); the main checkout is checked once more for uncommitted changes (its
own sessions keep running: `CONFLICT`), and switches to the branch (`git switch --ignore-other-worktrees`: the worktree still has it); the patch is applied
there (all unstaged); the main checkout's own patch, built the same way, must match it (by
`patchDigest`), else `GIT_ERROR`; and the worktree's must still match it, else `CONFLICT` (it
changed). That is the point of commitment. Then the worktree is removed (`git worktree remove
--force`): a removal that fails (a folder it may not delete) is a note (`could not be fully
removed …; its work is in the main checkout; remove it yourself`, naming the recovery file, which
is kept and returned as `recoveryFile`), and everything else goes on. A failure before the
commitment puts things back, but never discards what the promote did not write itself: the main
checkout is put back (the applied work taken off with `git apply -R`, then switched back with
`--discard-changes`, only when its HEAD moved) only while its uncommitted work is exactly the patch
(or nothing, before the apply), whether its switch went through or not; otherwise one of its own
running sessions changed it, and it is left as it is (on the branch with the work and those
changes, or, when git refused the switch because of such an edit, where it was with that edit):
the error is `CONFLICT` and says so. (A write that lands between that comparison and the forced
switch, a few milliseconds, can still be lost; the recovery file has the carried work, not that
write.) The worktree is
untouched either way and loaded again if it was loaded. Every failure names the recovery file;
it is deleted once all went well. After the commitment: the sessions whose agent can follow a
folder change (Claude and Local: their history moves, `rename`, from `~/.claude/projects/<the
worktree's path>` to the main checkout's, the conversation's `<id>.jsonl` and its `<id>/` folder of
subagent transcripts and tool results; a folder the destination already has is never overwritten:
the source's stays where it is, named in `notes`) move to the main checkout's row with their queues, types and
prompts; others are closed and named in `notes`. They resume there when either checkout was loaded
(the main checkout is loaded if it was not, which resumes its own saved sessions too); the main
checkout's own sessions keep running, now on the branch. The review draft moves when the main
checkout has none (else it is dropped, in `notes`); the branch data and the PR watch are the
branch's, so they stay; a PR notice moves to the main checkout.

The main checkout's sessions belong to a branch (`Session.branch`, set by the server): the one it
was on when the session started there, or the branch a promote brought it in with (a session
without it, from before, belongs to whatever branch the main checkout is on; a worktree's sessions
have none). **Promote out**: when the main checkout is on a branch other than the default one and
sessions that belong to it can follow (as above), a promote first moves that branch out to a
worktree of its own at `<repo>-<branch>` (the plan's `outgoing`, with the same path checks as
`worktree.demote`'s, that path blocked too): those sessions stop with the worktree's, the worktree
is added (`git worktree add --force`, before the switch; the main checkout is clean, so no work is
carried) with the `linkedDirs` linked, and a failure before the commitment removes it again and
resumes them. After the commitment they move to its row with their histories (from the main
checkout's folder to the new worktree's), the main checkout's review draft and PR notice go with
them, the branch gets the first workflow tag if it has none, and they resume there when the main
checkout was loaded; its sessions that can't follow stay in the main checkout, in `notes`. It is
recorded as `demoted` on that branch. Without such sessions (none, all on the default branch, or
none can follow) the main checkout's sessions stay, as before.

`worktree.demote`, in order, with both paths blocked: the main checkout's sessions that can follow
stop and the server waits for them to exit (the others keep running); a worktree is added for the
branch at `<repo>-<branch>` (`git worktree add --force`: the main checkout still has it) and the
repository's `linkedDirs` are linked into it; the main checkout's uncommitted work is packed
(leaving out what the new worktree links: that is shared, and stays), saved to a recovery file,
applied in the new worktree and checked by digest; the main checkout's must still match it
(`CONFLICT`: one of its sessions changed it); it is taken off the main checkout (`git apply -R`,
then its index reset with `git reset -- .`, a copy of it kept); and the main checkout switches to
the default branch, the point of commitment. A failure before that puts the main checkout back
(its branch, its index, its work), removes the new worktree (only once the main checkout holds
exactly its work again, by digest) and resumes the stopped sessions; but a main checkout that
holds anything but its branch's files when its switch failed (a write by a session that stayed,
or a switch that failed part way), or that does not have its work back, is left as it is and the
new worktree, which has its work, is kept: `CONFLICT`, saying so. After it: the sessions that can follow move to
the new worktree's row (those that belong to the branch only: a session started on the default
branch stays in the main checkout) (resumed if the main checkout was loaded), the review draft and a PR notice
move too, and the branch gets the first workflow tag if it has none, as `worktree.create` does.
If the worktrees can't be re-read after the commitment, the sessions stay in the main checkout
(resumed if they ran) and the answer is the main checkout's id with a note.

**promote_to_primary.** A window that can confirm a promote says so with `promote.listen
{projectId}` (the Trek app's windows and the web client, while they have the `promote` feature,
again after each reconnect: a closed connection stops listening).
The trek-dev tool asks those windows: the server sends `promote.request` `{projectId, requestId,
worktreeId, branch, from?}` (`from`: the title of the session that asked) to every listening
connection still subscribed to the project's topic. A window shows the same confirmation its
menu item does. When its user confirms, it sends `promote.claim` first, before any teardown: the
first claim wins (`accepted: false` for the others), and every subscriber hears `promote.settled`
`{projectId, requestId, claimed: true}`, on which the other windows close their dialog (their
answers do nothing now); the claimant carries on. The claimant tears the dev stack and VM down,
then sends `worktree.promote {projectId, worktreeId, requestId, claimToken}` (on a `worktreeTeardown` server it
sends the chosen `teardown` with it instead, and the request stops waiting on the claim from then on); the server settles
the request with that promote's own result (the main checkout's id, or its error; after the
commitment, records that can't be updated are a note, never a failure). If its teardown fails, it
answers `promote.answer {outcome: 'failed', error}`. A claim lasts 2 minutes, re-armed by each
repeat `promote.claim` from the claimant: the Trek app sends one every 60 s while its teardown runs
(a stack destroy can take 10 minutes) and on every reconnect, until it sends `worktree.promote`. A
claim not refreshed in time fails the request. When the claimant's connection closes before its
promote starts, the claim waits 60 s for a new connection with its `claimToken` (`promote.claim`
or `worktree.promote`), then fails the request; the app then says "The agent's request ended while
the dev stack/VM was being torn down; nothing was promoted. Use Promote to primary… to finish."
when its `worktree.promote {requestId}` answers `NOT_FOUND` after its teardown. A user who declines answers
`promote.answer {outcome: 'declined'}`. When the request ends, every subscriber hears
`promote.settled {projectId, requestId}`; the claimant ignores it (its `worktree.promote` answers
it). The claimant's own `claimed` event reaches it before the claim's answer. The Trek app makes
the dry run first in each window: one that doesn't list the worktree answers `unknown-worktree`
(no dialog; when every listening window has, the request fails at once), and the first to see the
dry run refused claims the request and answers `failed` with the server's error, without a
dialog. It reads the request again right before it shows the confirmation (the stack's status is
read first), and its dialogs remember a close that arrives before they open for 30 s (Electron's
`dialog:cancel`, the web client's `cancelDialogById`). It never sends `promoted`.

Who may claim: any connection that listens for the project (`promote.listen`, an authenticated
client subscribed to the project's topic); the first wins. The asking session (`terminalId`) is
only looked up in the project, for the dialog's "asked by" and the queue that hears the outcome;
nothing else is checked of it.

One request per worktree at a time: a second call for it while one waits joins it and gets the
same outcome. The tool fails when no window listens (at the call, or later before a claim: the
server checks every 5 s), when nobody claims or declines within 15 minutes, when the user
declines, or when the promote fails; it returns `{promoted: true, primary}`, `primary` a
`list_worktrees` entry (`{promoted: true, path}`, the main checkout's path, if it can't be
described). Its callers going away (their MCP calls dropped) cancels the request only
before a claim. Once one is claimed it settles as the promote does: an asking agent that ran in
the worktree is stopped by the promote, so its call drops; when the request settles, a prompt
saying how it went (`The promote you asked for (promote_to_primary) went through: …` or `… failed:
…`, a claimant's own error cut to 500 characters) is queued on the asking session
(`terminalId`), wherever it now is, and never sent by itself.

## MCP tools a session can call

With the capability `mcpTools`, the server lists the MCP tools its agent sessions can call, for the
quick button editor's reference list.

| Method | Params | Result |
|---|---|---|
| `mcpTools.list` | `{projectId, refresh?, servers?}` | `McpToolCatalog` (`src/shared/mcpTools.ts`): `trek`, Trek's own tools (trek-dev's core tools and the project's enabled plugins'), and `servers`, every other configured MCP server with its `tools` or the `error` that kept them from being listed, and `checkedAt` |

The other servers are the ones Claude Code would load for the project's repositories (each one's
main checkout) on the server's machine: the user's (`mcpServers` of `~/.claude.json`, or
`$CLAUDE_CONFIG_DIR/.claude.json`), each path's local ones (`projects[path].mcpServers`), and each
repository's `.mcp.json`; local over project over user by name, `trek-dev` left out. A `.mcp.json`
server is started only once the user approved it for Claude Code (`enabledMcpjsonServers` or
`enableAllProjectMcpServers` in `~/.claude.json`'s project entry, `~/.claude/settings.json` or the
repository's `.claude/settings.local.json`, and not in `disabledMcpjsonServers`); the committed
`.claude/settings.json` is not read, so a repository cannot approve its own servers. The others are
listed with an error and never run.

Each server is asked for its tools (`initialize`, `tools/list` page by page) over stdio (started in
its project path, as its own process group, and ended with it) or streamable HTTP (the config's
headers; a JSON or SSE reply). It has 20 s; at most 6 are asked at once. The legacy SSE transport
and OAuth sign-ins are not spoken: such a server comes back with an `error`. The answer is kept
per set of project paths until a call with `refresh: true`; concurrent calls share one ask.
`servers: false` returns Trek's tools alone at once (`servers` empty, `checkedAt` 0), for the
client to show while the other servers are asked. Plugin-provided MCP servers of Claude Code
and claude.ai connectors are not listed.

## What a client shows

With the capability `ui` a client tells the server which worktree and session it shows, and the
server can ask one client to show a session. The MCP tools `get_selected_worktree` and
`focus_session` (see [MCP](#mcp-trek-dev-on-the-server)) read and use it; a client that does not
report is invisible to them.

| Method | Params | Result |
|---|---|---|
| `ui.report` | `{projectId, worktreeId?, sessionId?, active?}` | `null`: what this connection's client shows in the project: the selected worktree (`null` or absent: none, or the Global panel) and the session tab shown (`null`: none; with no worktree, a Global session). Each id is at most 200 characters and is not checked against the project. `active` (a boolean, default `true`; anything else is `BAD_REQUEST`) says whether the user is using this client now: only an active report makes it the project's most recently used client, a passive one (`false`) only updates what it shows. Kept per connection in memory with the time it arrived and the client's kind (`phone` for a `trek-mobile` hello, `web` for a browser's cookie sign-in, else `desktop`); dropped when the connection closes; never sent to other clients. `NOT_FOUND` for an unknown project |

A client reports when its selection changes, after each welcome (a report is per connection), and
when its window (the Trek app, the web client) or its screen (the phone: the project, worktree and
session screens) gains focus. The Trek app and the web client send `active` as whether their window
has the focus, so a window in the background whose selection changes by itself (an agent closes its
tab, a worktree is removed), or that reconnects, reports passively; the phone reports only from its
focused screen and leaves `active` out. The project's most recently used client is the connection
whose active report came last, by the order the reports arrived and not by the clock, among the
connections still subscribed to the project's topic; when none of them has reported actively, the
one that reported last. The tools read that connection's newest report, active or passive.
The server sends that one connection `ui.focus` (see [Events](#events)) for `focus_session`. The
Trek app and the web client select the worktree and the session's tab, and nothing more: the window
is not raised, the terminal does not take the keyboard focus, and no `session.seen` is sent, so the
session's `attention`/`done` status stays until the user looks at it. The phone opens the session's
screen: in place of the session screen it shows, or else on top of the screen it shows.

## Worktree history

The server records what changes on each branch of a project's repositories, per `(repoId, branch)`
(like `branchData`, so it outlives a removed worktree), in `<dataDir>/history/<projectId>.jsonl`.
Each branch keeps its newest 500 entries. Recording never fails a command: a write that fails is a
`HISTORY_FAILED` health warning on the `server` topic until a later write works.

`HistoryEvent`: `{ id, at, repoId, branch, kind, actor, reason?, from?, to? }` (`src/shared/model/history.ts`).

| kind | recorded by | from / to |
|---|---|---|
| `created`, `removed` | `worktree.create`, `worktree.remove` | to / from: the path |
| `status` | `branch.setTag`; deleting a workflow tag in Settings (`project.updateSettings`, on each branch that had it; no `to`); the first workflow tag given on create or demote (actor `trek`) | the tag `{id, text: name, color}` as it was |
| `label.added`, `label.removed` | `branch.setCustomTags`, one per label; deleting a custom tag in Settings (`label.removed` on each branch that had it) | the label as it was |
| `note` | `branch.setNote` | to.text `added` / `edited` / `cleared` (not the note); an edit by the same actor within 5 minutes of the branch's newest note entry updates that entry (same id) |
| `ticket`, `pr` | `branch.setTicket`, `branch.setPr` | the old and new id / URL |
| `ticket.status` (`workflowWrites`) | a Set ticket status step that changed the status (actor `trek`, the run's reason) | from / to: the status names (no `from` when the ticket had none) |
| `ticket.assignee` (`workflowTicketAssignee`) | a Set ticket assignee step that changed the assignee (actor `trek`, the run's reason) | from / to: the assignees' names (no `from` when it had none, no `to` when unassigned) |
| `pr.comment` (`workflowWrites`) | a Comment on PR step (actor `trek`, the run's reason) | to: the comment on one line, its first 120 characters |
| `prWatch.on`, `prWatch.off` | `branch.setPrWatch`; `branch.setPr` ending a watch; the watch ending on a merge or close (actor `trek`, to.text `merged` / `closed`) | |
| `promoted`, `demoted` | `worktree.promote`, `worktree.demote` (not a `dryRun`) | |
| `moved.out`, `moved.in` | `move.finish`, `move.receive` | the other server's name, when the client passed it |

`actor`: `{kind: 'user'}` for a request from a Trek client; `{kind: 'mcp', terminalId?, sessionTitle?}`
for a trek-dev tool call (the session, when the call passed a `terminalId` of the project's);
`{kind: 'trek'}` for what the server did by itself. `reason`: the MCP call's, trimmed.
A promote that answers promote_to_primary is the asking MCP call's.

- `history.list {projectId, repoId, branch, before?, limit?}` → `{events, more}`: newest first,
  `limit` (1–100, default 100) entries older than the entry `before` names (an id no longer kept
  gives none). A server without history answers `{events: [], more: false}`.
- `history.added {projectId, event}` on the project topic: a new entry, or a newer version of one
  (same id: a folded note edit). Clients replace by id.
- A move carries the branch's history, and history never makes a move fail: `move.export` answers
  `history` (oldest first) and `serverName`; when the answer would be over the frame limit the
  oldest entries are dropped (half at a time) before the move is refused for its patch.
  `move.receive` takes them as `history` and `fromServer` (a non-list or a non-string name is
  `BAD_REQUEST`; a name is trimmed and cut to 200 characters). It rebuilds each entry from the
  fields it knows, re-keyed to the target's repository (an `mcp` actor loses its `terminalId`, which
  names a session on the other server), skips ids already there, drops entries that are not
  well-formed and all but the newest 500, and adds up to two lines to `dropped` (entries it could not read, and the oldest entries left out
  over the 500 kept). It answers `serverName` and records `moved.in`;
  `move.finish` takes `toServer` and records `moved.out` (not on `verifyOnly`); `move.unreceive`
  takes the entries the receive added back out. Entries carried in arrive without `history.added`
  (only `moved.in` is announced). A move ending the source's PR watch records no `prWatch.off`:
  `moved.out` covers it. `move.receive`'s merge of carried branch data into an existing branch is
  covered by `moved.in` only (no `status` or `label.*` entries).
- Not recorded: changes made outside Trek (git on the command line, or the poller noticing them),
  and the branch data of a project import.

### Project history

With the `projectHistory` capability the same store (and file) also keeps what happens to the
project's automations, workflows, tasks and sessions, and `history.list` serves the whole project as one feed.

A subject event carries `subject: {type, id, name}` (`type` `automation`, `workflow`, `task` or `session`;
`name` as it was then, at most 200 characters) and never top-level `repoId`/`branch`. Its optional
`context: {repoId, branch}` names the worktree it happened in (a session's worktree, the branch a
task was started on), apart from `repoId`/`branch` so a panel that filters by those never shows it.
Optional `detail`: a one-line extra (an automation run's trigger and error, a workflow run's error), at most 2000 characters.
Each subject keeps its newest 500 entries, like a branch, so a frequently run automation's oldest
runs and lifecycle entries (`automation.created`, `automation.edited`, ...) roll off.

| kind | recorded by | to / detail |
|---|---|---|
| `automation.created`, `automation.edited`, `automation.enabled`, `automation.disabled`, `automation.deleted` | `automation.save` (created; or edited when anything but `enabled` changed, plus enabled / disabled when `enabled` flipped; an unchanged save records nothing), `automation.delete` | |
| `automation.run` | the scheduler's runs: `schedule` and `missed` as `trek`, `automation.runNow` with the request's actor and reason (`run_automation`: the calling session); past runs in `Automation.history` are imported at server start (ids `run:<automationId>:<at>`) | to.text `ran` / `failed` / `skipped`; detail: the trigger and the error |
| `workflow.created`, `workflow.edited`, `workflow.enabled`, `workflow.disabled`, `workflow.deleted` | `workflow.save` (created; or edited when the graph, name, description, inputs or settings changed, node positions, notes and frames apart; plus enabled / disabled when the stored `enabled` flipped: a save the server stores disabled for its problems is only an edit, and an unchanged save records nothing), `workflow.delete` | |
| `workflow.held` | 2c-2a: a PR or ticket trigger's start held for a worker's offline worktree (see [Workflows](#workflows), "Worker worktrees"), as `trek`: held, started when the worker came back, or dropped | `context`: the worktree's repository and branch; to.text: the line ("PR event for feat/mac waiting for mac-mini", "PR event for feat/mac started", "Held PR event for feat/mac dropped: the workflow is off") |
| `workflow.run` | a run ending (`succeeded`, `failed`, `cancelled`), as the run's `trigger.by` (`user`, `mcp` or `trek`; a run an event or an automation started, `schedule`, `pr`, `task` or `automation`, and a run another run's Run workflow step started, `workflow`, as `trek`) | to.text the status; detail: the run's error |
| `task.created`, `task.edited`, `task.completed`, `task.reopened`, `task.archived`, `task.unarchived`, `task.deleted` | `task.save`, `task.setCompleted`, `task.setArchived`, `task.delete` (a call that changes nothing records nothing; not `task.reorder`) | |
| `task.started` | `task.start` (context: the new branch), even when its session fails to start | |
| `session.started`, `session.closed` | `session.start` and `task.start`'s session, `session.close` (context: the worktree; none for a Global session; an automation's run tab is not recorded) | |
| `session.decision` | a session asking the user to decide (`request_decision`), as that session (`mcp` actor) | |

`automation.edited`, `workflow.edited` and `task.edited` fold like note edits (the same actor within 5 minutes of the
subject's newest edit updates that entry).

- `history.list {projectId, level?, types?, repoId?, branch?, scope?, actor?, before?, limit?}` →
  `{events, more}`, newest first. With `repoId` and `branch` and no `scope` it is the branch's own
  history (above; the other parameters are ignored). Otherwise it is the project feed: `level` 1–3
  (default 3), `types` a non-empty list of `worktree`, `automation`, `workflow`, `task`, `session`, `repoId` the
  repository's events (a subject event by its `context`), `branch` that branch's, subject events
  with that context included (`branch` needs `repoId`; to filter the feed by branch, pass
  `scope: 'feed'`: without it, `repoId` + `branch` is the branch's own history), `actor` `user`,
  `mcp` or `trek`, and `before` / `limit` as above, both counted in the filtered list. `scope` other
  than `'feed'`, a `branch` without `repoId`, an empty `types` or a bad filter is `BAD_REQUEST`.
- Levels are the client's meaning, computed from each entry (`src/shared/historyLevel.ts`), never
  stored; a view at level N shows entries of level N or lower (default view 2):

  | level | kinds |
  |---|---|
  | 1 Milestones | `created`, `removed`, `promoted`, `demoted`, `moved.out`, `moved.in`; `pr` set; `prWatch.off` with an ending (merged / closed); `task.completed`, `task.started`; `automation.created`, `automation.deleted`; `automation.run` that failed; `workflow.created`, `workflow.deleted`; `workflow.run` that failed |
  | 2 Changes | `status`, `label.*`, `note`, `ticket`, `ticket.status`, `ticket.assignee`, `pr.comment`, `pr` unlinked; `task.created`, `task.edited`, `task.reopened`, `task.archived`, `task.unarchived`, `task.deleted`; `automation.edited`, `automation.enabled`, `automation.disabled`; `automation.run` that ran; `workflow.edited`, `workflow.enabled`, `workflow.disabled`, `workflow.held`; `workflow.run` that succeeded or was cancelled |
  | 3 Everything | `prWatch.on`, `prWatch.off` without an ending, `automation.run` skipped, `session.*`, and any kind a client does not know |

- `history.added` carries subject events too. An older client that filters it by `repoId` and
  `branch` ignores them.
- Moves carry worktree events only; removing a repository drops its worktree events, while subject
  events keep their `context`.
- Downgrade: an older server skips subject lines as unknown and drops them at its next compaction.

## Sessions

A session is one agent running in a pty on the server. The agents are the ones
the server's built-in agent plugins offer (`server.agents`; today Claude and Local
from the `claude` plugin, Codex, Gemini and Grok), not a fixed list. The server
builds every agent command line, through the agent's plugin; a client never sends one.

**Agent settings.** An agent's server-wide settings come from the `llm` section of
the server's config file (see `server/README.md`): `llmDefault`, and per agent id
in `providers.<id>` the settings its plugin reads (`command`, `approvalMode`; Local's
`backend` and `baseUrl`). The file reloads live. A project's settings override
them: `llmDefault`, `globalLlm`, `sessionTypes`, `sessionSystemPrompt` and
`globalSystemPrompt`, and the `claude` plugin's `claudePermissionMode`,
`claudeCommand` and `claudeArgs` (the same names as before plugins A1). No method
edits the `llm` section; edit the file. An unknown agent id (an old file's, or a
newer Trek's) runs Claude.

**Which agents.** `server.agents {projectId?}` returns `{llmDefault, agents:
[{provider, label, installed}]}`: the `llm` section's default (Claude when it
names none), and every agent the server's plugins offer, in its order. `llmDefault` is
always the server's, even with a `projectId`: a project's `settings.llmDefault`
overrides it, as it does for `session.start`, so a client labels its Default
choice with `settings.llmDefault ?? llmDefault` (`settings.globalLlm` for a
Global session). `installed`
says whether the program of the command the server would run for that agent
(the command the agent's plugin would run: for Claude the project's `claudeCommand`
when `projectId` names a project that has one, else the `llm` section's `command`,
else the agent's default; the
program is the first word after any `NAME=value` assignments, a best-effort
hint: `env FOO=1 claude` checks `env`) is found by
`command -v` in the server user's login shell. Each program's answer is reused
for a minute, so the first call can take a few seconds. At most 8 checks run at
once; a program asked for beyond that reads as not installed for that call and
is checked on a later one. The command lines
themselves are not sent: they may carry secrets. An unknown `projectId` is
`NOT_FOUND`. An agent that is installed can still fail to start (a local
model's backend may be down, say); `session.start` reports that as usual.

**Agent facts (`agentInfo`).** A server with the `agentInfo` capability adds to each
`server.agents` entry what a client builds its pickers from: `glyph` (two letters
for a tab), `plugin` (the built-in plugin that offers the agent: `claude` offers
Claude and Local), `capabilities` (`presetSessionId`, `resume`, `mcp`,
`appendSystemPrompt`, `effort`, `addDirs`, `sessionMigration`), `models`
(`{id, label, efforts?}`), `efforts`, `approvalModes` (`{value, label}`),
`defaultApprovalMode`, and `listsModels` (its models come from `agents.models`,
not `models`). With `workflowDecide`, `decide` is `true` for an agent whose plugin
answers workflows' Decide steps (a one-shot decide hook; Claude has one) and `false` for the others. With a `projectId`, `on` says whether the agent's plugin is on in
that project. An agent that is off is hidden for new sessions: `session.start`,
`start_session` and saving a session type or an automation that newly takes it
(a new one, or one whose agent changes to it) are `BAD_REQUEST` "<label> is turned
off for this project"; a session type or automation that already had that agent
stays editable. A run of an automation whose agent is off fails with that message.
A default that names it is passed over. Running and saved sessions keep their
agent: restart and resume are not refused. The `claude` plugin is always on
([required](#required-plugins) in the welcome's `plugins`): Claude is the agent an unknown id runs. A client without `agentInfo`
ignores the extra fields; the list's agents are the server's, not a fixed set.

`agents.models {provider, projectId?}` returns `{models}`: an agent's static list,
or, for one that lists its models from an endpoint (Local: Ollama's `/api/tags` or
LM Studio's `/v1/models`, at the `llm` section's `baseUrl`, asked by the server
with a 5 s limit), that endpoint's; callers at the same time share one ask, and its
answer is reused for 10 s (a failure is not). The client names no URL: only the server
config's is asked, and a redirect is refused. An agent the server lacks is
`BAD_REQUEST`, an unknown `projectId` `NOT_FOUND`; an endpoint that fails is
`TOOL_ERROR` with its reason (the URL without its user name, password, query or
fragment).

`agents.usage {projectId}` (capability `agentUsage`) returns `{agents}`: one entry per agent on in
the project, in `server.agents` order, `{provider, label, usage?, error?, checkedAt?}`. `checkedAt` (ISO) is when the server's hook run finished, set with `usage` or `error`; a kept answer keeps its original time. `usage` is what the
agent's plugin reads on the server's machine (every session's, Trek's or not):
`limits` (`{label, usedPercent, resetsAt?, windowMs?}`, the plan limits its provider reports:
Claude's from Claude Code's sign-in, Codex's from its session logs), `models` (`{model, fiveHour,
week}`, each `{input, output, cacheWrite, cacheRead}` tokens) and `series` (hourly
`{at, tokens}` over the last 7 days; `tokens` is input + output + cacheWrite, cache reads left out),
with an optional one-line `note` (at most 300 characters). An agent whose plugin
reads no usage has neither field; a plugin that fails or takes over 10 s gives `error`. Answers
are kept 2 minutes per agent (an error is not kept, except that while a timed-out read has not
settled, up to 4 minutes after it started, callers get its timeout error instead of a second read),
and callers at the same time share one read. Answers are kept per agent and its config.
An unknown `projectId` is `NOT_FOUND`.

**Starting.** `session.start {projectId, worktreeId, title?, llm?, sessionTypeId?,
initialMessage?, cols, rows}` returns `{sessionId, ptyId}`. `worktreeId: null`
starts a Global session. `cols` is an integer from 1 to 500 and `rows` from 1 to 200 (as for `session.restart`
and `pty.resize`), else `BAD_REQUEST`. The agent
is chosen from `llm`, else the session type's, else the project's default, else
the server's. An unknown `llm.provider` is `BAD_REQUEST`, as is an unknown
`sessionTypeId`, a `worktreeId` that is `missing` or a project with no
repositories (for Global). A worktree that is not loaded is loaded first; at
`maxSessions` (`CAPACITY`) the call is refused before that load. A title
(of `session.start`, of a session type's name, or of `session.rename`) is at most
200 characters with no control characters, else `BAD_REQUEST`. If the agent
cannot be spawned, no session is left behind. `Session.context` is set by the server only (an
automation's run tab, see [Automations](#automations), or a workflow's agent, see [Workflows](#workflows)): a `context` param is `BAD_REQUEST`
(`context is set by the server`).

**Running the agent.** The agent runs as the command of a login shell, so the pty
ends when the agent quits. On POSIX that is `$SHELL -ilc '<command>'` (`/bin/sh`
when `SHELL` is unset); there is no `exec`, so env-prefixed and compound commands
and shell aliases work as they do when typed into a terminal. On Windows it is
`%COMSPEC% /d /s /c <command>`. When the process ends, the session becomes
`exited` with `exitCode` set and loses its `ptyId`.

**Environment.** The pty gets the agent's env (from its plugin) plus `TREK_SESSION_ID` and
`TREK_TERMINAL_ID` (both the session id). A worktree session also gets
`TREK_WORKTREE_ID` and `TREK_WORKTREE_PATH`. Neither an agent's env nor a plugin's can override
these. A worktree session also gets the variables of the plugins on in its project (their
`sessionEnv`, read at each launch, a restart too). A plugin's names must start `TREK_<ID>_` (its id
upper-cased, anything not a letter or digit as `_`); any other name is left out with a warning, once
per plugin and name. A name the agent's env also sets keeps the agent's value, and the first plugin
wins over a later one. The iOS Simulator plugin's `TREK_SIM_UDID` is the worktree's simulator (its
own one, else its repository's project device), left out when it has none or the plugin can't run on
the machine.

**Global sessions** run in the first repository's main worktree, with the other
repositories as additional directories, and get the project's `globalSystemPrompt`.
They also get the built-in Global role prompt, which sends the agent to the
trek-dev MCP tools (see [MCP](#mcp-trek-dev-on-the-server)). They have no load state. The path checks of a worktree
session apply: the main worktree must not be `missing`, and its path and the
additional directories must be under the allowlist (`PATH_DENIED`). Removing any
repository from the project ends the running Global sessions (see `repo.remove`).
`repo.add` does not touch running Global sessions: they pick up the new additional
directories the next time they are restarted.

**Path checks.** A worktree session's worktree must be under the allowlist
(`PATH_DENIED`). A main worktree must be a registered repository and a linked
worktree must not be one (both `PATH_DENIED`).

**Ids.** `Session.id` is the server's handle. For agents that accept a preset id
(Claude, local, Gemini), `agentSessionId` equals `id`. Codex picks its own id, so
the server finds it in Codex's session files: it polls every 2 s for the first
minute, then every 15 s. There is one poll loop per folder; when several Codex
sessions start in one folder, the oldest claims first, and ids that another
session on the server already holds are skipped. A poll that fails is logged and
the loop carries on. Until the id is found,
`agentSessionId` is unset and a restart starts a fresh conversation. Each run gets
a new `ptyId`.

**Statuses.** A spawned session is `idle`. A session whose process ended is `exited`.
`session.markComplete {complete}` sets or clears `complete` (the user opted out of
tracking). `session.seen` turns `attention` or `done` into `idle`. The rest follow
these rules, applied to live output only; replay never changes a status.

- **Output.** While the session is not `complete`, each chunk of live output makes
  it `working`, unless it is `attention` or `exited`, and restarts a 2500 ms quiet
  timer. The output is scanned (case-insensitively) for the agent's status markers,
  for example Claude's `esc to interrupt`; the tail of the previous chunk is kept so
  a marker split across two chunks still matches.
- **Quiet.** When the timer fires while the session is `working`, it becomes `done`
  if a marker was seen since the last settle, otherwise `idle`. The marker flag is
  then cleared.
- **Bell.** A bell in the terminal makes the session `attention`, unless it is
  `complete` or `exited`. A BEL that only ends an OSC sequence is not a bell. (The
  `exited` guard is the server's own: the screen is parsed asynchronously, so a
  final BEL can be seen after the process ended.)
- **Input.** Input while `attention` or `complete` makes the session `working` and
  (re)starts the quiet timer, as output does, so a session the agent never prints
  to after the input still settles. A
  `pty.write` counts as input unless its data consists only of what xterm.js sends
  on its own: cursor position reports (`ESC [ n ; m R`, also `ESC [ ? n ; m R`),
  device attribute replies (`ESC [ ? ... c`, `ESC [ > ... c`), status reports
  (`ESC [ n n`), mode reports (`ESC [ ? m ; v $ y`), DECRQSS replies (`ESC P 0|1 $ r
  ... ST`), window reports (`ESC [ 4|6|8 ; n ; m t`), focus in and out (`ESC [ I`,
  `ESC [ O`), OSC color replies (`ESC ] n ; ... BEL|ST`), and mouse reports
  (`ESC [ < ... M|m`, `ESC [ M` and three bytes). Mouse reports are not keys:
  pointer motion must not clear `attention`.
  `session.sendPrompt` always counts as input.
- **`since`.** The server records when a session entered `attention` or `done`
  (epoch ms, kept in memory only). A session that leaves those states loses it.
- **Runtime only.** Status changes are not saved; a server restart resets every
  status to `idle` anyway. Only `complete` survives a restart, through
  `session.markComplete`.
- **The `attention` topic** is republished whenever any entry field can change: a
  status change, `session.rename`, `session.close`, `worktree.unload`, `session.seen`,
  `session.markComplete`, a decision asked, answered or dismissed, removal of a
  worktree, repository or project, `project.rename` and `project.updateSettings`.

**Decisions.** An agent that stops to ask the user something calls the MCP tool
`request_decision {terminalId, question}`. The session then carries
`decision: {question, at}` (`at` in epoch ms), a newer request replacing an open
one, and the `attention` topic lists it with its `decision`, whatever its status;
an entry listed only for its decision has `since` = `at`. The decision clears for
every client:

- on input to the session, exactly what turns `attention` into `working` (a
  `pty.write` that is not only terminal replies, `session.sendPrompt`, and the
  MCP `send_keys`), in the same patch as that status change. Input to a session
  in another status clears the decision and leaves the status alone;
- with `session.dismissDecision {projectId, sessionId}` (the user dismissed it
  without typing an answer; a session with no decision is fine);
- when `worktree.unload` (or a repository removal, for Global sessions) ends the
  agent that asked, and with the session on `session.close`.

`session.requestDecision {projectId, sessionId, question}` → `null` sets the decision as the MCP tool does,
with the tool's `question` limits above. It is what home sends to a worker for a worker session's
`request_decision` (forwarded, `FORWARDED`); a worker without the capability `sessionRequestDecision` answers
`BAD_REQUEST` "`<name>` needs an update to ask for decisions".

`session.seen` does not clear it, an agent that exits keeps it until one of
the above, and `session.restart` keeps an open decision too (the restarted
agent's first input clears it as usual). Decisions are runtime only, like
statuses: never saved on their own, and dropped when a project loads or is
imported. `question` is shown on one line: each run of whitespace (line breaks
and tabs included) becomes one space and the result is trimmed. It must then be
1 to 1000 characters with no other control character, else `BAD_REQUEST`, so a
client can display it as-is.

Known gaps:

- Any repaint clears `done`. A repaint counts as output, so `done` becomes `working`
  and then `idle`. A resize from any client makes the agent repaint, so it does this
  too.
- Shift, Ctrl or Alt+F3 sends `ESC [ 1 ; <mod> R`, which is byte for byte a cursor
  report, so that key does not count as input. (The server sees only the bytes, so
  it cannot tell the key from the report.)
- A slow client that keeps a pty paused for more than 2.5 s (see Terminal stream)
  can make `done` flicker: the agent's output stops while the pty is paused, the
  quiet timer fires, and the output that resumes turns the session `working` again.
- Memory per pty is bounded but not small: the headless screen holds about
  2000 + rows lines of cols cells, and the ring buffer up to 2 Mi UTF-16 code units.
  `maxSessions` bounds the total, and the size cap (500 columns, 200 rows) bounds one
  screen at about 18 MB.

**Restart.** `session.restart {projectId, sessionId, cols, rows}` returns a new
`{ptyId}` for a session that has no running pty: `exited`, or `idle` after a
server restart. It resumes the agent where the agent supports it. A running
session, and a worktree session in a worktree that is not loaded ("load the
worktree first"), answer `BAD_REQUEST`. A Global session is resumed with
`session.restart`; clients do that when they open the Global tabs.

**Load and unload.** `worktree.load` marks the worktree loaded and resumes each of
its sessions that is not running, at 120x32 until a client resizes. A session
that cannot be spawned does not stop the others: it becomes `exited` with
`exitCode` -1 and can be restarted, and the worktree stays loaded. `worktree.unload`
kills the worktree's ptys and marks it unloaded. Its sessions stay and become
`idle` (a `complete` session stays `complete`). `worktree.remove` on a loaded
worktree is `IN_USE`. While `worktree.remove` runs git on a path and then re-reads
the repository, `session.start`, `session.restart` and `worktree.load` on that path
are `IN_USE`. The path is
released when the call ends, also when git refuses the removal.

**Closing.** `session.close` kills the session's pty, stops its id discovery and
removes the record.

**Prompts.** `session.sendPrompt {text}` types the text into the running session as
the desktop pastes it: control characters but tabs and line breaks (an escape, C0,
DEL, C1) are dropped, so nothing in the text can end the paste early or reach the
terminal as a control sequence; newlines become `\r`, the text is wrapped in bracketed
paste when the agent has turned that mode on, and `\r` follows 150 ms later. It
answers `BAD_REQUEST` when the session has no running pty, or when `text` is longer
than 1 MiB (1,048,576 UTF-16 code units), the limit of `pty.write`. `session.enqueue
{text}` appends to the session's `queue` and `session.setQueue {queue}` replaces
it; text and queue entries must be non-empty strings. `session.dequeue {index,
expected?}` removes the prompt at `index` (0-based) without touching the rest, so
another client's enqueue or removal meanwhile is not lost, as it can be with a
`setQueue` of the whole list. With `expected`, the prompt the client saw at
`index`, it is compare-and-set: `CONFLICT` if that prompt changed or the queue no
longer reaches `index`. Without it, an `index` past the end is `BAD_REQUEST`, as
is an `index` that is not a non-negative integer. A queue entry is at most
100,000 characters and a queue holds at most 100 entries; beyond that is
`BAD_REQUEST`. The server only stores the queue and never sends it: a client sends
a queued prompt itself, with `session.sendPrompt`, when the user chooses.

**Session limit.** The config field `maxSessions` (default 64) caps the running
session ptys. `session.start` and `session.restart` beyond it answer `CAPACITY`
("the server is running its maximum of N sessions"). A pty that was killed (by
`session.close`, `worktree.unload` and the like) holds its slot until its process
exits, up to the 3 s SIGKILL timeout, so closing a session and at once starting
another can be refused at the cap. `worktree.load` marks each
session it cannot start `exited` with `exitCode` -1, as for any other spawn failure.

A project also holds at most 500 session records, running or not, Global ones
included. `session.start` beyond that answers `CAPACITY` ("close some first"); closing
a session removes its record. Every pty the server runs is a session's, so all of them
count, and a shutdown SIGKILLs any straggler.

**Shutdown.** When the server stops it kills every session pty, and after the
200 ms it allows for `daemon.shutdown` frames to flush it sends SIGKILL to any pty
still alive, just before the process exits. On the next
start, sessions load as `idle` and their worktrees as unloaded. Commands that
would start a pty (`session.start`, `session.restart`, `worktree.load`) fail with
`INTERNAL` while the server is shutting down.

**Errors.** `NOT_FOUND` for an unknown project, worktree or session id.
`PTY_NOT_FOUND` for an unknown pty, or one that is being killed. `BAD_REQUEST` for
bad sizes (columns 1 to 500, rows 1 to 200), titles or types, restarting a running session, `sendPrompt` to a
stopped one or with text over 1 MiB, an over-long queue entry or queue,
a `pty.write` whose `data`
is longer than 1 MiB (1,048,576 UTF-16 code units), a `pty.write` or `pty.resize`
from a connection that has not attached to the pty ("attach to the pty first").
`CONGESTED` for a `pty.attach` refused because the connection is congested
(below). `CAPACITY` for `session.start` or
`session.restart` over `maxSessions`, and for `session.start` over the 500 records of
a project. `IN_USE` as above.

**Windows ptys.** On a Windows server a pty is a ConPTY, and `pty.attach`'s
`PtyInfo` carries `windowsPty: {backend: "conpty", buildNumber}`. A client renders
it with xterm.js's `windowsPty` option set to that value (ConPTY reflows and wraps
lines itself, and xterm must not do it again); the server's own headless screen
does the same. Absent on macOS and Linux.

**Terminal stream.** `pty.attach {ptyId}` replays the pty's recent output (a ring
buffer of up to 2 Mi UTF-16 code units) as `pty.data` events with `replay: true`, then streams live
data. The server also keeps a headless copy of the screen (2000 lines of
scrollback) so it can tell whether the agent turned on bracketed paste, and when it
rang its bell. Any number of connections can attach to one pty, and any of them may
`pty.write`; `pty.write` and `pty.resize` need the connection to be attached to that pty
first, and `pty.attach` is the only way in. `pty.resize`
from any attached connection sets the size; the most recent call wins. The pty
pauses while any attached connection has more than 4 MiB unsent, or the server's
screen parser falls far behind, and resumes once every connection is under 2 MiB.
A connection that already has more than 4 MiB unsent when it calls `pty.attach`
gets no replay and is not attached: the call answers `CONGESTED` ("the
connection is congested; try again"). Nothing about the pty changed, so this is
not a failure of the terminal: a reconnecting client should attach one pty at a
time, and retry a refused attach after a delay, once its own backlog has
drained. `session.sendPrompt` needs no attach.
**Query replies and the reply owner.** The server's headless screen never answers the
program's terminal queries, so an attached client's terminal must; but every attached terminal
answers, and the program should get one answer. A `pty.write` whose data is only query replies
(cursor position reports `ESC [ n ; m R` and `ESC [ ? n ; m R`, device attributes `ESC [ ? ... c`
and `ESC [ > ... c`, status reports `ESC [ n n`, mode reports `ESC [ ? m ; v $ y`, DECRQSS
replies, window reports `ESC [ 4|6|8 ; n ; m t`, OSC colour answers `ESC ] n ; ... BEL|ST`) or
focus in/out (`ESC [ I`, `ESC [ O`) is written to the pty only from its **reply owner**: the
earliest attached connection that is still attached (a re-attach keeps its place), and the next
one once it detaches or is dropped. From any other connection it is accepted and dropped. Any other
data, mixed with replies or not, goes through from every connection (typing, pastes, keys, mouse
reports). So a phone attached alone answers its program's queries; with the desktop attached
first, the desktop's answers are the ones the program sees. One key is caught by this:
Shift/Ctrl/Alt+F3 sends `ESC [ 1 ; <mod> R`, byte-for-byte a cursor report, so it reaches the
program only from the reply owner.
`pty.resized {ptyId, cols, rows}` goes to every attached connection (the one that resized
included) whenever a `pty.resize` changes the size; one that leaves it as it was sends nothing. A
client that never resizes (the phone) follows it.
`pty.exit` goes to every attached connection, also when the server killed the pty.
A kill sends SIGHUP, and SIGKILL 3 s later if the process is still running;
meanwhile the pty counts as gone. Every pty is a session's: there is no bare
`pty.spawn`.

## MCP (trek-dev) on the server

Every agent session the server runs gets the `trek-dev` MCP tools, served by the
server itself, on a port separate from the WebSocket port.

**Scope.** A session's tools see only its own project. A token belongs to one
project, and every tool resolves worktrees and sessions inside that project;
an id from another project is `NOT_FOUND`. This is not a security boundary against
a hostile agent: every agent runs as the server's user, so it can read every
project's `<dataDir>/mcp/*.json` and use other projects' tools. The per-project
scope keeps agents from acting on other projects by mistake. Other local users are
kept out by the 0700 directory, the 0600 files and the bearer token.

**Capabilities.** The v2 `welcome` frame's `capabilities` contains `"mcp"` when the
server has MCP for its sessions (the listener is up), and lacks it otherwise.

**Endpoint.** A second HTTP server inside `trek-server`, bound to `127.0.0.1` on
an OS-chosen port, so it is never exposed (agents run on the server's machine). It
starts with the server and is closed at shutdown.

- `POST /mcp` only. Any other path is 404, any other method on `/mcp` is 405 with
  `Allow: POST`, and a missing or wrong `Authorization: Bearer <token>` header is 401.
  Auth is checked before the body is read.
- A `Host` header other than `127.0.0.1:<port>` or `localhost:<port>` is 403 (a guard
  against DNS rebinding from a browser on the same machine). It is checked first.
- A body over 1 MiB is 413, sent before the body is read when `Content-Length` says
  so. A request has 30 s to arrive in full (`requestTimeout` and `headersTimeout`).
- When the client disconnects before it has its answer, the call is aborted: a
  waiting tool stops waiting.
- JSON-RPC 2.0 with the methods `initialize`, `ping`, `tools/list` and `tools/call`;
  anything else is `-32601`. Protocol versions `2025-06-18` (the default, used when
  the client asks for a version the server does not know), `2025-03-26` and
  `2024-11-05` are accepted. Responses are plain JSON: no SSE, no `Mcp-Session-Id`.
- An `id` must be a string, a number or `null`; any other type is `-32600`. A message
  without an `id`, or with a `null` one, is a notification and gets no answer; a body
  that has no answers (notifications only) gets 202 with no body. A body that is not
  JSON is 400 with `-32700`.
- Batches are supported. A batch holds at most 50 messages and an empty batch is
  an error (`-32600`, in a 200 reply).
- A tool call's result is `{content: [{type: "text", text: <JSON of the result,
  indented by 2>}], isError: false}`. A plugin tool may instead return content
  items (`mcpContent(...)`): 1 to 8 of them, each `{type: "text", text}` or a
  base64 image `{type: "image", data, mimeType: "image/png" | "image/jpeg"}` of at
  most 8,000,000 characters, 16,000,000 characters in all, sent as the result's
  `content` with only those keys; items that are not that are the error result
  "bad tool content" (the server logs why). A tool that fails answers `isError: true`
  with the error message as the text (the wire code is not carried). An unlisted
  tool is the JSON-RPC error `-32602` "Unknown tool: <name>".

**Tokens and files.** A project gets a token (32 random bytes, hex) the first time
one of its sessions launches. Tokens live in memory only: every server start
makes new ones and a new port. The files go in `<dataDir>/mcp`, a directory with
mode 0700:

- one file per agent that reads the server from a file of its own, named by its
  plugin: `<projectId>.json` (Claude's `--mcp-config`, which Local reads too),
  `<projectId>.gemini.json` (Gemini's settings), `<projectId>.codex.json` (the
  headers Codex's helper command prints).

They are written atomically with mode 0600, and again whenever the token or the
port changes, and again when a session launches and finds them deleted (an accidental
second `trek-server start` on the same data dir sweeps them). The token is in no
agent's argv or environment: Codex gets the URL on its command line and runs a
helper (`/bin/cat`, or `type` on Windows) that prints its headers file. When the store starts, it deletes
every `.json` and `.tmp` file in the directory (the tokens of an earlier start are
dead anyway), and it refuses a directory that is a symlink, is not a directory, or
is owned by another user. A project id must match `^[A-Za-z0-9][A-Za-z0-9-]*$`
to get a token. `project.delete` revokes the project's token and deletes its
files.

If the directory is refused, or the listener does not start, the server logs a
warning, runs without MCP and carries on. A session whose access cannot be made
launches without MCP (the error is logged). The same holds for a session started
before the listener is up: it launches without MCP.

**Which sessions.** Every session, worktree and Global, launches with the
project's MCP access (for agents that support MCP; Grok does not). A Global
session also gets the built-in Global role prompt (the agent plugin's own wording,
Claude's; a generic one for an agent whose plugin has none), ahead of the project's `globalSystemPrompt`.

**Ids.** The parameter keeps the desktop's name `terminalId`; its value is the
session id, which is `TREK_TERMINAL_ID` / `TREK_SESSION_ID` in the agent's env. A
`worktree` parameter accepts a worktree id, path, branch or name, matched in that
order; a branch or name that matches in several repositories is `BAD_REQUEST` and
lists the paths. Arguments are validated: a field of the wrong type is
`BAD_REQUEST`, not read as empty.

**Global sessions.** A Global session can only be read, through
`get_current_session`, which answers with `worktree: null`, and can ask for a
decision with `request_decision`; a workflow's session there may also `report_finding` (`workflowFindings`). Every other tool that takes a `terminalId`
refuses it with `BAD_REQUEST` ("the Global session can't be targeted by tools").
One exception: `read_terminal` and `wait_for_sessions` take an automation's run tab and a
workflow's agent session (Global sessions whose `context.kind` is `automation` or `workflow`), so a run can be followed.
An unknown session is `NOT_FOUND`.

A *worktree entry* below is what `list_worktrees` returns for one worktree:
`{worktree, repo, repoId, path, branch, primary, missing, tag, customTags, ticket,
pullRequest, watchingPullRequest, note, dirty, ahead, behind, loaded, sessions: [{terminalId, title,
status, llm, queue, decision}]}`, where `decision` is the open decision's question
or `null`, and `watchingPullRequest` says the server watches the branch's pull request.

| Tool | Parameters | Result |
|---|---|---|
| `list_worktrees` | none | an array of worktree entries |
| `create_worktree` | `branch`; `existingBranch?` (check out an existing branch; default false); `repo?` (name or id; required with several repositories); `server?` (`home`, `auto`, or a server's id or name from `list_servers`; unknown is `NOT_FOUND`); `requires?` (labels; see [Server labels](#server-labels)) | the new worktree entry |
| `load_worktree` | `worktree` | `{loaded: true, sessions}` |
| `unload_worktree` | `worktree` | `{unloaded: true}` |
| `remove_worktree` | `worktree`; `force?` (true discards uncommitted and untracked changes; default false); `teardown?` (default true) | `{removed: true, path, branch, tornDown?}`, through `worktree.remove`: deletes the directory and git's record of it, keeps the branch. `BAD_REQUEST` for the primary checkout, `IN_USE` while it is loaded (unload it first), `GIT_ERROR` with `details.reason: 'dirty'` when it has changes and `force` is not true. First it tears down the items `worktree.teardownPlan` checks by default (see [Worktree teardown](#worktree-teardown)), listed in `tornDown` (the labels `worktree.remove` says it ran) when there were any; `teardown: false` tears nothing down (a failed teardown's message says so: "…; pass teardown: false to remove it without tearing down"). A participant the plan lists in `unplanned` (plugins E3) refuses it first with `TOOL_ERROR` ("couldn't check <ids> before removing; retry, or pass teardown: false …"), and nothing is removed |
| `get_current_session` | `terminalId` | `{terminalId, title, status, llm, queue, decision, worktree}`, `worktree` being an entry (`null` for a Global session) |
| `get_selected_worktree` | none | `{worktree, terminalId, client, at}`: what the project's most recently used client shows (its newest `ui.report`, see [What a client shows](#what-a-client-shows)). `worktree` is an entry, or `null` (none selected, the Global panel, or one that no longer exists): the worktree the shown session is in now while that session exists in one (a promote can move it before the client reports again), else the reported worktree; `terminalId` is the session shown, or `null` (none, or one that no longer exists); `client` is `desktop`, `web` or `phone`; `at` is the report's ISO time. `BAD_REQUEST` when no reporting client has the project open |
| `focus_session` | `terminalId` (a worktree session's) | `{focused: true, client}`: the project's most recently used client was sent `ui.focus` for the session and its worktree. It was asked; nothing says the user saw it. The client selects the worktree and the tab only: it does not raise its window, give the terminal the keyboard focus or mark the session seen. `BAD_REQUEST` when no reporting client has the project open, and, with its own message naming the client's kind, when that client could not be sent the event (its connection is busy or closing) |
| `request_decision` | `terminalId`, `question` (1 to 1000 characters once whitespace runs become one space and it is trimmed; no other control characters) | `{notified: true}`; sets the session's `decision` (see [Decisions](#sessions)); works from a worker's session too |
| `report_finding` | `terminalId`, `severity` (`critical`, `important` or `minor`), `title` (1 to 200 characters once whitespace runs become one space and it is trimmed), `detail?` (at most 4000), `file?` (at most 500), `line?` (1 or more) | `{recorded: true, id}`; records the finding on the run that started the session (`workflowFindings`; see [Workflows](#workflows), "Findings", for its refusals); never the bot's (its policy denies it, even with an approval or a POLICY.json override) |
| `start_session` | `worktree`; `sessionType?` (id or name, case-insensitive); `prompt?`; `provider?`, `model?`, `effort?` | `{terminalId, status}`; with a `prompt`, also `promptSent` (and `reason` when it is `false`) |
| `close_session` | `terminalId` | `{closed: true}` |
| `rename_session` | `terminalId`, `title` | `{terminalId, title}`; through `session.rename` with the trimmed title and no `expected` (the last rename wins) |
| `mark_session_complete` | `terminalId`; `complete?` (default true) | `{terminalId, status}`; through `session.markComplete`: `false` puts a complete session back to `idle` and leaves any other status alone |
| `restart_session` | `terminalId` | `{terminalId, status}`, at once (no readiness wait); through `session.restart` with 120 columns and 32 rows; `BAD_REQUEST` while the session is running or its worktree is unloaded |
| `send_prompt` | `terminalId`, `text` | `{sent: true}` |
| `enqueue_prompt` | `terminalId`, `text` | `{queue}` |
| `remove_queued_prompt` | `terminalId`, `index` (0-based) | `{removed, queue}` |
| `send_keys` | `terminalId`, `keys` (named keys `enter`, `escape`, `tab`, `shift-tab`, `up`, `down`, `left`, `right`, `backspace`, `space`, `ctrl-c`, `ctrl-d`; anything else is typed literally) | `{sent: <count>}` |
| `read_terminal` | `terminalId`; `lines?` (default 80, 1 to 2000) | `{status, output}`, from the headless screen and its scrollback |
| `wait_for_sessions` | `terminalIds`; `until?` (`all`, the default, or `any`); `timeoutSeconds?` (default 300, at most 600) | `{timedOut, sessions: [{terminalId, status}]}` |
| `set_worktree_tag` | `worktree`; `tag?` (name or id; omit to clear) | `{branch, tag}` |
| `set_worktree_custom_tag` | `worktree`, `tag`; `enabled?` (default true) | `{branch, customTags}` |
| `set_worktree_note` | `worktree`, `note` (empty clears) | `{branch}` |
| `set_worktree_ticket` | `worktree`; `ticket?` (an id or URL of a tracker on in the project: a Linear id or URL, an Azure DevOps id or URL; omit to unlink) | `{branch, ticket, url}` |
| `set_worktree_pull_request` | `worktree`; `pullRequest?` (a GitHub PR URL, or a number or `#number` when another PR in the repository gives the owner and repo; omit to unlink) | `{branch, pullRequest}` |
| `watch_pull_request` | `worktree`; `watch?` (default true; false stops) | `{branch, pullRequest, watching}`, through `branch.setPrWatch` (see [Pull request watch](#pull-request-watch)): `TOOL_ERROR` when gh is not signed in on the server, `BAD_REQUEST` with no linked github.com PR |
| `get_pull_request` | `worktree` | `{branch, pullRequest, number, state, mergeable, checks, failedChecks, headSha, comments, lastCommentAt?, watching, lastNotice?: {text, at}}`: the linked PR read now with one `gh api graphql` call (the watch's query), shared by callers while it runs. `state`: `open`, `merged`, `closed`; `mergeable`: `mergeable`, `conflicting`, `unknown`; `checks`: `none`, `pending`, `passing`, `failing`; `comments` counts reviews and comments by others. It changes nothing a watch remembers and works unwatched. `BAD_REQUEST` with no linked PR or a link that is not a github.com pull URL; `TOOL_ERROR` when gh is missing, signed out, or fails |
| `get_review_comments` | `worktree` | `{worktree, revision, comments: [{id, file, side, line, lineText, comment, by, agent, source, sourceLabel, outdated}]}`: the worktree's draft review (see [Changes tab review](#changes-tab-review)); `revision: null` and no comments without one. Read-only. `by` is `the user`, the writing session's title, or `an agent`; `agent` is true for a comment an agent wrote (a session can be titled anything). `outdated` is worked out now against each comment's own source (one `worktree.diff` per source, of only the files commented on in it, with its path checks and limits, at most 5 sources): `true` when its file has no patch there or its line no longer reads the same, `null` when that diff could not be read (a commit gone, a missing worktree) or past the fifth source. Because it reads only the commented files, `outdated` does not depend on the full diff's 8 MiB size cap or git's rename limit, so it can differ from what the Changes tab shows when the whole diff hits either |
| `add_review_comment` | `worktree`, `file`, `line`, `comment`; `side?` (`new`, the default, or `old` for a removed line); `source?` (default the branch against its base); `terminalId?` (names the session on the comment) | `{worktree, revision, comment}`, the comment as `get_review_comments` gives it. The line's text is read from the file's patch in that source (`worktree.diff`), then `review.add` with its limits; `BAD_REQUEST` when the file has no patch there or the patch shows no such line on that side |
| `remove_review_comment` | `worktree`, `id` | `{worktree, removed}`; through `review.remove`; `BAD_REQUEST` for a comment the user wrote (one without `by`), `NOT_FOUND` for an unknown id |
| `get_worktree_history` | `worktree`; `limit?` (default 20, at most 100); `before?` (an entry's `id`: only older entries) | `{branch, more, entries: [{id, at, change, by, reason?}]}`, newest first; `by` is `the user`, an MCP session or `Trek` |
| `get_project_history` | `level?` (1 milestones, 2 changes, the default, or 3 everything); `types?` (any of `worktree`, `automation`, `workflow`, `task`, `session`); `worktree?` (only that branch's entries, sessions and started tasks there included); `limit?` (default 20, at most 100); `before?` (an entry's `id`: only older entries) | `{more, entries: [{id, at, type, subject, change, by, reason?, detail?, worktree?}]}`, newest first, through `history.list`'s project feed (see [Project history](#project-history)); `subject` is the branch, automation, task or session name as it was; `worktree` the entry's branch; `level` may be a numeric string (`"2"`); a bad `level`, `types` or `before` is `BAD_REQUEST` |
| `list_session_types` | none | an array of `{id, name, systemPrompt, initialMessage?, llm?}` (no icon) |
| `save_session_type` | `id?`, `name?`, `systemPrompt?`, `initialMessage?`, `llm?` (`{provider, model?, effort?}` or `null`) | the saved type |
| `delete_session_type` | `sessionType` (id or name) | `{deleted: <name>}` |
| `speak_summary` | The voice plugin's, listed only in projects where it is on: see [the voice plugin](plugins/voice/README.md) | |
| `sim_device`, `sim_boot`, `sim_shutdown`, `sim_use_own_device`, `sim_screenshot`, `sim_describe_ui`, `sim_tap`, `sim_swipe`, `sim_type`, `sim_press`, `sim_open_url`, `sim_install_app`, `sim_launch_app`, `sim_logs` | The iOS Simulator plugin's, listed only in projects where it is on (a macOS server): each takes `terminalId` and acts on that session's worktree's simulator (a Global session is refused), in device points; see [the iOS Simulator plugin](plugins/sim/README.md#agent-tools) | `sim_screenshot` answers an image and a text item, `sim_describe_ui` compact JSON text, `sim_logs` a JSON text item and the log as plain text |
| `get_stack` | `worktree` | `{available: false}`, or `{available: true, name, state, containers, ports, urls, logins}`; `state` is `starting`, `running`, `stopping` or `stopped` |
| `start_stack` | `worktree`; `starter?` (boolean) | the stack as `get_stack` describes it, once `stack.sh up` is started; `BAD_REQUEST` when it is not stopped |
| `stop_stack` | `worktree` | the stack once `stack.sh down` exited 0; else `BAD_REQUEST` naming the code |
| `read_stack_log` | `worktree`; `lines?` (default 100, 1 to 2000) | `{output}`: the last lines of the stack's log's last 64 KiB (a line cut at its start left out), colour codes removed |
| `promote_to_primary` | `worktree`; `terminalId?` (named in the dialog; the session that hears the outcome in its queue if its call drops) | `{promoted: true, primary}` once a window confirmed and promoted (`{promoted: true, path}` if the main checkout can't be described; see [Promote to primary](#promote-to-primary)); a second call for the same worktree joins the first; `BAD_REQUEST` when the user declines, nobody answers in 15 minutes, or no window listens; `GIT_ERROR` when the promote failed (or no open window lists the worktree) |
| `list_servers` | none | the servers the project's worktrees can run on: `[{id, name, state, accepting?, labels: {detected, custom}, load?}]`, home first (`id: 'home'`, `state: 'connected'`, no `accepting`), then each worker (`state` as `Project.workerStatus`, `accepting` as saved; `labels` empty until the worker has said). Read-only; reads the project as clients see it, with its workers' labels and load (see [Server labels](#server-labels)) |
| `list_automations` | none | automation entries: `{id, name, prompt?, workflow?: {id, name, worktree?: {branch, repository?}, inputs?}, cron, timezone, enabled, llm?, nextRun?, missed?: {since, count}, runSession?: {terminalId, status}, history: [{at, trigger, outcome, workflowRunId?, error?}]}` (`prompt` for a prompt automation, `workflow` for one that runs a workflow: `name` null once the workflow is deleted, `repository` only when the project has several); times are ISO; `nextRun` is absent when disabled (or when a stored cron no longer parses); `history` is newest first, at most 20 |
| `save_automation` | `automation?` (omit to create); `name?`, `prompt?`, `cron?` (all three needed to create, but `prompt` not with `workflow`); `timezone?` (create: the server machine's); `enabled?` (create: true); `llm?` (`null` = the Global agent); `workflow?` (a workflow id or name; `null`: a prompt automation again); `worktreeId?` (a worktree id, path or branch, kept as its repository and branch; `null`: none); `inputs?` (worktree and inputs absent keep the stored ones while the workflow stays the same) | the saved automation entry; an update changes only what is passed; through `automation.save`, with its checks |
| `delete_automation` | `automation` | `{deleted: name}`; through `automation.delete`: its run tab stays, as a normal Global session |
| `run_automation` | `automation`; `terminalId?` (the caller's session); `reason?` | `{terminalId}` of its run tab, or `{workflowRunId}` for a workflow automation (`CONFLICT` when the caller's session comes from a run of that workflow, as run_workflow's loop guard); through `automation.runNow`, recorded as a `manual` run (its `automation.run` history entry names the calling session and keeps the reason); `CONFLICT` while the tab is busy with the previous run, and when `terminalId` is that run tab itself (a run can't start its own automation again; nothing is recorded) |
| `list_tasks` | `filter?` (`open`, the default; `completed`, which leaves out archived ones; `archived`; `all`) | task entries in list order: `{id, title, status?, createdAt, updatedAt, completedAt?, archivedAt?, startCount}` (times as ISO strings); `BAD_REQUEST` for another filter; `TOOL_ERROR` while Tasks is off in the project (see [Tasks](#tasks)) |
| `get_task` | `task` (id or title, case-insensitive) | the task with `details?` and `starts: [{at, repositoryId, worktreeId, branch, terminalId?, workflowId?}]` (`terminalId` for an agent session, `workflowId` when a workflow ran instead) instead of `startCount`; `NOT_FOUND` for an unknown task, `BAD_REQUEST` for a title several tasks share (the message lists their ids) |
| `save_task` | `task?` (omit to create); `title?` (needed to create), `details?`, `status?`; `""` clears details or status, an argument left out keeps the task's value | the saved task as `get_task` shows it; through `task.save`, with `expectedUpdatedAt` the task's `updatedAt` as the tool read it, so `CONFLICT` if it changed meanwhile; `CAPACITY` past 500 tasks |
| `complete_task` | `task`; `completed?` (boolean, default true; false reopens) | the task as `list_tasks` shows it; through `task.setCompleted` (a task already in that state is left as it is); `BAD_REQUEST` for a non-boolean |
| `archive_task` | `task`; `archived?` (boolean, default true; false restores) | the task as `list_tasks` shows it; through `task.setArchived` (same-value is a no-op); `BAD_REQUEST` for a non-boolean |
| `list_workflows` | none | workflow entries: `{id, name, description, enabled, trigger, runnable, problems?, inputs: [{name, label, type, required, values?}], lastRun}`; `trigger` the trigger's kind without `trigger.` (`null` without one); `runnable` true for a Run by hand workflow that is on with no error-level problems; `problems` the error-level problems' messages (a node's begins `<nodeId>: `), at most 5; `values` an enum input's; `lastRun` `{id, status, startedAt}` or `null`; times are ISO |
| `list_workflow_runs` | `workflow?`; `limit?` (1 to 100, default 20) | run entries newest first, through `workflowRun.list`: `{id, workflowId, workflowName, status, trigger: {kind, by, test}, subject, startedAt, endedAt?, waiting?, paused?, error?}`; a run of a ticket trigger for any ticket (`workflowExtras`) has `trigger: {kind, by, test, event, ticket}` (`event` `entered`, `ticket` `{id, status, title, url}`; every other run's trigger is the three fields only); `subject` `{worktreeId, branch?}` (`branch` while the worktree is there) or `null`; `waiting` the question of the Request decision it waits on; `paused` (`workflowRunHandling`) true while the run is paused; another `limit` is `BAD_REQUEST` |
| `get_workflow_run` | `runId` | the run entry (its `trigger` as in `list_workflow_runs`, with `event` and `ticket` for an any-ticket run) with `inputs`, `startedBy?`, `cancelledBy?`, `primary?` (`workflowPrimary`: `{repositoryId, branch, mainWorktreeId, at, promoting?}`, `at` an ISO time, while the run holds a main checkout), `notes?` (`workflowPrimary`: the run's notes, each cut as `error` is; absent when none), `paused?` (`workflowRunHandling`: `{by, at, terminalId?, sessionTitle?, reason?}`, `at` an ISO time, while the run is paused) and `steps: [{index, nodeId, kind, label, status, port?, inputs?, outputs?, findings?, progress?, error?, sessionId?, answeredBy?, setAside?, manual?, reads?, startedAt, endedAt?}]` (`label` the node kind's; a Start agents step (`workflowAgents`) has no `sessionId`: its `outputs.agents` gives each agent's `{sessionId, status}` by key; `reads` `{ticket?, pr?}` as ISO times, when the step read its ticket or PR; with `workflowFindings`, a Start agent or Start agents step's `findings` (the Findings shape, when it has any) and a Work through findings step's `progress` `{index, total, ids}` as stored), and `decision: {question, options: [{key, label}], nodeId, step}` while it waits on a Request decision; through `workflowRun.get` (another project's run is `NOT_FOUND`). Each string in the run's and its steps' `inputs`, `outputs`, `findings`, `progress` and `error` (and a run entry's `error` in `list_workflow_runs` too) is cut to 4000 characters, code points (ending `… (cut: <n> characters)`, `1 character`); a list past 100 items keeps 100 and a `… (<n> more)` item, an object past 100 entries keeps 100 and a `…` entry `(<n> more)`, and a list or object nested past 8 levels is `… (cut: nested)`.<br>Budget: only the newest steps are listed, at most 100 and as many as fit in about 100 000 characters of JSON (a step too big on its own keeps its record with `inputs`/`outputs`/`findings` `… (cut: too large)`); `truncatedSteps` says how many older steps were left out.<br>Who acted: `startedBy`, `cancelledBy` (`{terminalId?, sessionTitle?, reason?, runId?}`, `runId` the caller's own run when a workflow started its session) and a step's `answeredBy` (`{kind: 'mcp', terminalId?, sessionTitle?, reason?, runId?}`) are the MCP calls that started, cancelled or answered the run, as stored, when one did.<br>Handling (`workflowRunHandling`): a step acted on by hand has `manual` `{action, by, at, terminalId?, sessionTitle?, reason?}` (`action` `complete`, `fail`, `retry` or `runFrom`; `at` an ISO time); a record retried, or from a Run from here point on, has `setAside: true` and no longer counts |
| `run_workflow` | `workflow`; `worktreeId?` (a worktree id, else its path or branch; omit for none); `inputs?`; `stepApproval?` (boolean, `workflowStepApproval`: pause before each step for this run); `terminalId?`; `reason?` | `{runId, status}` (`running` or `queued`), through `workflow.run` with its checks; the run's `trigger.by` is `mcp` and its `startedBy` the caller. `BAD_REQUEST` for a workflow whose trigger is not Run by hand (`<name> starts on a schedule; run it from Trek to test it`; `a PR event`, `a task starting`, `a ticket's status change`); `BAD_REQUEST` for an empty or non-string `worktreeId` (`worktreeId must be a worktree id, path or branch`); `CONFLICT` when `terminalId` is a session a run of that workflow started (`<name> can't start itself: this session is one of its runs`), or one that comes from such a run through a chain of runs (`… this session comes from one of its runs (through <workflow names>)`) |
| `cancel_workflow_run` | `runId`; `terminalId?`; `reason?` | `{cancelled: runId}`, through `workflowRun.cancel`; the run keeps the caller as `cancelledBy`. `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't cancel it`) |
| `answer_workflow_decision` | `runId`, `option` (a key, else a label, case-insensitive); `terminalId?`; `reason?` | `{answered: key}`, through `workflowRun.answer` with the `nodeId` and `step` the run waits at; the step keeps the caller as `answeredBy` and its outputs' `answeredBy` is `mcp`. `CONFLICT` when the run waits on no decision (`run <id> isn't waiting on a decision`), when another answer came first, and when `terminalId` is a session of that run (`… it can't answer it`); `BAD_REQUEST` naming the options for an `option` that is none of them, and listing the keys for a label several options share (`"<option>" names several options: pass the key (<keys>)`); a key is matched first |
| `pause_workflow_run` | `runId`; `terminalId?`; `reason?` | `{paused: runId}`, through `workflowRun.pause` (`workflowRunHandling`); the run keeps the caller as `paused`'s `agent` (`by` `mcp`). `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't pause it`) or of a run it started (up to 10 runs down), through its Run workflow steps or its sessions' `run_workflow` (`this session comes from that run (through <workflow names>): it can't pause it`); the method's errors otherwise |
| `resume_workflow_run` | `runId`; `terminalId?`; `reason?` | `{resumed: runId}`, through `workflowRun.resume`. `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't resume it`) or of a run it started (up to 10 runs down), through its Run workflow steps or its sessions' `run_workflow` (`this session comes from that run (through <workflow names>): it can't resume it`); the method's errors otherwise |
| `complete_workflow_step` | `runId`, `step` (the current step's `index` from `get_workflow_run`); `port?`; `terminalId?`; `reason?` | `{completed: step}`, through `workflowRun.completeStep`; the record keeps the caller as `manual`. `BAD_REQUEST` without `step` (`step is required: a step index from get_workflow_run`) or for one that isn't a whole number from 0; `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't complete a step of it`) or of a run it started (up to 10 runs down), through its Run workflow steps or its sessions' `run_workflow` (`this session comes from that run (through <workflow names>): it can't complete a step of it`); the method's errors otherwise |
| `fail_workflow_step` | `runId`, `step`; `terminalId?`; `reason?` | `{failed: step}`, through `workflowRun.failStep` (`marked failed by an agent`). `step` as `complete_workflow_step`'s; `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't fail a step of it`) or of a run it started (up to 10 runs down), through its Run workflow steps or its sessions' `run_workflow` (`this session comes from that run (through <workflow names>): it can't fail a step of it`); the method's errors otherwise |
| `retry_workflow_step` | `runId`, `step`; `terminalId?`; `reason?` | `{retried: step}`, through `workflowRun.retryStep`. `step` as `complete_workflow_step`'s; `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't retry a step of it`) or of a run it started (up to 10 runs down), through its Run workflow steps or its sessions' `run_workflow` (`this session comes from that run (through <workflow names>): it can't retry a step of it`); the method's errors otherwise |
| `rerun_workflow_from_step` | `runId`, `step` (a step the run reached that isn't set aside); `terminalId?`; `reason?` | `{rerun: runId, from: step}`, through `workflowRun.runFrom`. `step` as `complete_workflow_step`'s; `CONFLICT` when `terminalId` is a session of that run (`this session belongs to that run: it can't rerun it`) or of a run it started (up to 10 runs down), through its Run workflow steps or its sessions' `run_workflow` (`this session comes from that run (through <workflow names>): it can't rerun it`); the method's errors otherwise |
| `describe_workflow_steps` | `kinds?` (step kinds) | without `kinds`: `{steps: [{kind, group, label, summary}], rules, project}`; `rules` is `STEP_RULES` from `src/shared/workflows/stepDocs.ts` in words (today graph, ids, limits, onError, expressions, templates, scope, settings and inputs; whatever keys it has); `project` the ids steps name: `{repositories, worktreeTags, customTags, quickButtons, globalQuickButtons, sessionTypes, workflows}` (`{id, name}` or `{id, label}`; `workflows` the project's Run by hand workflows, the targets of Run workflow). With `kinds`: `{steps: [{kind, group, label, summary, fields: [{name, type, required, values?, description}], ports, optionalPorts, outputs, needsWorktree, sideEffects, waits, example, note?}]}` (`src/shared/workflows/stepDocs.ts`; `outputs` as type labels); duplicate kinds are collapsed; `BAD_REQUEST` for an empty or non-list `kinds`, and naming unknown kinds |
| `get_workflow` | `workflow` | `{id, version, name, description (`''` when unset), enabled, trigger (the kind without `trigger.`, or `null`), inputs, nodes, edges, settings, notes, frames (`[]` when none), problems: [{severity, message, nodeId?, edgeId?, field?}], lastRun, lastTriggerProblem?}`: the definition as stored (so get then save changes nothing), every problem (graph and the project's references); `lastRun` is `{id, status, startedAt}` or `null`, `lastTriggerProblem` is `{at, text}` (`at` ISO) when the trigger last failed to start a run |
| `save_workflow` | `workflow` (`{id?, name, description?, inputs?, nodes, edges, settings?, notes?, frames?}`); `expectedVersion` (required with `id`, `BAD_REQUEST` without one); `terminalId?`; `reason?` | `{id, version, enabled, changed, problems, note?}`, through `workflow.save`; `changed` is true for a create or a new version. The read-only fields of a pasted `get_workflow` result (`version`, `trigger`, `lastRun`, `lastTriggerProblem`, `problems`, `createdAt`, `updatedAt`) are dropped. `id: null` counts as absent (a create); a present `id` that isn't a non-empty string is `BAD_REQUEST`, as is `expectedVersion` without an `id`. `enabled` is never the caller's: `false` on a create, the stored value on an update (`note` `Only the user turns a workflow on or off, on the Workflows page.` when it asked otherwise). Saves are kept with problems, but one with errors is stored off: when that turns an enabled workflow off, `note` is `Its errors turned it off; only the user can turn it on again, on the Workflows page. Tell them once it is fixed.` (this note wins over the other), and a workflow stored off stays off. Left out: a node's `position` (laid out by distance from the trigger), an edge's `id` (`<node>-<port>`; filled only when missing or `''`), `settings` (`{concurrency: 'queue'}`, or the stored), `inputs` (`[]`, or the stored), `notes` and `frames` (the stored). `NOT_FOUND` for an unknown `id`; `CAPACITY` at 50 workflows; `BAD_REQUEST` from `workflow.save`'s shape checks; `CONFLICT` for a stale `expectedVersion`, and when `terminalId` comes from one of the workflow's runs (as `run_workflow`'s guard) |
| `delete_workflow` | `workflow`; `terminalId?`; `reason?` | `{deleted: id}`, through `workflow.delete` (`NOT_FOUND` for an unknown workflow), which also deletes the workflow's past runs (`workflowRuns.removeWorkflow`); `CONFLICT` while a run is going, and when `terminalId` comes from one of its runs |

That is 60 tools, besides the plugins'. Every tool whose change goes in the worktree's history also takes `reason?` (why, in a sentence, shown in the worktree's history) and `terminalId?` (your `$TREK_TERMINAL_ID`, so the history names your session). The stack tools run through `stack.status`, `stack.up`, `stack.down` and
`stack.log` (their path checks), on the server's machine; a worktree without
`docker/stack/stack.sh` has no stack (`get_stack` says so, the others are `BAD_REQUEST`). On a worker's row (2c-2b: `worktree` resolves in the combined view; a branch on home and on a worker's main checkout names home's row) `get_stack`, `start_stack`, `stop_stack` and `read_stack_log` act on the worker through the hub (`stack.*` forwarded, the stack's URLs are the worker's own and open on that machine), `start_stack`'s limit is that server's (`stack.usage {server}`: "`<n>` of `<max>` dev stacks are running on `<name>` (its limit)"), and `promote_to_primary` asks for a promote into the worker's own main checkout (`promote.request` carries `server`). An agent session on a worker still can't call the stack tools through the bridge (they are machine-local and answer "not available on worker servers yet"). Tags are matched by name or id, case-insensitively, and an
unknown name fails with the list of valid ones. `set_worktree_ticket` parses through the
project's trackers (see [Plugins](#plugins)) and saves the settings a URL implies (the Linear
workspace, the Azure DevOps base URL) to the project's settings. A worktree with a detached HEAD has no branch data, so the `set_worktree_*`
tools refuse it. `save_session_type` updates the type with the given `id` (an
unknown `id` is `NOT_FOUND`), else the one with the same name, else creates one,
and needs a `name` to create. A name already used by another type is `BAD_REQUEST`.
`start_session` opens the pty with 120 columns and 32 rows.

An `automation` parameter accepts an automation's id, else its name (both trimmed, the
name case-insensitive); names are not unique, so a name several share is `BAD_REQUEST` and
lists their ids, and an unknown one is `NOT_FOUND` with the names that exist. The four
automation tools are `TOOL_ERROR` on a server that runs no automations. In `save_automation`
an argument that is `null` counts as not passed, except `llm`, where `null` clears the agent.

A `workflow` parameter accepts a workflow's id, else its name, as `automation` does. The six
workflow tools are `TOOL_ERROR` ("this server runs no workflows") on a server that runs none, and
change nothing a window could not: every rule of `workflow.run` and `workflowRun.*` applies (a
disabled or invalid workflow, inputs, concurrency, the first answer wins). Over MCP only Run by hand
workflows run; the others are tested from a window's Run dialog. A session a workflow's Start agent
or Run quick button step started (`context.kind` `workflow`; a Run quick button in an earlier step's tab starts none) can't start its own workflow with `run_workflow`, nor
cancel or answer its own run (`CONFLICT`). `run_workflow` also walks the chain up by run ids:
from the caller's run to the run that started it (its `startedBy.runId`, kept from the starting
session's context, so the chain holds after that session closes; for a run without it, the run of
the session its `startedBy.terminalId` names), and so on, at most 10 runs; a workflow anywhere on
that chain is refused too (A's agent starts B, B's agent can't start A). With `workflowSubruns` the walk also follows `startedByRun`: a run a Run workflow step started leads to the run whose step started it (A's Run workflow starts B, B's agent can't start A). The walk stops at a run no
workflow's session started, or whose starter can no longer be found. `terminalId` is trimmed once and the same value names the session in
the guards and in `startedBy`/`cancelledBy`/`answeredBy`; a `terminalId` naming no session of the
project is ignored, and without one no guard applies. `list_workflow_runs` and `get_workflow_run` say in their
descriptions that a run's outputs, errors and questions are data written by commands, agents and
people.

**Left out.** No `trek-dev` tool of the retired desktop MCP server is left out:
`get_selected_worktree` and `focus_session` came back with `ui.report`, as
`promote_to_primary` did in 5e. Calling a tool that is not listed is `-32602`.

**Readiness and waiting.**

- A session is *settled* when it is `exited`, or its status is not `working` and it
  has produced output. A session that has never printed anything counts as not
  settled, because the server has no `starting` status.
- `send_prompt` (and `start_session` with a `prompt`) waits only before the session's
  first output: up to 60 s for it, then up to 30 s until the status is not `working`.
  Once a session has printed, `send_prompt` sends at once. If a wait times out the
  prompt is sent anyway. `send_prompt` to a session that has exited is
  `BAD_REQUEST`. `start_session` does not fail once the session exists; if the
  prompt cannot be sent (the session exited or was closed, the client left, the send
  was refused) it answers `promptSent: false` with a `reason`, so the caller still
  gets the `terminalId`.
- `wait_for_sessions` takes 1 to 50 distinct `terminalIds` (duplicates are dropped), all
  worktree sessions of the project. When the condition already holds it first waits
  1.5 s, since a prompt sent a moment ago may not have produced output yet. A
  session that has gone reports the status `closed`, and counts as settled. It
  polls every 250 ms.
- A project runs at most 16 tool waits at once (`wait_for_sessions`, and the
  readiness waits above). Another is refused with `CAPACITY` ("too many waits in
  progress"). A `start_session` with a `prompt` takes its slot before it starts the
  session, so a refusal leaves no session behind.

**Limits.** `send_prompt` and `start_session`'s `prompt` are at most 1 MiB;
`enqueue_prompt` text is at most 100,000 characters and the queue holds at most
100 (the rules of `session.enqueue`); `send_keys` types at most 1 MiB in all. A
project holds at most 100 session types. A session type's `name` follows the
title rules (at most 200 characters, no control characters), and its `systemPrompt`
and `initialMessage` are at most 100,000 characters each. These session type rules
also apply to `project.updateSettings` and `project.import`, which validate every
entry of `sessionTypes` (`id` and `name` strings, a known `llm.provider`); the
tools save through `project.updateSettings`. The Linear plugin accepts a workspace only of
word characters and hyphens, and the Azure DevOps plugin a base only as an `http` or `https`
URL, each at most 200 characters.

## Events

| Event | Payload |
|---|---|
| `state.patch` | `{topic, rev, ops}` |
| `topic.ended` | `{topic, reason}`; `reason` is `deleted` (see Subscriptions) |
| `pty.data` | `{ptyId, seq, data, replay?}`, only to connections attached to the pty; `replay: true` chunks are ring-buffer re-sends. Session status is computed on the server from live bytes, never from replay |
| `pty.exit` | `{ptyId, exitCode}`: the process exited (a dropped socket is not an exit) |
| `pty.resized` | `{ptyId, cols, rows}`, to connections attached to the pty: a `pty.resize` changed its size (6a) |
| `daemon.shutdown` | `{reason, version?}`, best-effort before a graceful stop, to every authenticated connection. `reason` is `update` when the server is restarting into a new version, which `version` names (see [Updating the server](#updating-the-server)); a client then shows the server as restarting, not as disconnected |
| `update.changed` | The whole `UpdateStatus` (see [Updating the server](#updating-the-server)): to every authenticated connection, whatever it subscribes to, for each change of the server's update state and each whole percent of a download. Not replayed to a connection that signs in later: it reads `update.status` |
| `docker.log` | `{data, done?}`: a `docker.compose` run's output, only to the connection that asked for it (chunks may be dropped under backpressure, see [Docker, environments and stacks](#docker-environments-and-stacks)); `done` on its last |
| `env.log` | `{profile, data, done?, step?}`: an `env.up`, `env.stop` or `env.destroy`'s output, only to the connection that asked for it; `step` (`vm`, `compose`, `ready`) marks an `env.up` phase, `done` its last |
| `worker.toolCall` | `{projectId, callId, tool, args}`: worker → home, on the connection that bound the worker project (capability `workerTools`); home answers with `worker.toolResult` (see [Worker servers](#worker-servers), "Agents on a worker") |
| `<id>.<event>` | A plugin's event (see [Plugins](#plugins)): the voice plugin's `voice.summary` |
| `plugins.changed` | `{id}`: a plugin's server-wide state (a key, its config) changed, by any client, to every authenticated connection. Also sent for an installed plugin that was added, replaced or removed, after that change's `plugins.list`, and after `plugins.retry` |
| `plugins.list` | `{plugins}`: the welcome's `plugins` as it now is, after an installed plugin was added, replaced or removed (see [Installed plugins](#installed-plugins)), to every authenticated connection |
| `promote.request` | `{projectId, requestId, worktreeId, branch, from?, server?}` (`server` `{id, name}`, 2c-2b: the worktree is a worker's row, so the confirmation names that worker's main checkout: "`<branch>` will be checked out in `<name>`'s main checkout at `<path>`"): the MCP tool `promote_to_primary` asks the project's listening windows (`promote.listen`) to confirm a promote; the one that confirms claims it (`promote.claim`) and runs `worktree.promote {requestId}`, a decline is `promote.answer` (see [Promote to primary](#promote-to-primary)) |
| `promote.settled` | `{projectId, requestId, claimed?}`: that request ended, or (`claimed: true`) a window claimed it: close its dialog, unless this connection is the claimant |
| `ui.focus` | `{projectId, worktreeId, sessionId}`: the MCP tool `focus_session` asks this client to select the worktree and the session's tab (see [What a client shows](#what-a-client-shows)). Sent to one connection only: the project's most recently used client (the one whose active `ui.report` came last), among those still subscribed to its topic. The client does not raise its window, give the terminal the keyboard focus or send `session.seen`; the phone opens the session's screen, replacing a session screen it shows |
| `history.added` | `{projectId, event}`: on the project topic, a new worktree history entry, or a newer version of one (same id; see [Worktree history](#worktree-history)) |
| `integrations.changed` | `{linear?: true, voice?: true, prWatch?: boolean}`: to every authenticated connection. `linear` and `voice` are the Linear and voice plugins' legacy capabilities, sent beside their `plugins.changed` for clients older than plugins. `prWatch` is a PR provider's new sign-in state on the server's machine (GitHub: gh): the `prWatch` capability is now listed or not (see [Pull request watch](#pull-request-watch)); the client SDK updates `welcome.capabilities` before its listeners hear the event |

## Several clients

All clients see the same state and the same patches. A pty's size is set by the
client that most recently wrote to or focused it. `session.seen` from any client
clears that session's `attention`/`done` status for all of them.

## Client SDK

A v2 client lives in `src/shared/client/`. It is pure TypeScript: the socket
(`SocketFactory`) and the timers (`Timers`, including `random`) are injected, and
nothing imports Node, DOM or Electron modules, so the same code runs in the
renderer, in main and in React Native. It has four parts: `ServerConnection`,
`TopicMirror`, `PtyStream` and `ServerRegistry`.

**Statuses.** `connecting`, `connected`, `disconnected`, `needs-auth`,
`incompatible`, `error` and `closed`. `disconnected` (a dropped or failed socket)
and `error` (the socket factory threw) retry. `needs-auth` (close code
`CLOSE_UNAUTHORIZED`) and `incompatible` (`CLOSE_UNSUPPORTED_VERSION`) do not:
`setToken` or `reconnect` is the way out. `closed` is final, after `close()`.

**Removed.** A socket factory may add `removed: true` to a close event to say
the server it stands for is gone for good (the desktop relay does so when its
server entry was removed). The status is then `error` with the message `Server
removed`, `connection.removed` is true, the status change carries `removed:
true`, and nothing retries; `reconnect()` clears it. This is structural: no close
code means "removed". A server's close code, `4404` included, has no special
meaning to the client and reconnects like any other. In the desktop app,
`v2socket:open` resolves `{ok: true, socketId}` or `{ok: false, removed,
reason}`; only `removed: true` is terminal, and relayed closes carry only the
server's code and reason.

**Backoff and ping.** A retry waits 1 s, doubling to a cap of 30 s, with ±15 %
jitter (the cap applies after jitter). A welcome resets the backoff, as does
`reconnect()`. While connected, `sys.ping` goes out every 15 s with a 10 s
timeout; a timeout closes the socket (code 4000) and reconnects. A ping that gets
an error reply does not reconnect: the server answered. A socket that is not open
at ping time (stuck in CLOSING) is abandoned at once, without waiting for its
close event. So is a socket whose `hello` send throws (the error is logged).

**Listeners.** `on('status' | 'welcome' | 'event', listener)` returns an
unsubscribe function. Each listener call is isolated: one that throws is logged
with `console.error` and the others still run. A status listener may call
`close()`, `reconnect()` or `setToken()`, even on `connected`: the welcome is
then stale, so no ping starts and no welcome listener runs for it.

**Requests.** They are never queued. Anything sent while the status is not
`connected` fails with `NOT_CONNECTED`, and so does every request still pending
when the socket closes. The default timeout is 60 s (`requestTimeoutMs`, or
`timeoutMs` per call); a timeout fails with `TIMEOUT`. Error replies reject with a
`ClientError` carrying the server's `code`, and its `details` when the reply has
an object there with a string `reason` (only `reason` is kept; anything else is
dropped). `requestWithRev(method, params)`
resolves with `{result, rev?}`: the response's `rev` (see "Revs in responses"),
left out when the server sent none or a malformed one.

**Mirror.** `TopicMirror.subscribe(topic, listener)` reference-counts per topic:
the first listener sends `sub.subscribe`, later ones get the current state at
once, and the last unsubscribe sends `sub.unsubscribe`. Listeners get the state
(`{snapshot, rev}`) or `{error}`. `subscribe` and `get(topic)` are typed by topic:
the snapshot is a `TopicSnapshot<T>` (`ServerTopic`, `AttentionTopic` or
`ProjectTopic`, from `src/shared/model/topics.ts`). Snapshots are shared and
read-only: every listener and `get` see the same object, and patches are applied
copy-on-write, so the next snapshot shares its untouched parts. Listeners must
not mutate them. A `state.patch` that arrives before the
snapshot, or while a (re)subscribe is in flight, is ignored: it is older than the
snapshot on its way. On a gap, an invalid patch, or a reconnect (every welcome),
the mirror resubscribes; the old state stays visible until the new snapshot
replaces it. `NOT_FOUND` clears the state and reports the error; the topic is
subscribed again after the next reconnect. A resubscribe that fails with
`NOT_CONNECTED` is silent: the next welcome retries it. Any other failure (for
example `TIMEOUT` or `INTERNAL`) is reported as `{error}` (the old state, if
any, stays), then retried on the connection's timers after 1 s, doubling to a
cap of 30 s, until it succeeds; the last unsubscribe or a reconnect cancels the
retry (a reconnect resubscribes at once and resets the back-off). When the
connection is closed, every listener gets `{error}` with code `CLOSED` ("the
connection was closed") and the topics are dropped; a `subscribe` after that
gets the same error at once.

**Ended topics.** On `topic.ended` the mirror drops the topic's state and gives
every listener `{error}` with code `TOPIC_ENDED`, the message `<topic> ended:
<reason>` and `details: {reason}`. It never subscribes to that topic again, not
after a reconnect either; a listener added later gets the same error at once.
`TOPIC_ENDED` is final, unlike `NOT_FOUND` (retried after a reconnect) and
`CLOSED` (the connection, not the topic).

**Waiting for a rev.** `TopicMirror.whenRev(topic, rev, {timeoutMs?})` resolves
with the topic's state once the mirror holds `rev` or later, at once if it
already does and the state is current: while a (re)subscribe is in flight, or
after the connection dropped and before the welcome's resubscribe answers, the
held state (and a held `NOT_FOUND`) may be from a server that has since
restarted, so it waits for that answer instead. A snapshot from a subscribe sent after the call also resolves it,
whatever its rev: that is the newest state the server has (after a server
restart revs start again at 0, so "at least `rev`" might never come). It needs
a current subscription and rejects with `NOT_SUBSCRIBED` without one. It
rejects with the topic's `NOT_FOUND` or `TOPIC_ENDED`, with `CLOSED` when the connection closes,
with `UNSUBSCRIBED` when the topic's last listener leaves, and with `TIMEOUT`
after `timeoutMs` (on the connection's timers). `rev` must be a non-negative
integer, else `BAD_REQUEST`; on a closed connection it rejects with `CLOSED`
first. Waiters settle before listeners hear the same state, so a listener that
unsubscribes does not turn a success into `UNSUBSCRIBED`. A transient subscribe
failure keeps it waiting for the retry. Always pass `timeoutMs`: there is no
default, because the right bound is the caller's, and without one a rev that
never comes (a rev from before a server restart, say) waits as long as the
subscription lasts. The usual use: `const {result, rev} = await
conn.requestWithRev(...)`, then `if (rev) await mirror.whenRev(rev.topic,
rev.rev, {timeoutMs: 10_000})` before reading what the command made.

**PtyStream.** `attach(ptyId, handlers)` registers the handlers before the request
(the replay arrives first, as `onData(data, true)`) and resolves with the
`PtyInfo`. It rejects with `ALREADY_ATTACHED` if the stream has that pty (also
while the first attach is in flight), and with `DETACHED` if `detach` was called
before the answer arrived. `attach()` does not retry: a caller can get
`CONGESTED` (the connection has a large backlog unsent) and should retry after a
delay. After a reconnect the stream re-attaches its ptys one at a time, because
the server refuses an attach from a connection that still has a large backlog
unsent, and parallel replays would cause that. `onReset` runs before each
replay, so the terminal can clear. A re-attach refused with `CONGESTED` is
retried for that pty, on the connection's timers, after 250 ms, doubling to a cap
of 5 s, up to 10 times (`onReset` does not run again: nothing was replayed); the
next pty waits. If it is still `CONGESTED` after that, it is handled like any
other error. A re-attach that succeeds calls `onReattach(info)` after its replay,
with the pty's current `PtyInfo` (another client may have resized it meanwhile).
If a re-attach fails with `PTY_NOT_FOUND`, the pty is dropped and
`onClosed('gone')` runs (without an `onClosed`, `onExit(-1)`); any other error
drops it and calls `onError` (without an `onError`, it is logged and
`onExit(-1)` runs). A drop mid-pass
(`NOT_CONNECTED`), or a new welcome while a retry waits, ends the pass: the next
welcome starts a new one. When the connection is closed (`close()`, which is also what
`registry.update` with a new URL and `registry.remove` do), every attached pty
gets `onClosed('closed')` (without an `onClosed`, `onExit(-1)`) and the stream is
emptied; an `attach()` still in flight just rejects with `NOT_CONNECTED`.
`onExit` itself only ever carries the process's own exit code when the handlers
have both an `onClosed` and an `onError` (without `onError`, a failed re-attach
still ends with `onExit(-1)`), so a process that exits with -1 is not mistaken
for a closed stream.

**Registry.** `ServerRegistry` holds one connection, mirror and pty stream per
server. An entry's `id` is the client's own name for it (any string, chosen when
the server is added); the server's id is `connection.welcome.serverId`, known
only after the welcome. `add(entry)` creates and connects, and throws for a
duplicate id. It builds the mirror before the pty stream, so on every welcome the
mirror's listener runs first: the `sub.subscribe` requests go out before the
`pty.attach` replays, and snapshots are not queued behind megabytes of
scrollback. Anyone wiring a `ServerConnection` by hand should do the same:
construct the `TopicMirror` before the `PtyStream`.
`update(id, {url?, token?})` throws for an unknown id; a new token reconnects the
same `RegisteredServer`, but a new URL cannot (a connection's URL is fixed), so it
removes the entry and adds a fresh one: `get(id)` returns a new `RegisteredServer`
and anything holding the old one is stale: its ptys get `onClosed('closed')` (or `onExit(-1)`) and its
mirror listeners a `CLOSED` error, so nothing on the old object goes silent.
`remove(id)` closes the connection the same way; its status events, including
the final `closed`, no longer reach registry listeners.

**Contract test.** `npm run smoke:client` builds `trek-server` and runs the client
against it; it prints `CLIENT CONTRACT PASS`.
