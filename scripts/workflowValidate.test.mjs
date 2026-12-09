// scripts/workflowValidate.test.mjs — the node registry (registry.ts) and graph validation (validate.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS, portsOf, isNodeKind, decideKeys, decideOptions, requestKeys, requestOptions, isTriggerKind, prTriggerEvents, scheduleScans } from '../src/shared/workflows/registry.ts'
import { TRIGGER_KINDS, PR_TRIGGER_EVENTS, RUN_BY, WRITE_KINDS } from '../src/shared/model/workflows.ts'

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })

test('registry: every kind is defined, ports follow config and onError', () => {
  assert.equal(isNodeKind('action.shell'), true)
  assert.equal(isNodeKind('nope'), false)
  assert.deepEqual(portsOf(node('i', 'logic.if', { condition: 'true' })), ['true', 'false'])
  assert.deepEqual(portsOf(node('s', 'action.shell', { command: 'ls' }, { onError: 'route' })), ['next', 'error'])
  assert.deepEqual(portsOf(node('e', 'logic.end')), [])
  assert.deepEqual(Object.keys(NODE_DEFS['action.shell'].outputs({ command: 'x' })), ['exitCode', 'stdout', 'stderr'])
  assert.deepEqual(NODE_DEFS['action.shell'].check({}).map((p) => [p.field, p.message]), [['command', 'Command is empty']])
  assert.deepEqual(NODE_DEFS['logic.wait'].check({ minutes: 0 }).map((p) => p.message), ['Minutes must be a whole number from 1 to 10080'])
  assert.equal(NODE_DEFS['action.startAgent'].waits({ wait: false }), false)
})

const triggerMessages = (kind, config) => NODE_DEFS[kind].check(config).map((p) => `${p.field}: ${p.message}`)

test('registry: the trigger kinds (W3a): one next port, no outputs, nothing outside the run', () => {
  assert.deepEqual(Object.keys(NODE_DEFS).filter((k) => NODE_DEFS[k].group === 'trigger'), [...TRIGGER_KINDS])
  assert.deepEqual(TRIGGER_KINDS.map((k) => NODE_DEFS[k].label), ['Run by hand', 'On a schedule', 'On a PR event', 'When a task starts', "When a ticket's status changes"])
  for (const k of TRIGGER_KINDS) {
    assert.equal(isTriggerKind(k), true, k)
    assert.deepEqual(portsOf(node('t', k, {})), ['next'], k)
    assert.deepEqual(NODE_DEFS[k].outputs({}), {}, k)
    assert.deepEqual([NODE_DEFS[k].sideEffects, NODE_DEFS[k].needsWorktree, NODE_DEFS[k].waits({})], [false, false, false], k)
  }
  assert.equal(isTriggerKind('action.shell'), false)
  assert.equal(isTriggerKind('trigger.nope'), false)
  assert.deepEqual([...PR_TRIGGER_EVENTS], ['opened', 'checksFailed', 'checksPassed', 'comments', 'conflict', 'merged', 'closed', 'approved', 'changesRequested'])
  assert.deepEqual([...RUN_BY], ['user', 'mcp', 'trek', 'schedule', 'pr', 'task', 'ticket', 'automation', 'workflow'])
})

test('registry: a schedule trigger needs a cron that runs at most every 5 minutes, a time zone, and a whole pin or none', () => {
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0 9 * * 1-5', timeZone: 'Europe/Paris' }), [])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0 9 * * 1-5', timeZone: 'UTC', worktree: { repoId: 'r1', branch: 'main' } }), [])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: 'soon', timeZone: 'UTC' }), ['cron: Not a schedule: a cron expression has 5 fields: minute hour day-of-month month day-of-week'])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '* * * * *', timeZone: 'UTC' }), ['cron: Runs at most every 5 minutes'])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0 0 30 2 *', timeZone: 'UTC' }), ['cron: Never runs: no date matches it'])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0 9 * * *', timeZone: 'Mars/Base' }), ["timeZone: Mars/Base isn't a time zone"])
  assert.deepEqual(triggerMessages('trigger.schedule', {}), [
    'cron: Not a schedule: a cron expression has 5 fields: minute hour day-of-month month day-of-week',
    'timeZone: Pick a time zone'
  ])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC', worktree: { repoId: 'r1' } }), ['worktree: Pick a repository and a branch, or no worktree'])
})

test('registry: the schedule\'s scans are remembered per cron and time zone (the canvas checks on every keystroke)', () => {
  // A spring-forward squeezes 01:58 and 03:00 together in New York (2 minutes apart), not in UTC: the time zone is part of the key
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0,58 1,3 * * *', timeZone: 'UTC' }), [])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0,58 1,3 * * *', timeZone: 'America/New_York' }), ['cron: Runs at most every 5 minutes'])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '0,58 1,3 * * *', timeZone: 'UTC' }), [])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '* * * * *', timeZone: 'UTC' }), ['cron: Runs at most every 5 minutes'])
  assert.deepEqual(triggerMessages('trigger.schedule', { cron: '* * * * *', timeZone: 'Europe/Paris' }), ['cron: Runs at most every 5 minutes'])
  // The second check of one (cron, time zone) scans nothing; another time zone or cron scans again
  const before = scheduleScans.count
  const check = (cron, timeZone) => assert.deepEqual(triggerMessages('trigger.schedule', { cron, timeZone }), [])
  check('7,37 4 * * *', 'America/New_York')
  assert.equal(scheduleScans.count, before + 1, 'first check: a miss')
  check('7,37 4 * * *', 'America/New_York')
  assert.equal(scheduleScans.count, before + 1, 'same cron and time zone: a hit')
  check('7,37 4 * * *', 'Europe/Paris')
  assert.equal(scheduleScans.count, before + 2, 'another time zone: a miss')
  check('7,38 4 * * *', 'Europe/Paris')
  assert.equal(scheduleScans.count, before + 3, 'another cron: a miss')
})

test('registry: a PR trigger needs known events, each once; a task trigger needs nothing', () => {
  assert.deepEqual(triggerMessages('trigger.pr', { events: ['checksFailed', 'merged'] }), [])
  assert.deepEqual(triggerMessages('trigger.pr', { events: [] }), ['events: Pick at least one event'])
  assert.deepEqual(triggerMessages('trigger.pr', {}), ['events: Pick at least one event'])
  assert.deepEqual(triggerMessages('trigger.pr', { events: ['reopened', 'merged', 'merged'] }), ["events: reopened isn't a PR event", 'events: merged is picked twice'])
  assert.deepEqual(prTriggerEvents({ events: ['merged', 'nope', 'merged', 3, 'closed'] }), ['merged', 'closed'])
  assert.deepEqual(prTriggerEvents({}), [])
  assert.deepEqual(triggerMessages('trigger.task', {}), [])
})

test('registry (W3b): Set ticket status and Comment on PR act on the worktree, outside the run, once', () => {
  for (const [kind, label] of [['action.setTicketStatus', 'Set ticket status'], ['action.commentOnPr', 'Comment on PR']]) {
    assert.equal(isNodeKind(kind), true, kind)
    assert.equal(NODE_DEFS[kind].group, 'action', kind)
    assert.equal(NODE_DEFS[kind].label, label)
    assert.deepEqual([NODE_DEFS[kind].needsWorktree, NODE_DEFS[kind].sideEffects, NODE_DEFS[kind].waits({})], [true, true, false], kind)
    assert.deepEqual(portsOf(node('a', kind, {})), ['next'], kind)
    assert.deepEqual(portsOf(node('a', kind, {}, { onError: 'route' })), ['next', 'error'], kind)
  }
  assert.deepEqual(NODE_DEFS['action.setTicketStatus'].outputs({}), { status: { kind: 'string' }, previous: { kind: 'string' }, changed: { kind: 'boolean' } })
  assert.deepEqual(NODE_DEFS['action.commentOnPr'].outputs({}), { url: { kind: 'string' } })
  assert.deepEqual([...WRITE_KINDS], ['action.setTicketStatus', 'action.setTicketAssignee', 'action.commentOnPr'])
})

const writeMessages = (kind, config) => NODE_DEFS[kind].check(config).map((p) => `${p.field}: ${p.message}`)

test('registry (W3b): a status is a fixed name of at most 100 characters; a comment a template of at most 10000', () => {
  assert.deepEqual(writeMessages('action.setTicketStatus', { status: 'In Review' }), [])
  assert.deepEqual(writeMessages('action.setTicketStatus', { status: 'x'.repeat(100) }), [])
  assert.deepEqual(writeMessages('action.setTicketStatus', {}), ['status: Status is empty'])
  assert.deepEqual(writeMessages('action.setTicketStatus', { status: '  ' }), ['status: Status is empty'])
  assert.deepEqual(writeMessages('action.setTicketStatus', { status: 'x'.repeat(101) }), ['status: Status is longer than 100 characters'])
  assert.deepEqual(writeMessages('action.setTicketStatus', { status: '{{ inputs.s }}' }), ['status: Status is a name from the list, not a template'])
  assert.deepEqual(NODE_DEFS['action.setTicketStatus'].expressions({ status: 'In Review' }), [])
  assert.deepEqual(writeMessages('action.commentOnPr', { body: 'Moved to {{ steps.s.status }}' }), [])
  assert.deepEqual(writeMessages('action.commentOnPr', { body: '😀'.repeat(10_000) }), [], 'characters, not UTF-16 units')
  assert.deepEqual(writeMessages('action.commentOnPr', {}), ['body: Comment is empty'])
  assert.deepEqual(writeMessages('action.commentOnPr', { body: 'x'.repeat(10_001) }), ['body: Comment is longer than 10000 characters'])
  assert.deepEqual(NODE_DEFS['action.commentOnPr'].expressions({ body: 'Hi {{ pr.url }}' }), [{ field: 'body', kind: 'template', text: 'Hi {{ pr.url }}' }])
})

const decideConfig = (over = {}) => ({
  mode: 'choice',
  question: 'What kind of change is this?',
  options: [{ key: 'bug', description: 'a fix' }, { key: 'feature', description: '' }],
  state: [],
  threshold: 0.6,
  provider: 'auto',
  ...over
})
const decideMessages = (config) => NODE_DEFS['decide.ask'].check(config).map((p) => `${p.field}: ${p.message}`)

test('registry: decide.ask ports, outputs, expressions and checks', () => {
  const def = NODE_DEFS['decide.ask']
  assert.equal(isNodeKind('decide.ask'), true)
  assert.equal(def.group, 'decide')
  assert.equal(def.label, 'Decide')
  assert.equal(def.sideEffects, false)
  assert.equal(def.needsWorktree, false)
  assert.equal(def.waits(decideConfig()), false)
  // One port per option, then low_confidence, then error when routed
  assert.deepEqual(portsOf(node('d', 'decide.ask', decideConfig())), ['bug', 'feature', 'low_confidence'])
  assert.deepEqual(portsOf(node('d', 'decide.ask', decideConfig({ mode: 'yesno', options: [] }), { onError: 'route' })), ['yes', 'no', 'low_confidence', 'error'])
  assert.deepEqual(def.optionalPorts(decideConfig()), ['low_confidence'])
  // Keys and options, read leniently
  assert.deepEqual(decideKeys(decideConfig({ mode: 'score' })), ['bug', 'feature'])
  assert.deepEqual(decideKeys(decideConfig({ mode: 'yesno' })), ['yes', 'no'])
  assert.deepEqual(decideOptions({ options: [{ key: 'a' }, 'junk', null, { key: 'b', description: 'B' }] }), [{ key: 'a', description: '' }, { key: 'b', description: 'B' }])
  assert.deepEqual(decideOptions({}), [])
  // Outputs: the answer is an enum of the keys, null when an invalid answer went to low_confidence
  const outputs = def.outputs(decideConfig())
  assert.deepEqual(Object.keys(outputs), ['answer', 'confidence', 'reason', 'provider'])
  assert.deepEqual(outputs.answer, { kind: 'enum', values: ['bug', 'feature'], nullable: true })
  assert.deepEqual(outputs.provider, { kind: 'enum', values: ['jev', 'agent'] })
  assert.deepEqual(def.expressions(decideConfig({ context: 'Ticket {{ ticket.id }}' })).map((f) => [f.field, f.kind]), [['question', 'template'], ['context', 'template']])
  // Checks
  assert.deepEqual(decideMessages(decideConfig()), [])
  assert.deepEqual(decideMessages(decideConfig({ mode: 'yesno', options: [], yesMeans: 'it is ready', noMeans: '' })), [])
  assert.deepEqual(decideMessages(decideConfig({ mode: 'maybe' })), ['mode: Mode must be choice, yes/no or score'])
  assert.deepEqual(decideMessages(decideConfig({ question: '  ' })), ['question: Question is empty'])
  assert.deepEqual(decideMessages(decideConfig({ options: [{ key: 'bug', description: '' }] })), ['options: A choice needs 2 to 20 options'])
  const eleven = Array.from({ length: 11 }, (_, i) => ({ key: `level${i}`, description: '' }))
  assert.deepEqual(decideMessages(decideConfig({ mode: 'score', options: eleven })), ['options: A score needs 2 to 10 levels'])
  assert.deepEqual(decideMessages(decideConfig({ options: [{ key: 'bug', description: '' }, { key: 'bug', description: '' }] })), ['options: "bug" is used twice'])
  assert.deepEqual(decideMessages(decideConfig({ options: [{ key: 'Bug', description: '' }, { key: 'low_confidence', description: '' }, { key: '', description: '' }] })), [
    'options: "Bug" isn\'t a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 30)',
    'options: "low_confidence" is a port Decide already has: pick another key',
    'options: An option has no key'
  ])
  assert.deepEqual(decideMessages(decideConfig({ options: [{ key: '', description: '' }, { key: '', description: '' }] })), ['options: An option has no key'], 'two empty keys: only "no key"')
  assert.deepEqual(decideMessages(decideConfig({ options: [{ key: 'a', description: 3 }, { key: 'b', description: '' }] })), ['options: Each option needs a key and a description'])
  assert.deepEqual(decideMessages(decideConfig({ mode: 'yesno', options: [], yesMeans: 5 })), ['yesMeans: "Yes means" must be text'])
  assert.deepEqual(decideMessages(decideConfig({ threshold: 1.5 })), ['threshold: Confidence threshold must be a number from 0 to 1'])
  assert.deepEqual(decideMessages(decideConfig({ threshold: undefined })), ['threshold: Confidence threshold must be a number from 0 to 1'])
  assert.deepEqual(decideMessages(decideConfig({ provider: 'sometimes' })), ['provider: Provider must be auto, Jev or agent'])
  assert.deepEqual(decideMessages(decideConfig({ agent: '' })), ['agent: Agent must be an agent id'])
  assert.deepEqual(decideMessages(decideConfig({ state: ['ok', 3] })), ['state: State must be a list of properties'])
  assert.deepEqual(decideMessages(decideConfig({ state: ['ok', ''] })), ['state: A State entry is empty'])
  assert.deepEqual(decideMessages(decideConfig({ state: ['  ', ' '] })), ['state: A State entry is empty'], 'one problem for several empty entries')
  assert.deepEqual(decideMessages(decideConfig({ state: [' inputs.title', 'worktree.branch\t'] })), ['state: A State entry has spaces around it'], 'one problem for several spaced entries')
  assert.deepEqual(decideMessages(decideConfig({ state: ['', ' inputs.title'] })), ['state: A State entry is empty', 'state: A State entry has spaces around it'])
  assert.deepEqual(decideMessages(decideConfig({ context: 7 })), ['context: Context must be text'])
})

const requestConfig = (over = {}) => ({
  question: 'Ship {{ worktree.branch }}?',
  options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }],
  ...over
})
const requestMessages = (config) => NODE_DEFS['decide.request'].check(config).map((p) => `${p.field}: ${p.message}`)

test('registry: decide.request ports, outputs, expressions and checks', () => {
  const def = NODE_DEFS['decide.request']
  assert.equal(isNodeKind('decide.request'), true)
  assert.equal(def.group, 'decide')
  assert.equal(def.label, 'Request decision')
  assert.equal(def.sideEffects, false)
  assert.equal(def.needsWorktree, false)
  assert.equal(def.waits(requestConfig()), true)
  assert.equal(def.optionalPorts, undefined)
  // One port per option; timeout only with a timeout; error when routed
  assert.deepEqual(portsOf(node('r', 'decide.request', requestConfig())), ['ship', 'hold'])
  assert.deepEqual(portsOf(node('r', 'decide.request', requestConfig({ timeoutMinutes: 30 }), { onError: 'route' })), ['ship', 'hold', 'timeout', 'error'])
  // Options, read leniently
  assert.deepEqual(requestKeys(requestConfig()), ['ship', 'hold'])
  assert.deepEqual(requestOptions({ options: [{ key: 'a' }, 'junk', null, { key: 'b', label: 'B', extra: 1 }] }), [{ key: 'a', label: '' }, { key: 'b', label: 'B' }])
  assert.deepEqual(requestOptions({}), [])
  // Outputs: the key chosen (or timeout), and who chose it
  assert.deepEqual(def.outputs(requestConfig()), { answer: { kind: 'enum', values: ['ship', 'hold'] }, answeredBy: { kind: 'string' } })
  assert.deepEqual(def.outputs(requestConfig({ timeoutMinutes: 5 })).answer, { kind: 'enum', values: ['ship', 'hold', 'timeout'] })
  assert.deepEqual(def.expressions(requestConfig()).map((f) => [f.field, f.kind]), [['question', 'template']])
  // Checks
  assert.deepEqual(requestMessages(requestConfig()), [])
  assert.deepEqual(requestMessages(requestConfig({ timeoutMinutes: 10080 })), [])
  assert.deepEqual(requestMessages(requestConfig({ question: ' ' })), ['question: Question is empty'])
  assert.deepEqual(requestMessages(requestConfig({ options: [{ key: 'ship', label: 'Ship' }] })), ['options: A request needs 2 to 6 options'])
  const seven = Array.from({ length: 7 }, (_, i) => ({ key: `o${i}`, label: `O${i}` }))
  assert.deepEqual(requestMessages(requestConfig({ options: seven })), ['options: A request needs 2 to 6 options'])
  assert.deepEqual(requestMessages(requestConfig({ options: [{ key: 'a', label: 'A' }, { key: 'b' }] })), ['options: Each option needs a key and a label'])
  assert.deepEqual(requestMessages(requestConfig({ options: [{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }] })), ['options: "a" is used twice'])
  assert.deepEqual(requestMessages(requestConfig({ options: [{ key: 'Go', label: 'Go' }, { key: 'timeout', label: 'Later' }, { key: '', label: 'None' }] })), [
    'options: "Go" isn\'t a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 30)',
    'options: "timeout" is a port Request decision already has: pick another key',
    'options: An option has no key'
  ])
  assert.deepEqual(requestMessages(requestConfig({ options: [{ key: 'a', label: '  ' }, { key: 'b', label: 'x'.repeat(61) }] })), [
    'options: Option a has no label',
    "options: Option b's label is longer than 60 characters"
  ])
  // The step trims labels, so the limit measures the trimmed label
  assert.deepEqual(requestMessages(requestConfig({ options: [{ key: 'a', label: ` ${'x'.repeat(60)} ` }, { key: 'b', label: 'B' }] })), [])
  assert.deepEqual(requestMessages(requestConfig({ timeoutMinutes: 0 })), ['timeoutMinutes: Timeout must be a whole number from 1 to 10080'])
  assert.deepEqual(requestMessages(requestConfig({ timeoutMinutes: 1.5 })), ['timeoutMinutes: Timeout must be a whole number from 1 to 10080'])
})

test('registry: Decide keeps its own messages after the key checks are shared', () => {
  assert.deepEqual(decideMessages(decideConfig({ options: [{ key: 'error', description: '' }, { key: 'x', description: '' }] })), ['options: "error" is a port Decide already has: pick another key'])
})

import { validateWorkflow, scopeAt, hasErrors } from '../src/shared/workflows/validate.ts'
import { fieldOf } from '../src/shared/workflows/properties.ts'

const edge = (id, from, port, to) => ({ id, from: { node: from, port }, to: { node: to } })
const wf = (nodes, edges, inputs = []) => ({ nodes, edges, inputs })
const messages = (w) => validateWorkflow(w).map((p) => `${p.severity}:${p.nodeId ?? ''}:${p.message}`)

const good = wf(
  [node('t', 'trigger.manual'), node('sh', 'action.shell', { command: 'npm test' }), node('if', 'logic.if', { condition: 'steps.sh.exitCode == 0' }), node('tag', 'action.setTag', { tag: 'ready' }), node('end', 'logic.end')],
  [edge('e1', 't', 'next', 'sh'), edge('e2', 'sh', 'next', 'if'), edge('e3', 'if', 'true', 'tag'), edge('e4', 'if', 'false', 'end'), edge('e5', 'tag', 'next', 'end')]
)

test('validateWorkflow: a good graph has no problems', () => {
  assert.deepEqual(messages(good), [])
  assert.equal(hasErrors([]), false)
})

test('validateWorkflow: trigger, edges and ports', () => {
  assert.deepEqual(messages(wf([node('end', 'logic.end')], [])), ['error::no trigger: add Run by hand', 'warning:end:not reachable from the trigger'])
  const w = structuredClone(good)
  w.edges = w.edges.filter((e) => e.id !== 'e4')
  w.edges.push(edge('e6', 'sh', 'next', 'end'), edge('e7', 'if', 'maybe', 'end'))
  assert.deepEqual(messages(w), [
    'error:sh:port next has two connections',
    'error:if:if has no port maybe',
    'error:if:false isn\'t connected: connect it to the next step or to End'
  ])
})

test('validateWorkflow: loops need a Wait', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }), node('if', 'logic.if', { condition: 'steps.a.exitCode == 0' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'a'), edge('e2', 'a', 'next', 'if'), edge('e3', 'if', 'true', 'end'), edge('e4', 'if', 'false', 'a')]
  )
  assert.deepEqual(messages(w), ['error:a:this loop has no Wait in it', 'error:if:this loop has no Wait in it'])
  w.nodes.push(node('w', 'logic.wait', { minutes: 5 }))
  w.edges = w.edges.filter((e) => e.id !== 'e4').concat(edge('e4', 'if', 'false', 'w'), edge('e5', 'w', 'next', 'a'))
  assert.deepEqual(messages(w), [])
})

test('validateWorkflow: a loop through a Request decision needs no Wait (a person answers it)', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }), node('r', 'decide.request', requestConfig()), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'a'), edge('e2', 'a', 'next', 'r'), edge('e3', 'r', 'ship', 'end'), edge('e4', 'r', 'hold', 'a')]
  )
  assert.deepEqual(messages(w), [])
})

test('validateWorkflow: scope is what every path in guarantees', () => {
  const w = wf(
    [node('t', 'trigger.manual', { allowNoWorktree: true }), node('if', 'logic.if', { condition: 'inputs.deep' }), node('sh', 'action.shell', { command: 'x' }), node('mk', 'action.createWorktree', { repositoryId: 'r1', branch: 'wf/{{ inputs.name }}' }), node('note', 'action.setNote', { note: '{{ steps.sh.stdout }}', mode: 'append' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'if'), edge('e2', 'if', 'true', 'mk'), edge('e3', 'mk', 'next', 'sh'), edge('e4', 'if', 'false', 'note'), edge('e5', 'sh', 'next', 'note'), edge('e6', 'note', 'next', 'end')],
    [{ key: 'deep', label: 'Deep', type: 'boolean', required: true }, { key: 'name', label: 'Name', type: 'string', required: true }]
  )
  assert.deepEqual(messages(w), [
    'error:note:unknown property steps.sh',
    'error:note:needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it'
  ])
  assert.ok(fieldOf(fieldOf(scopeAt(w, 'sh'), 'steps'), 'mk'))
  assert.equal(fieldOf(scopeAt(w, 'sh'), 'worktree').nullable, undefined, 'Create worktree ran on every path to sh')
  assert.equal(fieldOf(scopeAt(w, 'note'), 'worktree').nullable, true)
})

test('validateWorkflow: Send prompt needs its Start agent before it', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('p', 'action.sendPrompt', { from: 'ag', prompt: 'again', wait: false }), node('ag', 'action.startAgent', { prompt: 'go', wait: true }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'p'), edge('e2', 'p', 'next', 'ag'), edge('e3', 'ag', 'next', 'end')]
  )
  assert.deepEqual(messages(w), ['error:p:Send prompt needs that Start agent, Start agents or Run quick button step to run before it on every path'])
})

test('validateWorkflow (W3b): a later step reads Set ticket status\'s outputs; both writes need a worktree; the body is checked', () => {
  const nodes = (body, trigger = {}) => [
    node('t', 'trigger.manual', trigger), node('status1', 'action.setTicketStatus', { status: 'In Review' }), node('comment1', 'action.commentOnPr', { body }), node('end', 'logic.end')
  ]
  const edges = [edge('e1', 't', 'next', 'status1'), edge('e2', 'status1', 'next', 'comment1'), edge('e3', 'comment1', 'next', 'end')]
  assert.deepEqual(messages(wf(nodes('Moved to {{ steps.status1.status }} (was {{ steps.status1.previous }}, changed {{ steps.status1.changed }})'), edges)), [])
  assert.deepEqual(messages(wf(nodes('{{ steps.status1.nope }}'), edges)), ['error:comment1:unknown property steps.status1.nope'])
  assert.deepEqual(messages(wf(nodes('Hi', { allowNoWorktree: true }), edges)), [
    'error:status1:needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it',
    'error:comment1:needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it'
  ])
  const status1 = fieldOf(fieldOf(scopeAt(wf(nodes('x'), edges), 'comment1'), 'steps'), 'status1')
  assert.deepEqual(status1.fields, { status: { kind: 'string' }, previous: { kind: 'string' }, changed: { kind: 'boolean' }, error: { kind: 'string', nullable: true }, passes: { kind: 'number' } })
})

const note = (id) => node(id, 'action.setNote', { note: '{{ steps.sh.error }}', mode: 'replace' })
const shellThen = (onError, rest, restEdges) =>
  wf([node('t', 'trigger.manual'), node('sh', 'action.shell', { command: 'x' }, { onError }), ...rest], [edge('e1', 't', 'next', 'sh'), ...restEdges])

test('scope: every step has error; continue and error edges make outputs nullable', () => {
  const w = shellThen('continue', [note('n'), node('end', 'logic.end')], [edge('e2', 'sh', 'next', 'n'), edge('e3', 'n', 'next', 'end')])
  assert.deepEqual(messages(w), [])
  assert.equal(fieldOf(fieldOf(fieldOf(scopeAt(w, 'n'), 'steps'), 'sh'), 'stdout').nullable, true)
  const f = shellThen(undefined, [note('n'), node('end', 'logic.end')], [edge('e2', 'sh', 'next', 'n'), edge('e3', 'n', 'next', 'end')])
  assert.equal(fieldOf(fieldOf(fieldOf(scopeAt(f, 'n'), 'steps'), 'sh'), 'stdout').nullable, undefined)
  assert.equal(fieldOf(fieldOf(fieldOf(scopeAt(f, 'n'), 'steps'), 'sh'), 'error').nullable, true)
})

test('scope: a routed Create worktree does not guarantee a worktree', () => {
  const w = wf(
    [node('t', 'trigger.manual', { allowNoWorktree: true }), node('mk', 'action.createWorktree', { repositoryId: 'r', branch: 'b' }, { onError: 'route' }), node('n', 'action.setNote', { note: '{{ steps.mk.error }}', mode: 'replace' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'mk'), edge('e2', 'mk', 'next', 'end'), edge('e3', 'mk', 'error', 'n'), edge('e4', 'n', 'next', 'end')]
  )
  assert.deepEqual(messages(w), ['error:n:needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it'])
})

test('Send prompt: a routed Start agent is not guaranteed', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go', wait: false }, { onError: 'route' }), node('p', 'action.sendPrompt', { from: 'ag', prompt: '{{ steps.ag.error }}', wait: false }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'ag'), edge('e2', 'ag', 'next', 'end'), edge('e3', 'ag', 'error', 'p'), edge('e4', 'p', 'next', 'end')]
  )
  assert.deepEqual(messages(w), ['error:p:Send prompt needs that Start agent, Start agents or Run quick button step to run before it on every path'])
})

test('validateWorkflow: error port, stray nodes, odd drafts', () => {
  const w = shellThen('route', [node('end', 'logic.end')], [edge('e2', 'sh', 'next', 'end')])
  assert.deepEqual(messages(w), ["error:sh:error isn't connected: connect it to the next step or to End"])
  w.edges.push(edge('e3', 'sh', 'error', 'end'))
  assert.deepEqual(messages(w), [])

  const stray = structuredClone(good)
  stray.nodes.push(node('x', 'action.shell', { command: 'y' }))
  stray.edges.push(edge('e9', 'x', 'next', 'end'))
  assert.deepEqual(messages(stray), ['warning:x:not reachable from the trigger'])
  assert.ok(fieldOf(fieldOf(scopeAt(stray, 'end'), 'steps'), 'sh'))

  const loop = wf(
    [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }), node('if', 'logic.if', { condition: 'steps.a.exitCode == 0' }), node('w', 'logic.wait', { minutes: 1 }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'a'), edge('e2', 'a', 'next', 'if'), edge('e3', 'if', 'true', 'end'), edge('e4', 'if', 'false', 'w'), edge('e5', 'w', 'next', 'a')]
  )
  assert.deepEqual(messages(loop), [])
  assert.equal(fieldOf(fieldOf(scopeAt(loop, 'a'), 'steps'), 'a'), undefined)
  assert.ok(fieldOf(fieldOf(scopeAt(loop, 'if'), 'steps'), 'a'))

})

test('validateWorkflow: edge messages, empty from, config-less nodes', () => {
  const msgs = (nodes, edges) => validateWorkflow(wf(nodes, edges)).map((p) => p.message)
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('t2', 'trigger.manual')], []), ["next isn't connected: connect it to the next step or to End", 'only one trigger per workflow'])
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('end', 'logic.end')], [edge('e1', 't', 'next', 'end'), edge('e2', 'end', 'next', 'gone')]), ['connection to a step that is gone'])
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('b', 'bogus')], [edge('e1', 't', 'next', 'b')]), ['connection to an unknown step', "next isn't connected: connect it to the next step or to End", 'unknown step kind bogus'])
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('s', 'action.shell', { command: 'x' })], [edge('e1', 't', 'next', 's'), edge('e2', 's', 'next', 't')]), ['nothing can lead into the trigger', "next isn't connected: connect it to the next step or to End"])
  const p = wf([node('t', 'trigger.manual'), node('p', 'action.sendPrompt', { from: '', prompt: 'x', wait: false }), node('end', 'logic.end')], [edge('e1', 't', 'next', 'p'), edge('e2', 'p', 'next', 'end')])
  assert.deepEqual(validateWorkflow(p).map((x) => x.message), ['Session is empty'])
  const bad = wf([node('t', 'trigger.manual'), { id: 'x', kind: 'action.shell', position: { x: 0, y: 0 } }], [edge('e1', 't', 'next', 'x')])
  assert.doesNotThrow(() => validateWorkflow(bad))
  assert.doesNotThrow(() => scopeAt(bad, 'x'))
})

test('validateWorkflow: a single-quoted hole in a shell command is a problem on command', () => {
  const w = wf([node('t', 'trigger.manual'), node('s', 'action.shell', { command: "echo '{{ worktree.branch }}'" }), node('end', 'logic.end')], [edge('e1', 't', 'next', 's'), edge('e2', 's', 'next', 'end')])
  const found = validateWorkflow(w).filter((p) => p.field === 'command')
  assert.equal(found.length, 1)
  assert.match(found[0].message, /is inside '…' quotes/)
})

test('validateWorkflow: continue on error needs a step with one way out', () => {
  const w = structuredClone(good)
  w.nodes.find((n) => n.id === 'if').onError = 'continue'
  assert.deepEqual(validateWorkflow(w).map((p) => [p.severity, p.nodeId, p.field, p.message]), [
    ['error', 'if', 'onError', '"continue on error" needs a step with one way out: use route instead']
  ])
  w.nodes.find((n) => n.id === 'sh').onError = 'continue'
  w.nodes.find((n) => n.id === 'if').onError = undefined
  assert.deepEqual(messages(w), [])
})

test('onError on the trigger is a warning: it is ignored', () => {
  for (const onError of ['fail', 'continue', 'route']) {
    const w = wf([node('t', 'trigger.manual', {}, { onError }), node('end', 'logic.end')], [edge('e1', 't', 'next', 'end')])
    assert.deepEqual(validateWorkflow(w).map((p) => [p.severity, p.nodeId, p.field, p.message]), [['warning', 't', 'onError', 'a trigger has no error handling: onError is ignored']], onError)
  }
})

import { decideProblems, resolveDecideProvider } from '../src/shared/workflows/validate.ts'
import { typeAt } from '../src/shared/workflows/properties.ts'

const decideWf = (config = decideConfig(), edges) =>
  wf(
    [node('t', 'trigger.manual'), node('d', 'decide.ask', config), node('end', 'logic.end')],
    edges ?? [edge('e1', 't', 'next', 'd'), edge('e2', 'd', 'bug', 'end'), edge('e3', 'd', 'feature', 'end')]
  )

test('validateWorkflow: Decide may leave low_confidence unconnected, not its answers', () => {
  assert.deepEqual(messages(decideWf()), [])
  assert.deepEqual(messages(decideWf(decideConfig(), [edge('e1', 't', 'next', 'd'), edge('e2', 'd', 'bug', 'end')])), [
    "error:d:feature isn't connected: connect it to the next step or to End"
  ])
  const wired = [edge('e1', 't', 'next', 'd'), edge('e2', 'd', 'bug', 'end'), edge('e3', 'd', 'feature', 'end'), edge('e4', 'd', 'low_confidence', 'end')]
  assert.deepEqual(messages(decideWf(decideConfig(), wired)), [])
  // continue on error needs one way out: Decide has several
  const w = decideWf()
  w.nodes[1].onError = 'continue'
  assert.deepEqual(messages(w), ['error:d:"continue on error" needs a step with one way out: use route instead'])
})

test('validateWorkflow: Decide State paths must be readable there', () => {
  const w = decideWf(decideConfig({ state: ['worktree.branch', 'inputs.title', 'steps.nope.stdout', 'ticket'] }))
  w.inputs = [{ key: 'title', label: 'Title', type: 'string', required: true }]
  assert.deepEqual(validateWorkflow(w).map((p) => `${p.nodeId}:${p.field}:${p.message}`), ["d:state:steps.nope.stdout isn't available here"])
})

test('validateWorkflow: a State path to a step after the Decide, or on only one branch before it, is refused', () => {
  const later = wf(
    [node('t', 'trigger.manual'), node('d', 'decide.ask', decideConfig({ state: ['steps.sh.stdout'] })), node('sh', 'action.shell', { command: 'ls' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'd'), edge('e2', 'd', 'bug', 'sh'), edge('e3', 'd', 'feature', 'end'), edge('e4', 'sh', 'next', 'end')]
  )
  assert.deepEqual(validateWorkflow(later).map((p) => `${p.nodeId}:${p.field}:${p.message}`), ["d:state:steps.sh.stdout isn't available here"])
  const branch = wf(
    [
      node('t', 'trigger.manual'), node('if', 'logic.if', { condition: 'true' }), node('sh', 'action.shell', { command: 'ls' }),
      node('d', 'decide.ask', decideConfig({ state: ['steps.sh.stdout'] })), node('end', 'logic.end')
    ],
    [
      edge('e1', 't', 'next', 'if'), edge('e2', 'if', 'true', 'sh'), edge('e3', 'if', 'false', 'd'), edge('e4', 'sh', 'next', 'd'),
      edge('e5', 'd', 'bug', 'end'), edge('e6', 'd', 'feature', 'end')
    ]
  )
  assert.deepEqual(validateWorkflow(branch).map((p) => `${p.nodeId}:${p.field}:${p.message}`), ["d:state:steps.sh.stdout isn't available here"])
  const empty = decideWf(decideConfig({ state: ['worktree.branch', ' '] }))
  assert.deepEqual(validateWorkflow(empty).map((p) => `${p.nodeId}:${p.field}:${p.message}`), ['d:state:A State entry is empty'], "no \" isn't available here\"")
  const spaced = decideWf(decideConfig({ state: [' worktree.branch', 'inputs.nope '] }))
  assert.deepEqual(validateWorkflow(spaced).map((p) => `${p.nodeId}:${p.field}:${p.message}`), ['d:state:A State entry has spaces around it'], 'no path with a hidden space')
})

test('scope: a later step reads the Decide answer as an enum of its keys', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('d', 'decide.ask', decideConfig()), node('if', 'logic.if', { condition: 'steps.d.answer == "bug"' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'd'), edge('e2', 'd', 'bug', 'if'), edge('e3', 'd', 'feature', 'if'), edge('e4', 'if', 'true', 'end'), edge('e5', 'if', 'false', 'end')]
  )
  assert.deepEqual(messages(w), [])
  assert.deepEqual(typeAt(scopeAt(w, 'if'), ['steps', 'd', 'answer']).type, { kind: 'enum', values: ['bug', 'feature'], nullable: true }, 'null when a bad answer went to low_confidence')
  assert.deepEqual(typeAt(scopeAt(w, 'if'), ['steps', 'd', 'confidence']).type, { kind: 'number' })
})

const jevOn = { jev: true, agents: ['claude'], defaultAgent: 'claude' }
const jevOff = { jev: false, agents: ['claude'], defaultAgent: 'claude' }

test('resolveDecideProvider: Auto is Jev with a key, else the agent; the agent defaults to the project default, then Claude', () => {
  assert.deepEqual(resolveDecideProvider(decideConfig(), jevOn), { provider: 'jev', agent: 'claude' })
  assert.deepEqual(resolveDecideProvider(decideConfig(), jevOff), { provider: 'agent', agent: 'claude' })
  assert.deepEqual(resolveDecideProvider(decideConfig({ provider: 'jev' }), jevOff), { provider: 'jev', agent: null })
  assert.deepEqual(resolveDecideProvider(decideConfig({ provider: 'agent', agent: 'codex' }), jevOn), { provider: 'agent', agent: 'codex' })
  assert.deepEqual(resolveDecideProvider(decideConfig({ provider: 'agent' }), { jev: false, agents: [], defaultAgent: null }), { provider: 'agent', agent: 'claude' })
  assert.deepEqual(resolveDecideProvider(decideConfig({ provider: 'nonsense' }), jevOn), { provider: 'jev', agent: 'claude' }, 'an unknown provider reads as auto')
})

test('decideProblems: Jev without a key, an agent that cannot answer', () => {
  assert.deepEqual(decideProblems(decideWf(), jevOn), [])
  assert.deepEqual(decideProblems(decideWf(), jevOff), [])
  assert.deepEqual(decideProblems(decideWf(decideConfig({ provider: 'jev' })), jevOff), [
    { severity: 'warning', nodeId: 'd', field: 'provider', message: 'Jev needs a TypeSafe key (Settings → Plugins → TypeSafe)' }
  ])
  assert.deepEqual(decideProblems(decideWf(decideConfig({ provider: 'agent', agent: 'codex' })), jevOn), [
    { severity: 'error', nodeId: 'd', field: 'agent', message: "codex can't answer decisions: pick an agent that can, or use Jev" }
  ])
  assert.deepEqual(decideProblems(decideWf(decideConfig({ agent: 'codex' })), jevOff), [
    { severity: 'error', nodeId: 'd', field: 'agent', message: "codex can't answer decisions: pick an agent that can, or add a TypeSafe key for Jev (Settings → Plugins → TypeSafe)" }
  ])
  assert.deepEqual(decideProblems(decideWf(decideConfig({ agent: 'codex' })), jevOn), [
    { severity: 'warning', nodeId: 'd', field: 'agent', message: "if Jev fails, codex can't answer instead" }
  ])
  assert.deepEqual(decideProblems(decideWf(decideConfig({ provider: 'agent' })), { jev: true, agents: [], defaultAgent: null }), [
    { severity: 'error', nodeId: 'd', field: 'agent', message: "claude can't answer decisions on this server: use Jev" }
  ], 'no "pick an agent" when no other agent can answer')
  assert.deepEqual(decideProblems(decideWf(decideConfig({ provider: 'agent', agent: 'codex' })), { jev: false, agents: [], defaultAgent: null }), [
    { severity: 'error', nodeId: 'd', field: 'agent', message: "codex can't answer decisions on this server: add a TypeSafe key for Jev (Settings → Plugins → TypeSafe)" }
  ], 'no "pick an agent" when no agent can answer')
  assert.deepEqual(decideProblems(decideWf(decideConfig({ provider: 'agent' })), { jev: false, agents: [], defaultAgent: null }), [
    { severity: 'error', nodeId: 'd', field: 'agent', message: "claude can't answer decisions on this server: add a TypeSafe key for Jev (Settings → Plugins → TypeSafe)" }
  ], 'no "use Jev" without a key')
  assert.deepEqual(decideProblems(good, jevOff), [], 'no Decide steps, no problems')
})

import { checkTestTrigger, sampleTrigger } from '../src/shared/workflows/validate.ts'
import { triggerNeedsWorktree } from '../src/shared/workflows/registry.ts'

const SCHEDULE = { cron: '0 9 * * 1-5', timeZone: 'UTC' }
/** trigger → steps → End, one next edge each */
const chain = (trigger, steps = [], inputs = []) => {
  const ids = [trigger.id, ...steps.map((s) => s.id), 'end']
  return wf([trigger, ...steps, node('end', 'logic.end')], ids.slice(0, -1).map((id, i) => edge(`c${i}`, id, 'next', ids[i + 1])), inputs)
}

test('scope per trigger kind (W3a): trigger.* typed per kind; task.* only under a task trigger', () => {
  const at = (trigger) => scopeAt(chain(trigger), 'end')
  const manual = at(node('t', 'trigger.manual'))
  assert.deepEqual(Object.keys(fieldOf(manual, 'trigger').fields), ['kind', 'by', 'test'])
  assert.deepEqual(fieldOf(fieldOf(manual, 'trigger'), 'kind'), { kind: 'enum', values: ['manual'] })
  assert.deepEqual(fieldOf(fieldOf(manual, 'trigger'), 'by'), { kind: 'enum', values: ['user', 'mcp', 'trek', 'schedule', 'pr', 'task', 'ticket', 'automation', 'workflow'] })
  assert.deepEqual(fieldOf(fieldOf(manual, 'trigger'), 'test'), { kind: 'boolean' })
  const schedule = at(node('t', 'trigger.schedule', SCHEDULE))
  assert.deepEqual(fieldOf(fieldOf(schedule, 'trigger'), 'kind'), { kind: 'enum', values: ['schedule'] })
  assert.deepEqual(fieldOf(fieldOf(schedule, 'trigger'), 'slot'), { kind: 'datetime' })
  const pr = at(node('t', 'trigger.pr', { events: ['merged'] }))
  assert.deepEqual(Object.keys(fieldOf(pr, 'trigger').fields), ['kind', 'by', 'test', 'event', 'checks', 'comments'])
  assert.deepEqual(fieldOf(fieldOf(pr, 'trigger'), 'event'), { kind: 'enum', values: ['opened', 'checksFailed', 'checksPassed', 'comments', 'conflict', 'merged', 'closed', 'approved', 'changesRequested'] })
  assert.deepEqual(fieldOf(fieldOf(pr, 'trigger'), 'checks'), { kind: 'list', of: { kind: 'string' } })
  assert.deepEqual(fieldOf(fieldOf(pr, 'trigger'), 'comments'), { kind: 'number' })
  const task = at(node('t', 'trigger.task'))
  assert.deepEqual(fieldOf(task, 'task'), { kind: 'object', fields: { id: { kind: 'string' }, title: { kind: 'string' }, description: { kind: 'string' }, branch: { kind: 'string' } } })
  for (const s of [manual, schedule, pr]) assert.equal(fieldOf(s, 'task'), undefined)
})

test('validateWorkflow: task.* reads only under a task trigger, a trigger field only under its kind', () => {
  const note = (text) => node('n', 'action.setNote', { note: text, mode: 'replace' })
  assert.deepEqual(messages(chain(node('t', 'trigger.task'), [note('{{ task.title }} on {{ task.branch }}')])), [])
  assert.deepEqual(messages(chain(node('t', 'trigger.pr', { events: ['merged'] }), [note('{{ task.title }}')])), ['error:n:unknown property task'])
  assert.deepEqual(messages(chain(node('t', 'trigger.pr', { events: ['checksFailed'] }), [note('{{ trigger.event }} {{ trigger.comments }} {{ pr.url }}')])), [])
  assert.deepEqual(messages(chain(node('t', 'trigger.manual'), [note('{{ trigger.slot }}')])), ['error:n:unknown property trigger.slot'])
})

test('validateWorkflow: a schedule has a worktree only when it pins one; PR and task triggers always do', () => {
  const shell = node('sh', 'action.shell', { command: 'make' })
  const pinned = { ...SCHEDULE, worktree: { repoId: 'r1', branch: 'main' } }
  assert.deepEqual(messages(chain(node('t', 'trigger.schedule', SCHEDULE), [shell])), ['error:sh:needs a worktree: pin one on the schedule or add Create worktree before it'])
  assert.deepEqual(messages(chain(node('t', 'trigger.schedule', pinned), [shell])), [])
  assert.deepEqual(messages(chain(node('t', 'trigger.pr', { events: ['merged'] }), [shell])), [])
  assert.deepEqual(messages(chain(node('t', 'trigger.task'), [shell])), [])
  assert.deepEqual(
    [node('t', 'trigger.manual'), node('t', 'trigger.manual', { allowNoWorktree: true }), node('t', 'trigger.schedule', SCHEDULE), node('t', 'trigger.schedule', pinned), node('t', 'trigger.pr', { events: ['merged'] }), node('t', 'trigger.task')].map(triggerNeedsWorktree),
    [true, false, false, true, true, true]
  )
})

test('validateWorkflow: an event trigger may not have required inputs (an event fills none)', () => {
  const inputs = [
    { key: 'env', label: 'Env', type: 'enum', options: ['dev', 'prod'], required: true },
    { key: 'why', label: 'Why', type: 'string', required: false }
  ]
  assert.deepEqual(validateWorkflow(chain(node('t', 'trigger.pr', { events: ['merged'] }), [], inputs)).map((p) => [p.nodeId, p.field, p.message]), [['t', 'inputs', "An event can't fill Env: make it optional"]])
  assert.deepEqual(messages(chain(node('t', 'trigger.manual'), [], inputs)), [], 'a hand run asks for them')
  assert.deepEqual(messages(chain(node('t', 'trigger.task'), [], inputs.map((i) => ({ ...i, required: false })))), [])
})

test("checkTestTrigger: a test event's fields, per trigger kind", () => {
  const manual = node('t', 'trigger.manual')
  const schedule = node('t', 'trigger.schedule', SCHEDULE)
  const pr = node('t', 'trigger.pr', { events: ['checksFailed', 'comments'] })
  const task = node('t', 'trigger.task')
  const no = (problem) => ({ ok: false, problem })
  assert.deepEqual(checkTestTrigger(manual, undefined), { ok: true, trigger: { kind: 'manual', test: false } })
  assert.deepEqual(checkTestTrigger(manual, {}), { ok: true, trigger: { kind: 'manual', test: false } })
  assert.deepEqual(checkTestTrigger(manual, { slot: 1 }), no('no test event field named slot'))
  assert.deepEqual(checkTestTrigger(schedule, { slot: 1234 }), { ok: true, trigger: { kind: 'schedule', test: true, slot: 1234 } })
  assert.deepEqual(checkTestTrigger(schedule, {}), no('slot must be a date and time (milliseconds since 1970)'))
  assert.deepEqual(checkTestTrigger(schedule, { slot: 1.5 }), no('slot must be a date and time (milliseconds since 1970)'))
  assert.deepEqual(checkTestTrigger(schedule, 'now'), no('the test event must be an object'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', comments: 2 }), { ok: true, trigger: { kind: 'pr', test: true, event: 'comments', checks: [], comments: 2 } })
  assert.deepEqual(checkTestTrigger(pr, { event: 'checksFailed', checks: ['build', 'lint'] }), { ok: true, trigger: { kind: 'pr', test: true, event: 'checksFailed', checks: ['build', 'lint'], comments: 0 } })
  assert.deepEqual(checkTestTrigger(pr, { event: 'merged' }), no("event must be one of this trigger's events: checksFailed, comments"))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', slot: 5 }), no('no test event field named slot'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', comments: -1 }), no('comments must be a whole number from 1'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', comments: 0 }), no('comments must be a whole number from 1'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments' }), { ok: true, trigger: { kind: 'pr', test: true, event: 'comments', checks: [], comments: 1 } }, 'absent comments: 1 for a comments event')
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', comments: 1.5 }), no('comments must be a whole number'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'checksFailed', checks: 'build' }), no('checks must be a list of at most 10 check names'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'checksFailed', checks: Array(11).fill('x') }), no('checks must be a list of at most 10 check names'))
  const t = { id: 'k1', title: 'Fix it', description: '', branch: 'task/fix-it' }
  assert.deepEqual(checkTestTrigger(task, { task: t }), { ok: true, trigger: { kind: 'task', test: true, task: t } })
  assert.deepEqual(checkTestTrigger(task, { task: { ...t, extra: 1 } }), no('no test event field named task.extra'))
  assert.deepEqual(checkTestTrigger(task, { task: { ...t, constructor: 1 } }), no('no test event field named task.constructor'))
  assert.deepEqual(checkTestTrigger(task, { task: { ...t, title: 3 } }), no('task.title must be text of at most 200 characters'))
  assert.deepEqual(checkTestTrigger(task, {}), no('task must be { id, title, description, branch }'))
  assert.deepEqual(checkTestTrigger(node('x', 'action.shell', { command: 'x' }), {}), no("action.shell isn't a trigger"))
})

test("sampleTrigger: the Run dialog's prefill, which checkTestTrigger takes", () => {
  const schedule = node('t', 'trigger.schedule', SCHEDULE)
  const failed = node('t', 'trigger.pr', { events: ['checksFailed'] })
  const comments = node('t', 'trigger.pr', { events: ['comments', 'merged'] })
  const task = node('t', 'trigger.task')
  const manual = node('t', 'trigger.manual')
  assert.deepEqual(sampleTrigger(schedule, 77, null), { slot: 77 })
  assert.deepEqual(sampleTrigger(failed, 0, null), { event: 'checksFailed', checks: ['build'], comments: 0 })
  assert.deepEqual(sampleTrigger(comments, 0, null), { event: 'comments', checks: [], comments: 1 })
  assert.deepEqual(sampleTrigger(task, 0, 'feature/x'), { task: { id: 'sample', title: 'Sample task', description: '', branch: 'feature/x' } })
  assert.equal(sampleTrigger(task, 0, null).task.branch, '')
  assert.deepEqual(sampleTrigger(manual, 0, null), {})
  for (const t of [schedule, failed, comments, task, manual]) assert.equal(checkTestTrigger(t, sampleTrigger(t, 5, 'b')).ok, true, t.kind)
})

test('checkTestTrigger: a test event is shaped like a real one', () => {
  const no = (problem) => ({ ok: false, problem })
  const pr = node('t', 'trigger.pr', { events: ['checksFailed', 'comments', 'merged'] })
  const schedule = node('t', 'trigger.schedule', SCHEDULE)
  // A field that is there with the wrong type is refused, not read as absent
  assert.deepEqual(checkTestTrigger(pr, { event: 'checksFailed', checks: null }), no('checks must be a list of at most 10 check names'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'merged', comments: null }), no('comments must be a whole number'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', comments: null }), no('comments must be a whole number'))
  // A slot a Date can hold
  assert.deepEqual(checkTestTrigger(schedule, { slot: 8.64e15 }), { ok: true, trigger: { kind: 'schedule', test: true, slot: 8.64e15 } })
  assert.deepEqual(checkTestTrigger(schedule, { slot: 8.64e15 + 1 }), no('slot must be a date and time (milliseconds since 1970)'))
  // Check names as a real poll gives them: no control or formatting characters
  for (const name of ['a\nb', 'tab\there', 'bell\x07', 'rtl\u202eoverride', 'zero\u200bwidth', 'line\u2028sep']) {
    assert.deepEqual(checkTestTrigger(pr, { event: 'checksFailed', checks: ['build', name] }), no("a check name can't have control characters"), JSON.stringify(name))
  }
  // checks only with checksFailed; comments only with comments (and then at least 1)
  assert.deepEqual(checkTestTrigger(pr, { event: 'merged', checks: ['build'] }), no('checks only go with the checksFailed event'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'comments', checks: ['build'], comments: 1 }), no('checks only go with the checksFailed event'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'merged', comments: 4 }), no('comments only go with the comments event'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'checksFailed', checks: ['build'], comments: 1 }), no('comments only go with the comments event'))
  assert.deepEqual(checkTestTrigger(node('t', 'trigger.pr', { events: [] }), { event: 'merged' }), no('this trigger has no events: pick at least one'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'merged', checks: [], comments: 0 }), { ok: true, trigger: { kind: 'pr', test: true, event: 'merged', checks: [], comments: 0 } })
})

test('PR triggers (W3b): approved and changes requested are events; their test events have no checks and no comments', () => {
  const no = (problem) => ({ ok: false, problem })
  assert.deepEqual(NODE_DEFS['trigger.pr'].check({ events: ['approved', 'changesRequested', 'merged'] }), [])
  const pr = node('t', 'trigger.pr', { events: ['approved', 'changesRequested'] })
  assert.deepEqual(prTriggerEvents(pr.config), ['approved', 'changesRequested'])
  assert.deepEqual(checkTestTrigger(pr, { event: 'approved' }), { ok: true, trigger: { kind: 'pr', test: true, event: 'approved', checks: [], comments: 0 } })
  assert.deepEqual(checkTestTrigger(pr, { event: 'changesRequested', checks: [], comments: 0 }), { ok: true, trigger: { kind: 'pr', test: true, event: 'changesRequested', checks: [], comments: 0 } })
  assert.deepEqual(checkTestTrigger(pr, { event: 'approved', checks: ['build'] }), no('checks only go with the checksFailed event'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'approved', comments: 2 }), no('comments only go with the comments event'))
  assert.deepEqual(checkTestTrigger(pr, { event: 'merged' }), no("event must be one of this trigger's events: approved, changesRequested"))
  assert.deepEqual(sampleTrigger(pr, 0, null), { event: 'approved', checks: [], comments: 0 })
  assert.equal(checkTestTrigger(pr, sampleTrigger(pr, 0, null)).ok, true)
  assert.deepEqual(sampleTrigger(node('t', 'trigger.pr', { events: ['changesRequested'] }), 0, null), { event: 'changesRequested', checks: [], comments: 0 })
})

// ---- W3c: the ticket trigger ----------------------------------------------------------------------

import { ticketTriggerStatuses } from '../src/shared/workflows/registry.ts'
import { MAX_TICKET_TRIGGER_STATUSES } from '../src/shared/model/workflows.ts'

const TICKET = { to: ['In Review'], from: [] }

test("registry (W3c): When a ticket's status changes: a trigger with one next port; its runs always have a worktree", () => {
  assert.equal(isTriggerKind('trigger.ticket'), true)
  assert.equal(TRIGGER_KINDS.at(-1), 'trigger.ticket')
  assert.equal(NODE_DEFS['trigger.ticket'].label, "When a ticket's status changes")
  assert.equal(NODE_DEFS['trigger.ticket'].group, 'trigger')
  assert.deepEqual(portsOf(node('t', 'trigger.ticket', TICKET)), ['next'])
  assert.deepEqual(portsOf(node('t', 'trigger.ticket', TICKET, { onError: 'route' })), ['next'], 'a trigger has no error port')
  assert.equal(triggerNeedsWorktree(node('t', 'trigger.ticket', TICKET)), true)
  assert.equal(MAX_TICKET_TRIGGER_STATUSES, 20)
  assert.ok(RUN_BY.includes('ticket'))
  assert.equal(RUN_BY.at(-1), 'workflow')
})

test('registry (W3c): a ticket trigger needs 1–20 To names and 0–20 From names, fixed names of at most 100 characters, each once', () => {
  const m = (config) => triggerMessages('trigger.ticket', config)
  assert.deepEqual(m(TICKET), [])
  assert.deepEqual(m({ to: ['In Review', 'Done'], from: ['In Progress'] }), [])
  assert.deepEqual(m({ to: ['In Review'] }), [], 'no From: any status')
  assert.deepEqual(m({ to: ['x'.repeat(100)], from: Array.from({ length: 20 }, (_, i) => `S${i}`) }), [])
  assert.deepEqual(m({ to: [], from: [] }), ['to: Pick at least one status to change to'])
  assert.deepEqual(m({}), ['to: Pick at least one status to change to'])
  assert.deepEqual(m({ to: 'In Review' }), ['to: Pick at least one status to change to'])
  assert.deepEqual(m({ to: Array.from({ length: 21 }, (_, i) => `S${i}`) }), ['to: To: pick at most 20 statuses'])
  assert.deepEqual(m({ to: ['Done'], from: Array.from({ length: 21 }, (_, i) => `S${i}`) }), ['from: From: pick at most 20 statuses'])
  assert.deepEqual(m({ to: ['Done'], from: 'In Review' }), ['from: From must be a list of statuses'])
  assert.deepEqual(m({ to: ['  ', 3, 'x'.repeat(101), '{{ ticket.id }}'] }), [
    'to: To: a status is empty',
    'to: To: a status must be a name',
    'to: To: a status is longer than 100 characters',
    'to: To: a status is a name from the list, not a template'
  ])
  assert.deepEqual(m({ to: ['Done', ' Done', 'Done'], from: ['A', 'A'] }), ['to: To: Done is picked twice', 'from: From: A is picked twice'])
  assert.deepEqual(m({ to: ['😀'.repeat(100)] }), [], 'characters, not UTF-16 units')
})

test('registry (W3c): a ticket trigger name refuses control characters; each problem is said once per list; From = To = one name never fires', () => {
  const m = (config) => triggerMessages('trigger.ticket', config)
  assert.deepEqual(m({ to: ['In\nReview'] }), ["to: To: a status can't have control characters"])
  assert.deepEqual(m({ to: ['Done'], from: ['a\u200bb', 'Todo\u0007'] }), ["from: From: a status can't have control characters"])
  assert.deepEqual(m({ to: [' Done\n'] }), [], 'surrounding whitespace is trimmed first')
  assert.deepEqual(m({ to: [1, 2, 3, '', ' '] }), ['to: To: a status must be a name', 'to: To: a status is empty'])
  assert.deepEqual(m({ to: ['A', 'A', 'A', 'B', 'B'] }), ['to: To: A is picked twice', 'to: To: B is picked twice'])
  assert.deepEqual(m({ to: ['Done'], from: ['Done'] }), ['from: From and To are the same status: this trigger never fires'])
  assert.deepEqual(m({ to: [' Done'], from: ['Done '] }), ['from: From and To are the same status: this trigger never fires'], 'compared trimmed')
  assert.deepEqual(m({ to: ['B'], from: ['A', 'B'] }), [], 'A → B fires')
  assert.deepEqual(m({ to: ['A', 'B'], from: ['B'] }), [], 'B → A fires')
  assert.deepEqual(ticketTriggerStatuses({ to: ['In\nReview', 'Done'], from: ['x\u202ey'] }), { to: ['Done'], from: [] }, 'the lenient reader drops them too')
  // A saved name can always be test-run
  const t = node('t', 'trigger.ticket', { to: ['Done'], from: [] })
  assert.equal(checkTestTrigger(t, sampleTrigger(t, 0, null)).ok, true)
})

test('ticketTriggerStatuses (W3c): the names read leniently, trimmed, each once, in order; an empty From is any status', () => {
  assert.deepEqual(ticketTriggerStatuses({ to: [' In Review ', 'Done', 'In Review', '', 7, '{{ x }}', 'y'.repeat(101)], from: ['In Progress'] }), { to: ['In Review', 'Done'], from: ['In Progress'] })
  assert.deepEqual(ticketTriggerStatuses({}), { to: [], from: [] })
  assert.deepEqual(ticketTriggerStatuses({ to: 'Done', from: null }), { to: [], from: [] })
})

test('scope (W3c): a ticket trigger types trigger.from, trigger.to and trigger.byWorkflow; ticket.* as always', () => {
  const s = scopeAt(chain(node('t', 'trigger.ticket', TICKET)), 'end')
  assert.deepEqual(Object.keys(fieldOf(s, 'trigger').fields), ['kind', 'by', 'test', 'from', 'to', 'byWorkflow'])
  assert.deepEqual(fieldOf(fieldOf(s, 'trigger'), 'kind'), { kind: 'enum', values: ['ticket'] })
  assert.deepEqual(fieldOf(fieldOf(s, 'trigger'), 'from'), { kind: 'string' })
  assert.deepEqual(fieldOf(fieldOf(s, 'trigger'), 'to'), { kind: 'string' })
  assert.deepEqual(fieldOf(fieldOf(s, 'trigger'), 'byWorkflow'), { kind: 'boolean' })
  assert.equal(fieldOf(s, 'task'), undefined)
  const note = (text) => node('n', 'action.setNote', { note: text, mode: 'replace' })
  assert.deepEqual(messages(chain(node('t', 'trigger.ticket', TICKET), [note('{{ ticket.id }}: {{ trigger.from }} → {{ trigger.to }} {{ trigger.byWorkflow }}')])), [])
  assert.deepEqual(messages(chain(node('t', 'trigger.ticket', TICKET), [node('sh', 'action.shell', { command: 'make' })])), [], 'a worktree on every run')
  assert.deepEqual(messages(chain(node('t', 'trigger.pr', { events: ['merged'] }), [note('{{ trigger.to }}')])), ['error:n:unknown property trigger.to'])
  const inputs = [{ key: 'env', label: 'Env', type: 'string', required: true }]
  assert.deepEqual(validateWorkflow(chain(node('t', 'trigger.ticket', TICKET), [], inputs)).map((p) => p.message), ["An event can't fill Env: make it optional"])
})

test("checkTestTrigger (W3c): a ticket test event: from and to are status names (to one of the trigger's, from one of its From when it has any), byWorkflow yes or no", () => {
  const no = (problem) => ({ ok: false, problem })
  const any = node('t', 'trigger.ticket', { to: ['In Review', 'Done'], from: [] })
  const narrow = node('t', 'trigger.ticket', { to: ['In Review'], from: ['In Progress', 'Todo'] })
  assert.deepEqual(checkTestTrigger(any, { from: 'Backlog', to: 'Done' }), { ok: true, trigger: { kind: 'ticket', test: true, from: 'Backlog', to: 'Done', byWorkflow: false } })
  assert.deepEqual(checkTestTrigger(any, { from: 'In Progress', to: 'In Review', byWorkflow: true }), { ok: true, trigger: { kind: 'ticket', test: true, from: 'In Progress', to: 'In Review', byWorkflow: true } })
  assert.deepEqual(checkTestTrigger(narrow, { from: 'Todo', to: 'In Review' }).ok, true)
  assert.deepEqual(checkTestTrigger(any, { from: 'Backlog', to: 'Canceled' }), no("to must be one of this trigger's statuses: In Review, Done"))
  assert.deepEqual(checkTestTrigger(narrow, { from: 'Backlog', to: 'In Review' }), no("from must be one of this trigger's From statuses: In Progress, Todo"))
  assert.deepEqual(checkTestTrigger(any, { to: 'Done' }), no('from must be a status name of at most 100 characters'))
  assert.deepEqual(checkTestTrigger(any, { from: 'Backlog' }), no('to must be a status name of at most 100 characters'))
  assert.deepEqual(checkTestTrigger(any, { from: '  ', to: 'Done' }), no('from must be a status name of at most 100 characters'))
  assert.deepEqual(checkTestTrigger(any, { from: 'x'.repeat(101), to: 'Done' }), no('from must be a status name of at most 100 characters'))
  assert.deepEqual(checkTestTrigger(any, { from: 'a\nb', to: 'Done' }), no('from must be a status name of at most 100 characters'))
  assert.deepEqual(checkTestTrigger(any, { from: 3, to: 'Done' }), no('from must be a status name of at most 100 characters'))
  assert.deepEqual(checkTestTrigger(any, { from: 'Backlog', to: 'Done', byWorkflow: 'yes' }), no('byWorkflow must be true or false'))
  assert.deepEqual(checkTestTrigger(any, { from: 'Backlog', to: 'Done', byWorkflow: null }), no('byWorkflow must be true or false'))
  assert.deepEqual(checkTestTrigger(any, { from: 'Backlog', to: 'Done', event: 'merged' }), no('no test event field named event'))
  assert.deepEqual(checkTestTrigger(node('t', 'trigger.ticket', { to: [], from: [] }), { from: 'A', to: 'B' }), no('this trigger has no statuses: pick at least one'))
})

test("sampleTrigger (W3c): a ticket's first From name (else In Progress) to its first To name, not by a workflow; checkTestTrigger takes it", () => {
  const any = node('t', 'trigger.ticket', { to: ['Done', 'In Review'], from: [] })
  const narrow = node('t', 'trigger.ticket', { to: [' In Review '], from: ['Todo', 'In Progress'] })
  assert.deepEqual(sampleTrigger(any, 0, null), { from: 'In Progress', to: 'Done', byWorkflow: false })
  assert.deepEqual(sampleTrigger(narrow, 0, 'feature/x'), { from: 'Todo', to: 'In Review', byWorkflow: false })
  assert.deepEqual(sampleTrigger(node('t', 'trigger.ticket', {}), 0, null), { from: 'In Progress', to: 'In Review', byWorkflow: false })
  for (const t of [any, narrow]) assert.equal(checkTestTrigger(t, sampleTrigger(t, 0, null)).ok, true)
})

test('Read ticket: needs a ticket, needs no worktree, and its outputs are typed for later steps', () => {
  const d = NODE_DEFS['action.readTicket']
  assert.equal(d.label, 'Read ticket')
  assert.equal(d.needsWorktree, false)
  assert.equal(d.sideEffects, false)
  assert.deepEqual(d.check({}).map((p) => [p.field, p.message]), [['ticket', 'Ticket is empty']])
  assert.deepEqual(d.expressions({ ticket: '{{ inputs.ticket }}' }), [{ field: 'ticket', kind: 'template', text: '{{ inputs.ticket }}' }])
  const out = d.outputs({})
  for (const f of ['id', 'url', 'title', 'status', 'statusKind', 'branchName', 'pullRequests', 'prCount', 'pr']) assert.ok(out[f], f)
  // A run by hand with no worktree: read, branch on the status, make the worktree from the branch name, link the PR
  const w = wf(
    [
      node('t', 'trigger.manual'),
      node('read1', 'action.readTicket', { ticket: '{{ inputs.ticket }}' }),
      node('if1', 'logic.if', { condition: 'steps.read1.statusKind == "started" && steps.read1.pr != null' }),
      node('wt', 'action.createWorktree', { repositoryId: 'r1', branch: '{{ steps.read1.branchName }}' }),
      node('link', 'action.linkPr', { url: '{{ steps.read1.pr }}' }),
      node('end', 'logic.end')
    ],
    [edge('e1', 't', 'next', 'read1'), edge('e2', 'read1', 'next', 'if1'), edge('e3', 'if1', 'true', 'wt'), edge('e4', 'if1', 'false', 'end'), edge('e5', 'wt', 'next', 'link'), edge('e6', 'link', 'next', 'end')],
    [{ key: 'ticket', label: 'Ticket', type: 'string', required: true }]
  )
  assert.deepEqual(messages(w), [])
})

test('Set ticket assignee: a write on the worktree; who is me, nobody or a person (a template, 1-200 characters); outputs for later steps', () => {
  const d = NODE_DEFS['action.setTicketAssignee']
  assert.equal(d.label, 'Set ticket assignee')
  assert.deepEqual([d.group, d.needsWorktree, d.sideEffects, d.waits({})], ['action', true, true, false])
  assert.deepEqual(d.outputs({}), { assignee: { kind: 'string' }, previous: { kind: 'string' }, changed: { kind: 'boolean' } })
  const check = (c) => d.check(c).map((p) => `${p.field}: ${p.message}`)
  assert.deepEqual(check({ assignee: 'me' }), [])
  assert.deepEqual(check({ assignee: 'nobody', person: '' }), [], 'person is read only with person')
  assert.deepEqual(check({}), ['assignee: Assign to must be one of me, nobody, person'])
  assert.deepEqual(check({ assignee: 'Me' }), ['assignee: Assign to must be one of me, nobody, person'])
  assert.deepEqual(check({ assignee: 'person', person: '  ' }), ['person: Person is empty'])
  assert.deepEqual(check({ assignee: 'person', person: 'é'.repeat(201) }), ['person: Person is longer than 200 characters'])
  assert.deepEqual(check({ assignee: 'person', person: 'é'.repeat(200) }), [])
  assert.deepEqual(d.expressions({ assignee: 'person', person: '{{ inputs.who }}' }), [{ field: 'person', kind: 'template', text: '{{ inputs.who }}' }])
  assert.deepEqual(d.expressions({ assignee: 'me', person: '{{ nope }}' }), [], 'a person left over from before is not checked')
  const w = (person) => wf(
    [node('t', 'trigger.manual'), node('assign1', 'action.setTicketAssignee', { assignee: 'person', person }), node('n', 'action.setNote', { note: 'Assigned {{ steps.assign1.assignee }} (was {{ steps.assign1.previous }}, {{ steps.assign1.changed }})', mode: 'replace' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'assign1'), edge('e2', 'assign1', 'next', 'n'), edge('e3', 'n', 'next', 'end')],
    [{ key: 'who', label: 'Who', type: 'string', required: true }]
  )
  assert.deepEqual(messages(w('{{ inputs.who }}')), [])
  assert.deepEqual(messages(w('{{ inputs.nope }}')), ['error:assign1:unknown property inputs.nope'])
})

test('2c-1: Create worktree\'s server and requires are checked; server has a server output', () => {
  const check = (c) => NODE_DEFS['action.createWorktree'].check({ repositoryId: 'r1', branch: 'b', ...c }).map((p) => [p.field, p.message])
  assert.deepEqual(check({}), [])
  assert.deepEqual(check({ server: '' }), [])
  assert.deepEqual(check({ server: 'home' }), [])
  assert.deepEqual(check({ server: 'auto', requires: ['xcode>=27', 'macos'] }), [])
  assert.deepEqual(check({ server: 'wk-1234' }), [], 'a worker id: an unknown one is reported when the step runs')
  assert.deepEqual(check({ server: 7 }), [['server', 'Server must be home, auto or a worker']])
  assert.deepEqual(check({ server: 'x'.repeat(65) }), [['server', 'Server must be home, auto or a worker']])
  assert.deepEqual(check({ requires: 'xcode' }), [['requires', 'Needs labels: requires must be an array of strings']])
  assert.deepEqual(check({ requires: ['Not Valid'] }), [['requires', 'Needs labels: "Not Valid" is not a valid requirement (name, name:version or name>=version)']])
  assert.deepEqual(check({ requires: Array.from({ length: 17 }, (_, i) => `l${i}`) }), [['requires', 'Needs labels: at most 16 requirements']])
  const PR = "Create worktree from a pull request isn't available on worker servers yet (set Server to Home)"
  assert.deepEqual(check({ source: 'pr', pr: '7' }), [])
  assert.deepEqual(check({ source: 'pr', pr: '7', server: 'home' }), [])
  assert.deepEqual(check({ source: 'pr', pr: '7', server: 'auto' }), [['server', PR]])
  assert.deepEqual(check({ source: 'pr', pr: '7', server: 'wk1' }), [['server', PR]])
  assert.deepEqual(check({ source: 'pr', pr: '7', requires: ['macos'] }), [['requires', PR]])
  assert.deepEqual(Object.keys(NODE_DEFS['action.createWorktree'].outputs({})), ['worktreeId', 'branch', 'created', 'pr', 'server'])
})
