// The step catalog agents read (describe_workflow_steps): what each node kind does, its config fields and an example
// config that validates. Ports, outputs and flags come from the registry (registry.ts); this file only holds the words.
// scripts/workflowStepDocs.test.mjs checks every example validates and every checked field is documented.
import type { NodeKind } from '../model/workflows.ts'
import {
  AGENT_WHERE, DECIDE_DEFAULT_THRESHOLD, FINDING_SEVERITIES, MAX_NODE_CONFIG, MAX_WORKFLOWS, MAX_WORKFLOW_EDGES, MAX_WORKFLOW_INPUTS,
  DECIDE_LIMITS, MAX_DECIDE_STATE, MAX_PR_COMMENT, MAX_REQUEST_LABEL, MAX_TICKET_ASSIGNEE, MAX_TICKET_STATUS, MAX_TICKET_TRIGGER_STATUSES, MAX_WORKFLOW_DESCRIPTION, MAX_WORKFLOW_NAME,
  MAX_WORKFLOW_NODES, DECIDE_RESERVED_KEYS, PR_TRIGGER_EVENTS, REQUEST_LIMITS, REQUEST_RESERVED_KEYS, REQUEST_TIMEOUT_LIMITS, START_AGENTS_LIMITS, WORK_FINDINGS_DEFAULT_SEVERITIES, QUICK_BUTTON_WHERE, WORK_FINDINGS_WHERE
} from '../model/workflows.ts'

export interface NodeFieldDoc {
  name: string
  /** In words: string, template, expression, shell template, number, boolean, list of …, object … */
  type: string
  required: boolean
  values?: readonly string[]
  description: string
}

export interface NodeDoc {
  /** One or two sentences: what the step does */
  summary: string
  fields: NodeFieldDoc[]
  /** A config that validates in a minimal workflow (after a Start agent step agent1, for non-trigger kinds) */
  example: Record<string, unknown>
}

const field = (name: string, type: string, required: boolean, description: string, values?: readonly string[]): NodeFieldDoc =>
  ({ name, type, required, description, ...(values ? { values } : {}) })

const TIMEOUT = (max: number, dflt: number) =>
  field('timeoutMinutes', 'number', false, `Whole minutes, 1 to ${max} (default ${dflt}); applies only while the step waits, and the step fails past it`)
const SHELL_TIMEOUT = field('timeoutMinutes', 'number', false, 'Whole minutes, 1 to 120 (default 10); a longer command fails the step')
const WAIT = field('wait', 'boolean', false, 'true: the step waits until the agent is done (or its timeout); false or absent: it goes on at once')
const REUSE = field('reuse', 'boolean', false, 'On a later pass of this step in the same run (a loop back to it), send the prompt into the sessions it started before instead of starting new ones; a session that ended is started again. Findings count per pass')
const REUSE_PROMPT = field('reusePrompt', 'template', false, 'With reuse: what a reused session is sent on a later pass (empty: its own prompt again), e.g. "Your last findings were fixed. Check the fixes and report anything new."')
const LLM = field('llm', 'object { provider, model?, effort? }', false, "The agent to run (absent: the project's default); provider ids as list_session_types' agents use")

/** The rules every workflow follows, in words, for agents building one */
export const STEP_RULES: Record<string, string> = {
  graph:
    'A workflow is { name, description?, inputs?, nodes, edges, settings?, notes?, frames? }. Exactly one node is a trigger (kind trigger.*). Each node is { id, kind, config, position?, onError? }; each edge is { id?, from: { node, port }, to: { node } }. A port has at most one edge; every port must be wired except optional ones (a Decide step\'s low_confidence). Steps not reachable from the trigger are a warning. A loop back to an earlier step is allowed only when the loop has a Wait or a Request decision step in it; otherwise every step in the loop is an error. Each pass of a loop runs its steps again (a Start agent or Start agents starts fresh sessions on each pass, unless reuse is on: then a later pass prompts the sessions it started before); steps.<id> is the step\'s latest pass, and steps.<id>.passes counts its passes, so an If such as steps.review.passes >= 3 can end the loop. A Work through findings step works through the findings of each named step\'s latest pass only. notes and frames are the canvas\'s sticky notes ({ id, position, size: { w, h }, text, color }) and labeled boxes ({ id, position, size, label, color }; color yellow, green, blue, pink or grey): visual only, they never change a run. Leave them out to keep the stored ones; [] removes them.',
  ids: 'Node ids: a letter, then letters, digits or _ (at most 40), unique in the workflow; readable ones such as review1 or tests. Input keys: a lowercase letter, then letters, digits or _ (at most 40).',
  limits: `At most ${MAX_WORKFLOW_NODES} nodes, ${MAX_WORKFLOW_EDGES} edges and ${MAX_WORKFLOW_INPUTS} inputs per workflow; a node's config at most ${MAX_NODE_CONFIG} characters as JSON; at most ${MAX_WORKFLOWS} workflows per project; a workflow name is 1–${MAX_WORKFLOW_NAME} characters, its description at most ${MAX_WORKFLOW_DESCRIPTION}; an edge id is 1–80 characters.`,
  onError: 'onError on any step but a trigger or End: fail (the default: the run fails), continue (go on by the step\'s usual port; only for a step with one way out), or route (adds an error port that must be wired).',
  expressions:
    'An If condition is an expression: paths (steps.review1.status, inputs.target, worktree.branch), literals ("text", 3, true, null), lists [a, b], comparisons == != < > <= >= contains in, and && || ! with parentheses. No calls.',
  templates:
    'Text fields marked template take {{ path }} holes, paths only (no expressions): "Fix {{ ticket.title }} on {{ worktree.branch }}". A hole fails the step when its value is empty (null) in the run, is an object, or is a list of objects; a list of text, numbers or yes/no values is joined with ", ". A shell template is the same, each value quoted for the shell when the command runs.',
  scope:
    'A step can read: worktree.* (id, name, branch, path, server, tag, customTags, note; server is the worker server\'s name, or home; null on a run without a worktree), ticket.* (id, title, description, status, statusKind, assignee, assignedToMe, labels, priority) and pr.* (url, watched, number, state, mergeable, checks, failedChecks, review) of the worktree\'s linked ticket and pull request (or null), task.* (id, title, description, branch; a task trigger only), inputs.<key>, and steps.<id>.<output> for steps that ran on every path before it (every step also has error and passes). trigger.* has kind, by, test and, by trigger: schedule slot; PR event, checks, comments; ticket linked from, to, byWorkflow; ticket any event and ticket { id, status, title, url }. Work through findings\' prompt also reads finding.* (severity, title, detail, file, line, location, agent; all text). A step that needs a worktree is an error where the run may have none (Run by hand with allowNoWorktree, a schedule without a worktree, an any-ticket trigger) unless a Create worktree step ran before it.',
  workers:
    'On a worker server\'s worktree (worktree.server is not home), a run works as on home: agents start on the worker, Run command runs there (in the worktree\'s path on that server), waits follow its sessions (a wait on an offline worker keeps waiting; its time limit still applies), and the branch steps write home\'s branch data. Decide (agent) asks the agent on home. Quick button text sent to a Global tab names the worker whose paths it has. Start stack and Stop stack run the stack on the worker (its URLs open on that machine; maxRunningStacks counts each server\'s stacks apart). Promote and Return from primary use the worker\'s own main checkout, one run at a time per server. A step that acts on a worker fails at once while the worker is offline; one already waiting in line keeps waiting.',
  settings:
    'settings.concurrency: parallel (runs side by side), skip (a new run is skipped while one is going) or queue (it waits its turn). settings.decideProvider (optional): auto, jev or agent, the default for Decide steps.',
  inputs:
    'inputs: [{ key, label, type: string | number | boolean | enum, options? (an enum\'s, 1–50), required }]; label 1–80 characters; enum options 1–50 distinct, each 1–80 characters. A Run by hand workflow asks for them, run_workflow passes them by key. On any other trigger a required input is an error (an event cannot fill it): make it optional.'
}

export const STEP_DOCS: Record<NodeKind, NodeDoc> = {
  'trigger.manual': {
    summary: 'Starts a run when someone presses Run in Trek or an agent calls run_workflow.',
    fields: [field('allowNoWorktree', 'boolean', false, 'true: a run may start without a worktree (worktree.* is then null); absent or false: every run is on a worktree')],
    example: { allowNoWorktree: false }
  },
  'trigger.schedule': {
    summary: 'Starts a run on a cron schedule, at most every 5 minutes.',
    fields: [
      field('cron', 'string', true, 'Five-field cron line (minute hour day-of-month month day-of-week), e.g. "0 9 * * 1-5" for weekdays at 09:00'),
      field('timeZone', 'string', true, 'IANA time zone, e.g. "Europe/London" or "UTC"'),
      field('worktree', 'object { repoId, branch }', false, 'Run on this branch\'s worktree (repoId from list_worktrees); absent: runs have no worktree')
    ],
    example: { cron: '0 9 * * 1-5', timeZone: 'UTC' }
  },
  'trigger.pr': {
    summary: "Starts a run on a worktree when its linked pull request has one of the events picked.",
    fields: [field('events', 'list of string', true, 'One or more PR events, each once', PR_TRIGGER_EVENTS)],
    example: { events: ['checksFailed'] }
  },
  'trigger.task': {
    summary: "Starts a run when a task is started in a new worktree from the Tasks page; task.* has the task.",
    fields: [],
    example: {}
  },
  'trigger.ticket': {
    summary: "Starts a run when a ticket's status changes: a ticket linked to a worktree (scope linked), or any ticket the provider finds (scope any).",
    fields: [
      field('scope', 'string', false, 'linked (the default): tickets linked to worktrees; any: any ticket the provider\'s search finds, runs without a worktree', ['linked', 'any']),
      field('to', 'list of string', false, `scope linked: 1–${MAX_TICKET_TRIGGER_STATUSES} status names the ticket changes to (names exactly as the ticket provider has them, each once, at most ${MAX_TICKET_STATUS} characters, no control characters; an error if to and from both hold exactly the same single status)`),
      field('from', 'list of string', false, `scope linked: 0–${MAX_TICKET_TRIGGER_STATUSES} status names it changes from (empty: any status)`),
      field('provider', 'string', false, 'scope any: the ticket provider\'s plugin id (one that can search)'),
      field('statuses', 'list of string', false, `scope any: 1–${MAX_TICKET_TRIGGER_STATUSES} status names a ticket enters`),
      field('assignedToMe', 'boolean', false, "scope any: only the user's tickets")
    ],
    example: { to: ['In Review'] }
  },
  'logic.if': {
    summary: 'Branches on a condition: its true port when it holds, else its false port.',
    fields: [field('condition', 'expression', true, 'An expression (see rules.expressions) that is true or false')],
    example: { condition: 'steps.agent1.findings.critical > 0 || steps.agent1.passes >= 3' }
  },
  'logic.end': {
    summary: 'Ends the run (no ports). Any path may end at its own End.',
    fields: [field('outcome', 'string', false, 'How the run ends here (absent: succeeded)', ['succeeded', 'failed'])],
    example: { outcome: 'succeeded' }
  },
  'logic.wait': {
    summary: 'Waits a number of minutes, then goes on.',
    fields: [field('minutes', 'number', true, 'Whole minutes, 1 to 10080 (a week)')],
    example: { minutes: 5 }
  },
  'action.createWorktree': {
    summary: "Makes a worktree the run's worktree from here on, on an existing branch, a new one, or a pull request's. steps.<id>.created says whether a worktree was made.",
    fields: [
      field('repositoryId', 'string', true, "The repository's id (describe_workflow_steps' project.repositories, or list_worktrees' repoId)"),
      field('source', 'string', false, 'branch (absent too): a worktree already on the branch is used as it is, a local or remote branch is checked out, and only a branch that doesn\'t exist is created; pr: the pull request\'s branch is checked out (or its worktree used) and the PR is linked to it', ['branch', 'pr']),
      field('branch', 'template', false, 'source branch: the branch\'s name, e.g. "fix/{{ ticket.id }}"; required for it. A new worktree\'s folder is the branch\'s last part (feature/eng-3150-tester → eng-3150-tester), or <repository>-<branch> when that folder exists'),
      field('pr', 'template', false, 'source pr: a pull request link, or its number once the repository has a linked PR; required for it'),
      field('server', 'string', false, 'Where a new worktree goes: home (absent too), auto (the least busy server that has every Needs label), or a worker\'s id (list_servers). A worker that is gone or offline fails the step when it runs. steps.<id>.server is the id of the server the worktree is on (home for home)'),
      field('requires', 'list of string', false, 'Needs labels: label requirements (list_servers shows each server\'s labels), e.g. ["macos", "xcode>=27"]; with server absent or home, auto places it. At most 16')
    ],
    example: { repositoryId: 'repo1', source: 'branch', branch: 'fix/{{ worktree.name }}-followup' }
  },
  'action.promote': {
    summary: "Moves the run's branch into its repository's main checkout (waiting while another run holds it); Return from primary moves it back. A run that ends returns it automatically.",
    fields: [TIMEOUT(1440, 60)],
    example: { timeoutMinutes: 30 }
  },
  'action.returnFromPrimary': {
    summary: 'Moves the branch a Promote step put in the main checkout back to its own worktree.',
    fields: [],
    example: {}
  },
  'action.startStack': {
    summary:
      "Starts the worktree's dev stack once the project has a free slot (maxRunningStacks; runs wait in line). Already up: started false. The run stops a stack it started when it ends, unless keepRunning.",
    fields: [
      field('starter', 'boolean', false, 'Restore a new stack database from the starter dataset instead of the slim one'),
      field('waitUntilRunning', 'boolean', false, 'Wait until its containers run (default true); false goes on once stack.sh up has started'),
      field('runningTimeoutMinutes', 'number', false, 'With waitUntilRunning: whole minutes, 1 to 240 (default 30), before the step fails'),
      field('timeoutMinutes', 'number', false, 'Whole minutes, 1 to 1440 (default 60), to wait for a slot before the step fails'),
      field('keepRunning', 'boolean', false, 'Leave the stack running when the run ends (it keeps its slot)')
    ],
    example: { waitUntilRunning: true, timeoutMinutes: 60 }
  },
  'action.stopStack': {
    summary: "Stops the run's worktree's dev stack (stack.sh down: its containers go, its database stays), freeing its slot. Already stopped: succeeds (wasRunning false).",
    fields: [],
    example: {}
  },
  'action.startAgent': {
    summary: 'Starts one agent session with a prompt; with wait, waits until done. Its report_finding findings are steps.<id>.findings (critical, important, minor, total: numbers; items).',
    fields: [
      field('prompt', 'template', false, 'The first message; required unless sessionTypeId is set (then the type\'s first message is used when this is empty)'),
      field('sessionTypeId', 'string', false, 'A session type id from list_session_types or project.sessionTypes'),
      field('title', 'template', false, "The session's tab title"),
      field('where', 'string', false, 'worktree (the default) or global (a Global tab)', AGENT_WHERE),
      LLM, REUSE, REUSE_PROMPT, WAIT, TIMEOUT(1440, 60)
    ],
    example: { prompt: 'Review the changes on {{ worktree.branch }} and report each problem with report_finding', title: 'Reviewer', where: 'worktree', wait: true, timeoutMinutes: 60 }
  },
  'action.startAgents': {
    summary: `Starts ${START_AGENTS_LIMITS[0]}–${START_AGENTS_LIMITS[1]} agent sessions at once; with wait, waits for all of them. steps.<id>.agents.<key> has each one's sessionId and status. Findings: steps.<id>.findings (counts, items).`,
    fields: [
      field('agents', 'list of object { key, prompt, sessionTypeId?, title?, llm? }', true, `${START_AGENTS_LIMITS[0]}–${START_AGENTS_LIMITS[1]} agents. key: a lowercase letter then lowercase letters, digits or _ (at most 24), unique; prompt is a template, required unless sessionTypeId is set`),
      field('where', 'string', false, 'worktree (the default) or global', AGENT_WHERE),
      REUSE, REUSE_PROMPT, WAIT, TIMEOUT(1440, 60)
    ],
    example: { agents: [{ key: 'security', prompt: 'Review {{ worktree.branch }} for security problems' }, { key: 'tests', prompt: 'Check the test coverage of {{ worktree.branch }}' }], wait: true }
  },
  'action.workFindings': {
    summary: 'Works through the findings earlier Start agent / Start agents steps reported, one at a time, most severe first, with one fixer session.',
    fields: [
      field('from', 'list of string', true, 'Ids of earlier Start agent or Start agents steps whose findings it works through'),
      field('severities', 'list of string', false, `Which severities (absent: ${WORK_FINDINGS_DEFAULT_SEVERITIES.join(' and ')})`, FINDING_SEVERITIES),
      field('where', 'string', true, 'new: a new fixer session; step: an earlier step\'s session (stepFrom)', WORK_FINDINGS_WHERE),
      field('stepFrom', 'string', false, 'where step: the id of the step whose session fixes them'),
      field('agent', 'string', false, 'where step on a Start agents step: the agent\'s key'),
      field('sessionTypeId', 'string', false, 'where new: the fixer\'s session type'),
      field('prompt', 'template', true, 'Sent once per finding; can read finding.* (severity, title, detail, file, line, location, agent; all text)'),
      field('title', 'template', false, "The fixer's tab title"),
      TIMEOUT(1440, 60)
    ],
    example: { from: ['agent1'], severities: [...WORK_FINDINGS_DEFAULT_SEVERITIES], where: 'new', prompt: 'Fix {{ finding.title }} ({{ finding.severity }}) at {{ finding.location }}' }
  },
  'action.closeSessions': {
    summary: 'Closes the sessions the chosen steps started in this run (all passes); a tab they only used, such as a Global tab the user opened, stays open. steps.<id>.closed counts them.',
    fields: [field('from', 'list of string', true, 'Ids of earlier Start agent, Start agents or Work through findings steps')],
    example: { from: ['agent1'] }
  },
  'action.sendPrompt': {
    summary: "Sends a prompt to the session an earlier step started.",
    fields: [
      field('from', 'string', true, 'The id of a Start agent, Start agents or Run quick button step that has run (succeeded) before this one on every path'),
      field('agent', 'string', false, 'from a Start agents step: the agent\'s key'),
      field('prompt', 'template', true, 'The message'),
      WAIT, TIMEOUT(1440, 60)
    ],
    example: { from: 'agent1', prompt: 'Now write tests for what you changed', wait: true }
  },
  'action.shell': {
    summary: "Runs a shell command in the run's worktree; steps.<id> has exitCode, stdout and stderr. A non-zero exit fails the step.",
    fields: [field('command', 'shell template', true, 'The command line'), SHELL_TIMEOUT],
    example: { command: 'npm test', timeoutMinutes: 20 }
  },
  'action.setTag': {
    summary: "Sets the worktree's status tag (one per worktree; not custom tags), or clears it.",
    fields: [field('tag', 'string or null', true, 'A tag id from project.worktreeTags, or null to clear')],
    example: { tag: null }
  },
  'action.setNote': {
    summary: "Replaces or appends to the worktree's note.",
    fields: [
      field('mode', 'string', true, 'replace or append', ['replace', 'append']),
      field('note', 'template', false, 'The text')
    ],
    example: { mode: 'append', note: 'Reviewed by {{ steps.agent1.status }} agent' }
  },
  'action.setTicket': {
    summary: 'Links a ticket to the worktree.',
    fields: [field('ticket', 'template', true, 'A ticket id or URL the project\'s ticket provider knows')],
    example: { ticket: 'ENG-42' }
  },
  'action.linkPr': {
    summary: 'Links a pull request to the worktree, and optionally watches it.',
    fields: [
      field('url', 'template', true, 'The pull request\'s URL'),
      field('watch', 'boolean', false, 'true: the server follows its checks and reviews')
    ],
    example: { url: 'https://git.example.com/acme/app/pull/12', watch: true }
  },
  'action.readTicket': {
    summary: "Reads a ticket by id or link from the project's ticket provider, now.",
    fields: [
      field(
        'ticket',
        'template',
        true,
        "A ticket id or URL the project's ticket provider knows, e.g. {{ inputs.ticket }}. Outputs (steps.<id>.*): id, url, title, description, status, statusKind, assignee, assignedToMe, labels, priority, branchName (the tracker's suggested git branch, '' if none), pullRequests (attached PRs, newest first, each { url, state: open|merged|closed|unknown }), prCount, and pr (the newest open attached PR, else the newest, else null). A ticket the provider can't see, no key, or a tracker error fails the step. Needs no worktree; to run it with no worktree, the Run by hand trigger needs Allow runs without a worktree (allowNoWorktree: true)."
      )
    ],
    example: { ticket: 'ENG-42' }
  },
  'action.setTicketStatus': {
    summary: "Sets the linked ticket's status in the ticket provider (needs a provider that can write).",
    fields: [field('status', 'string', true, `A status name exactly as the provider has it, at most ${MAX_TICKET_STATUS} characters; not a template`)],
    example: { status: 'In Review' }
  },
  'action.setTicketAssignee': {
    summary: "Sets the linked ticket's assignee in the ticket provider: me (the provider's signed-in user), nobody, or a person.",
    fields: [
      field('assignee', 'string', true, "me: the ticket provider's own signed-in user (Linear: the API key's user); nobody: unassigns; person: the person field", ['me', 'nobody', 'person']),
      field('person', 'template', false, `With assignee person: a name or email, at most ${MAX_TICKET_ASSIGNEE} characters, matched (case ignored, a leading @ dropped) against the ticket's team by email, then display name, then name. Outputs: assignee, previous (names, '' for nobody), changed`)
    ],
    example: { assignee: 'me' }
  },
  'action.commentOnPr': {
    summary: 'Posts a comment on the linked pull request (needs a PR provider that can write).',
    fields: [field('body', 'template', true, `The comment, at most ${MAX_PR_COMMENT} characters`)],
    example: { body: 'The review agent finished: {{ steps.agent1.status }}' }
  },
  'action.quickButton': {
    summary: "Runs one of the project's quick buttons: types its text into a session.",
    fields: [
      field('buttonId', 'string', true, 'A quick button id from project.quickButtons (where new or step) or project.globalQuickButtons (where global or globalTab)'),
      field('where', 'string', true, 'new: a new session in the worktree; global: a new Global tab; step: the session an earlier step started (from); globalTab: an open Global tab by title', QUICK_BUTTON_WHERE),
      field('from', 'string', false, 'where step: the earlier step\'s id'),
      field('agent', 'string', false, 'where step on a Start agents step: the agent\'s key'),
      field('tabTitle', 'template', false, 'where globalTab: the open Global tab\'s title'),
      field('inputs', 'object of template', false, "Values for the button's [placeholders], by name"),
      field('title', 'template', false, "A new session's tab title"),
      field('llm', 'object { provider, model?, effort? }', false, 'where new or global: the agent to run in the new session (absent: the project\'s default)'),
      WAIT, TIMEOUT(1440, 60)
    ],
    example: { buttonId: 'run-tests', where: 'new', wait: true }
  },
  'action.customTags': {
    summary: "Adds and removes the worktree's custom tags.",
    fields: [
      field('add', 'list of string', false, 'Custom tag ids from project.customTags'),
      field('remove', 'list of string', false, 'Custom tag ids to remove; at least one of add or remove, no id in both')
    ],
    example: { add: ['needs-review'], remove: [] }
  },
  'action.speak': {
    summary: "Reads a short text aloud in the user's Trek windows (needs a voice plugin key).",
    fields: [field('text', 'template', true, 'What to say')],
    example: { text: 'The review of {{ worktree.branch }} is done' }
  },
  'action.runWorkflow': {
    summary: "Starts another Run by hand workflow of the project; with wait, waits until it ends. status: started or queued, or with wait succeeded, failed, cancelled; a time limit fails the step (timedOut).",
    fields: [
      field('workflowId', 'string', true, 'A Run by hand workflow id from project.workflows; not this workflow, and not one already running in this chain of starts'),
      field('inputs', 'object of template, number or boolean', false, "Values for that workflow's inputs, by key: text is a template, read as the input's type when the step runs; every required input needs one"),
      field('wait', 'boolean', false, 'true: the step waits until the run it started ends (or its time limit); false or absent: it goes on at once'),
      TIMEOUT(1440, 60)
    ],
    example: { workflowId: 'review-ticket', inputs: { focus: '{{ worktree.branch }}' }, wait: true }
  },
  'decide.ask': {
    summary: 'An AI picks an option from the run\'s state; goes on by the port named after its key (yes or no in yesno mode), or low_confidence (optional) below the threshold.',
    fields: [
      field('mode', 'string', true, `choice (${DECIDE_LIMITS.choice[0]}–${DECIDE_LIMITS.choice[1]} options), yesno (ports yes and no) or score (${DECIDE_LIMITS.score[0]}–${DECIDE_LIMITS.score[1]} levels)`, ['choice', 'yesno', 'score']),
      field('question', 'template', true, 'What to decide'),
      field('options', 'list of object { key, description }', false, `choice and score: each key is a port (a lowercase letter then lowercase letters, digits or _, at most 30; not ${DECIDE_RESERVED_KEYS.join(' or ')})`),
      field('yesMeans', 'string', false, 'yesno: what yes means'),
      field('noMeans', 'string', false, 'yesno: what no means'),
      field('threshold', 'number', true, `Confidence from 0 to 1 below which it goes by low_confidence (the canvas uses ${DECIDE_DEFAULT_THRESHOLD})`),
      field('provider', 'string', true, 'auto, jev (TypeSafe AI) or agent', ['auto', 'jev', 'agent']),
      field('agent', 'string', false, 'provider agent: the agent id that answers'),
      field('state', 'list of string', true, `Paths the decider reads (e.g. "steps.agent1.findings", "pr.checks"); at most ${MAX_DECIDE_STATE}; may be empty`),
      field('context', 'template', false, 'Extra text for the decider')
    ],
    example: {
      mode: 'choice', question: 'Is {{ worktree.branch }} ready to ship?',
      options: [{ key: 'ship', description: 'No open findings and checks pass' }, { key: 'fix', description: 'Anything left to fix' }],
      threshold: DECIDE_DEFAULT_THRESHOLD, provider: 'auto', state: ['steps.agent1.findings']
    }
  },
  'decide.request': {
    summary: "Asks the user to pick an option in Trek (and on the phone); the run waits, then goes on by the option's port, or timeout.",
    fields: [
      field('question', 'template', true, 'What to ask'),
      field('options', 'list of object { key, label }', true, `${REQUEST_LIMITS[0]}–${REQUEST_LIMITS[1]} options; each key is a port (a lowercase letter then lowercase letters, digits or _, at most 30; not ${REQUEST_RESERVED_KEYS.join(' or ')}), label at most ${MAX_REQUEST_LABEL} characters`),
      field('timeoutMinutes', 'number', false, `${REQUEST_TIMEOUT_LIMITS[0]} to ${REQUEST_TIMEOUT_LIMITS[1]}: adds a timeout port taken when nobody answers in time`)
    ],
    example: { question: 'Merge {{ worktree.branch }}?', options: [{ key: 'merge', label: 'Merge it' }, { key: 'hold', label: 'Hold' }], timeoutMinutes: 1440 }
  }
}
