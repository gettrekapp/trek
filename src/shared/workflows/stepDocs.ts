// The step catalog agents read (describe_workflow_steps): what each node kind does, its config fields and an example
// config that validates. Ports, outputs and flags come from the registry (registry.ts); this file only holds the words.
// scripts/workflowStepDocs.test.mjs checks every example validates and every checked field is documented.
import type { NodeKind } from '../model/workflows.ts'
import {
  AGENT_WHERE, DECIDE_DEFAULT_THRESHOLD, FINDING_SEVERITIES, MAX_NODE_CONFIG, MAX_WORKFLOWS, MAX_WORKFLOW_EDGES, MAX_WORKFLOW_INPUTS,
  MAX_WORKFLOW_DESCRIPTION, MAX_WORKFLOW_NAME, MAX_WORKFLOW_NODES, MAX_TICKET_STATUS, DECIDE_RESERVED_KEYS, REQUEST_RESERVED_KEYS, PR_TRIGGER_EVENTS, QUICK_BUTTON_WHERE, WORK_FINDINGS_WHERE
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
  /** One sentence: what the step does */
  summary: string
  fields: NodeFieldDoc[]
  /** A config that validates in a minimal workflow (after a Start agent step `agent1` for non-triggers) */
  example: Record<string, unknown>
}

const f = (name: string, type: string, required: boolean, description: string, values?: readonly string[]): NodeFieldDoc =>
  ({ name, type, required, description, ...(values ? { values } : {}) })

const TIMEOUT = (max: number, dflt: number, waitOnly = true) =>
  f('timeoutMinutes', 'number', false, `Whole minutes, 1 to ${max} (default ${dflt}); the step fails when it ${waitOnly ? 'waits' : 'runs'} longer${waitOnly ? ' (it applies only while the step waits)' : ''}`)
const WAIT = f('wait', 'boolean', false, 'true: the step waits until the agent is done (or its timeout); false or absent: it goes on at once')
const LLM = f('llm', 'object { provider, model?, effort? }', false, "The agent to run (absent: the project's default); provider ids as list_session_types' agents use")

/** The rules every workflow follows, in words, for agents building one */
export const STEP_RULES: Record<string, string> = {
  graph:
    'A workflow is { name, description?, inputs, nodes, edges, settings }. Exactly one node is a trigger (kind trigger.*). Each node is { id, kind, config, position?, onError? }; each edge is { id?, from: { node, port }, to: { node } }. A port has at most one edge; every port must be wired except optional ones (a Decide step\'s low_confidence). Steps not reachable from the trigger are a warning. A loop back to an earlier step is allowed only when the loop has a Wait or a Request decision step in it; otherwise every step in the loop is an error.',
  ids: 'Node ids: a letter, then letters, digits or _ (at most 40), unique in the workflow; readable ones such as review1 or tests. Input keys: a lowercase letter, then letters, digits or _ (at most 40).',
  limits: `At most ${MAX_WORKFLOW_NODES} nodes, ${MAX_WORKFLOW_EDGES} edges and ${MAX_WORKFLOW_INPUTS} inputs per workflow; a node's config at most ${MAX_NODE_CONFIG} characters as JSON; at most ${MAX_WORKFLOWS} workflows per project; a workflow name is 1–${MAX_WORKFLOW_NAME} characters, its description at most ${MAX_WORKFLOW_DESCRIPTION}; an edge id is 1–80 characters.`,
  onError: 'onError on any step but a trigger or End: fail (the default: the run fails), continue (go on by the step\'s usual port; only for a step with one way out), or route (adds an error port that must be wired).',
  expressions:
    'An If condition is an expression: paths (steps.review1.status, inputs.target, worktree.branch), literals ("text", 3, true, null), lists [a, b], comparisons == != < > <= >= contains in, and && || ! with parentheses. No calls.',
  templates:
    'Text fields marked template take {{ path }} holes, paths only (no expressions): "Fix {{ ticket.title }} on {{ worktree.branch }}". A hole whose value is empty (null) in a run fails the step; a list of plain values is joined with ", ". A shell template is the same, each value quoted for the shell when the command runs.',
  scope:
    'A step can read: worktree.* (id, name, branch, path, tag, customTags, note; null on a run without a worktree), ticket.* (id, title, description, status, statusKind, assignee, assignedToMe, labels, priority) and pr.* (url, watched, number, state, mergeable, checks, failedChecks, review) of the worktree\'s linked ticket and pull request (or null), task.* (id, title, description, branch; a task trigger only), inputs.<key>, and steps.<id>.<output> for steps that ran on every path before it. trigger.* has kind, by, test and, by trigger: schedule slot; PR event, checks, comments; ticket linked from, to, byWorkflow; ticket any event and ticket { id, status, title, url }. Work through findings\' prompt also reads finding.* (severity, title, detail, file, line, location, agent; all text). A step that needs a worktree is an error where the run may have none (Run by hand with allowNoWorktree, a schedule without a worktree, an any-ticket trigger) unless a Create worktree step ran before it.',
  settings:
    'settings.concurrency: parallel (runs side by side), skip (a new run is skipped while one is going) or queue (it waits its turn). settings.decideProvider (optional): auto, jev or agent, the default for Decide steps.',
  inputs:
    'inputs: [{ key, label, type: string | number | boolean | enum, options? (an enum\'s, 1–50), required }]; label 1–80 characters; enum options 1–50 distinct, each 1–80 characters. A Run by hand workflow asks for them, run_workflow passes them by key. On any other trigger a required input is an error (an event cannot fill it): make it optional.'
}

export const STEP_DOCS: Record<NodeKind, NodeDoc> = {
  'trigger.manual': {
    summary: 'Starts a run when someone presses Run in Trek or an agent calls run_workflow.',
    fields: [f('allowNoWorktree', 'boolean', false, 'true: a run may start without a worktree (worktree.* is then null); absent or false: every run is on a worktree')],
    example: { allowNoWorktree: false }
  },
  'trigger.schedule': {
    summary: 'Starts a run on a cron schedule, at most every 5 minutes.',
    fields: [
      f('cron', 'string', true, 'Five-field cron line (minute hour day-of-month month day-of-week), e.g. "0 9 * * 1-5" for weekdays at 09:00'),
      f('timeZone', 'string', true, 'IANA time zone, e.g. "Europe/London" or "UTC"'),
      f('worktree', 'object { repoId, branch }', false, 'Run on this branch\'s worktree (repoId from list_worktrees); absent: runs have no worktree')
    ],
    example: { cron: '0 9 * * 1-5', timeZone: 'UTC' }
  },
  'trigger.pr': {
    summary: "Starts a run on a worktree when its linked pull request has one of the events picked.",
    fields: [f('events', 'list of string', true, 'One or more PR events, each once', PR_TRIGGER_EVENTS)],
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
      f('scope', 'string', false, 'linked (the default): tickets linked to worktrees; any: any ticket the provider\'s search finds, runs without a worktree', ['linked', 'any']),
      f('to', 'list of string', false, `scope linked: 1–20 status names the ticket changes to (names exactly as the ticket provider has them, each once, at most ${MAX_TICKET_STATUS} characters, no control characters; a single To equal to a single From never fires and is an error)`),
      f('from', 'list of string', false, 'scope linked: 0–20 status names it changes from (empty: any status)'),
      f('provider', 'string', false, 'scope any: the ticket provider\'s plugin id (one that can search)'),
      f('statuses', 'list of string', false, 'scope any: 1–20 status names a ticket enters'),
      f('assignedToMe', 'boolean', false, "scope any: only the user's tickets")
    ],
    example: { to: ['In Review'], from: [] }
  },
  'logic.if': {
    summary: 'Goes on by its true or false port, by a condition.',
    fields: [f('condition', 'expression', true, 'An expression (see rules.expressions) that is true or false')],
    example: { condition: 'steps.agent1.status == "done"' }
  },
  'logic.end': {
    summary: 'Ends the run (no ports). Any path may end at its own End.',
    fields: [f('outcome', 'string', false, 'How the run ends here (absent: succeeded)', ['succeeded', 'failed'])],
    example: { outcome: 'succeeded' }
  },
  'logic.wait': {
    summary: 'Waits a number of minutes, then goes on.',
    fields: [f('minutes', 'number', true, 'Whole minutes, 1 to 10080 (a week)')],
    example: { minutes: 5 }
  },
  'action.createWorktree': {
    summary: "Creates a worktree on a new branch and makes it the run's worktree from here on.",
    fields: [
      f('repositoryId', 'string', true, "The repository's id (describe_workflow_steps' project.repositories, or list_worktrees' repoId)"),
      f('branch', 'template', true, 'The new branch\'s name, e.g. "fix/{{ ticket.id }}"')
    ],
    example: { repositoryId: 'repo1', branch: 'fix/{{ worktree.name }}-followup' }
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
  'action.startAgent': {
    summary: 'Starts one agent session with a prompt (in the worktree or a Global tab); with wait, waits until it is done. Its findings (report_finding) are steps.<id>.findings.',
    fields: [
      f('prompt', 'template', false, 'The first message; required unless sessionTypeId is set (then the type\'s first message is used when this is empty)'),
      f('sessionTypeId', 'string', false, 'A session type id from list_session_types or project.sessionTypes'),
      f('title', 'template', false, "The session's tab title"),
      f('where', 'string', false, 'worktree (the default) or global (a Global tab)', AGENT_WHERE),
      LLM, WAIT, TIMEOUT(1440, 60)
    ],
    example: { prompt: 'Review the changes on {{ worktree.branch }} and report each problem with report_finding', title: 'Reviewer', where: 'worktree', wait: true, timeoutMinutes: 60 }
  },
  'action.startAgents': {
    summary: 'Starts 2–6 agent sessions at once; with wait, waits for all of them. steps.<id>.agents.<key> has each one\'s sessionId and status.',
    fields: [
      f('agents', 'list of object { key, prompt, sessionTypeId?, title?, llm? }', true, '2–6 agents. key: a lowercase letter then lowercase letters, digits or _ (at most 24), unique; prompt is a template, required unless sessionTypeId is set'),
      f('where', 'string', false, 'worktree (the default) or global', AGENT_WHERE),
      WAIT, TIMEOUT(1440, 60)
    ],
    example: { agents: [{ key: 'security', prompt: 'Review {{ worktree.branch }} for security problems' }, { key: 'tests', prompt: 'Check the test coverage of {{ worktree.branch }}' }], wait: true }
  },
  'action.workFindings': {
    summary: 'Works through the findings earlier Start agent / Start agents steps reported, one at a time, most severe first, with one fixer session.',
    fields: [
      f('from', 'list of string', true, 'Ids of earlier Start agent or Start agents steps whose findings it works through'),
      f('severities', 'list of string', false, 'Which severities (absent: critical and important)', FINDING_SEVERITIES),
      f('where', 'string', true, 'new: a new fixer session; step: an earlier step\'s session (stepFrom)', WORK_FINDINGS_WHERE),
      f('stepFrom', 'string', false, 'where step: the id of the step whose session fixes them'),
      f('agent', 'string', false, 'where step on a Start agents step: the agent\'s key'),
      f('sessionTypeId', 'string', false, 'where new: the fixer\'s session type'),
      f('prompt', 'template', true, 'Sent once per finding; can read finding.* (severity, title, detail, file, line, location, agent; all text)'),
      f('title', 'template', false, "The fixer's tab title"),
      TIMEOUT(1440, 60)
    ],
    example: { from: ['agent1'], severities: ['critical', 'important'], where: 'new', prompt: 'Fix {{ finding.title }} ({{ finding.severity }}) at {{ finding.location }}' }
  },
  'action.sendPrompt': {
    summary: "Sends a prompt to the session an earlier step started.",
    fields: [
      f('from', 'string', true, 'The id of a Start agent, Start agents or Run quick button step that has run (succeeded) before this one on every path'),
      f('agent', 'string', false, 'from a Start agents step: the agent\'s key'),
      f('prompt', 'template', true, 'The message'),
      WAIT, TIMEOUT(1440, 60)
    ],
    example: { from: 'agent1', prompt: 'Now write tests for what you changed', wait: true }
  },
  'action.shell': {
    summary: "Runs a shell command in the run's worktree; steps.<id> has exitCode, stdout and stderr. A non-zero exit fails the step.",
    fields: [f('command', 'shell template', true, 'The command line'), TIMEOUT(120, 10, false)],
    example: { command: 'npm test', timeoutMinutes: 20 }
  },
  'action.setTag': {
    summary: "Sets the worktree's workflow tag (or clears it).",
    fields: [f('tag', 'string or null', true, 'A tag id from project.worktreeTags, or null to clear')],
    example: { tag: null }
  },
  'action.setNote': {
    summary: "Replaces or appends to the worktree's note.",
    fields: [
      f('mode', 'string', true, 'replace or append', ['replace', 'append']),
      f('note', 'template', false, 'The text')
    ],
    example: { mode: 'append', note: 'Reviewed by {{ steps.agent1.status }} agent' }
  },
  'action.setTicket': {
    summary: 'Links a ticket to the worktree.',
    fields: [f('ticket', 'template', true, 'A ticket id or URL the project\'s ticket provider knows')],
    example: { ticket: 'ENG-42' }
  },
  'action.linkPr': {
    summary: 'Links a pull request to the worktree, and optionally watches it.',
    fields: [
      f('url', 'template', true, 'The pull request\'s URL'),
      f('watch', 'boolean', false, 'true: the server follows its checks and reviews')
    ],
    example: { url: 'https://github.com/acme/app/pull/12', watch: true }
  },
  'action.setTicketStatus': {
    summary: "Sets the linked ticket's status in the ticket provider (needs a provider that can write).",
    fields: [f('status', 'string', true, `A status name exactly as the provider has it, at most ${MAX_TICKET_STATUS} characters; not a template`)],
    example: { status: 'In Review' }
  },
  'action.commentOnPr': {
    summary: 'Posts a comment on the linked pull request (needs a PR provider that can write).',
    fields: [f('body', 'template', true, 'The comment, at most 10000 characters')],
    example: { body: 'The review agent finished: {{ steps.agent1.status }}' }
  },
  'action.quickButton': {
    summary: "Runs one of the project's quick buttons: types its text into a session.",
    fields: [
      f('buttonId', 'string', true, 'A quick button id from project.quickButtons (where new or step) or project.globalQuickButtons (where global or globalTab)'),
      f('where', 'string', true, 'new: a new session in the worktree; global: a new Global tab; step: the session an earlier step started (from); globalTab: an open Global tab by title', QUICK_BUTTON_WHERE),
      f('from', 'string', false, 'where step: the earlier step\'s id'),
      f('agent', 'string', false, 'where step on a Start agents step: the agent\'s key'),
      f('tabTitle', 'template', false, 'where globalTab: the open Global tab\'s title'),
      f('inputs', 'object of template', false, "Values for the button's [placeholders], by name"),
      f('title', 'template', false, "A new session's tab title"),
      f('llm', 'object { provider, model?, effort? }', false, 'where new or global: the agent to run in the new session (absent: the project\'s default)'),
      WAIT, TIMEOUT(1440, 60)
    ],
    example: { buttonId: 'run-tests', where: 'new', wait: true }
  },
  'action.customTags': {
    summary: "Adds and removes the worktree's custom tags.",
    fields: [
      f('add', 'list of string', false, 'Custom tag ids from project.customTags'),
      f('remove', 'list of string', false, 'Custom tag ids to remove; at least one of add or remove, no id in both')
    ],
    example: { add: ['needs-review'], remove: [] }
  },
  'action.speak': {
    summary: "Reads a short text aloud in the user's Trek windows (needs a voice plugin key).",
    fields: [f('text', 'template', true, 'What to say')],
    example: { text: 'The review of {{ worktree.branch }} is done' }
  },
  'decide.ask': {
    summary: 'An AI picks one of the options (or yes/no, or a score) from the run\'s state; goes on by the answer\'s port, or low_confidence (optional) below the threshold.',
    fields: [
      f('mode', 'string', true, 'choice (2–20 options), yesno (ports yes and no) or score (2–10 levels)', ['choice', 'yesno', 'score']),
      f('question', 'template', true, 'What to decide'),
      f('options', 'list of object { key, description }', false, `choice and score: each key is a port (a lowercase letter then lowercase letters, digits or _, at most 30; not ${DECIDE_RESERVED_KEYS.join(' or ')})`),
      f('yesMeans', 'string', false, 'yesno: what yes means'),
      f('noMeans', 'string', false, 'yesno: what no means'),
      f('threshold', 'number', true, `Confidence from 0 to 1 below which it goes by low_confidence (the canvas uses ${DECIDE_DEFAULT_THRESHOLD})`),
      f('provider', 'string', true, 'auto, jev (TypeSafe AI) or agent', ['auto', 'jev', 'agent']),
      f('agent', 'string', false, 'provider agent: the agent id that answers'),
      f('state', 'list of string', true, 'Paths the decider reads (e.g. "steps.agent1.findings", "pr.checks"); at most 50; may be empty'),
      f('context', 'template', false, 'Extra text for the decider')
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
      f('question', 'template', true, 'What to ask'),
      f('options', 'list of object { key, label }', true, `2–6 options; each key is a port (a lowercase letter then lowercase letters, digits or _, at most 30; not ${REQUEST_RESERVED_KEYS.join(' or ')}), label at most 60 characters`),
      f('timeoutMinutes', 'number', false, '1 to 10080: adds a timeout port taken when nobody answers in time')
    ],
    example: { question: 'Merge {{ worktree.branch }}?', options: [{ key: 'merge', label: 'Merge it' }, { key: 'hold', label: 'Hold' }], timeoutMinutes: 1440 }
  }
}
