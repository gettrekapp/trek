// scripts/workflowValidate.test.mjs — the node registry (registry.ts) and graph validation (validate.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS, portsOf, isNodeKind, decideKeys, decideOptions, requestKeys, requestOptions, isTriggerKind, prTriggerEvents } from '../src/shared/workflows/registry.ts'
import { TRIGGER_KINDS, PR_TRIGGER_EVENTS, RUN_BY } from '../src/shared/model/workflows.ts'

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
  assert.deepEqual(TRIGGER_KINDS.map((k) => NODE_DEFS[k].label), ['Run by hand', 'On a schedule', 'On a PR event', 'When a task starts'])
  for (const k of TRIGGER_KINDS) {
    assert.equal(isTriggerKind(k), true, k)
    assert.deepEqual(portsOf(node('t', k, {})), ['next'], k)
    assert.deepEqual(NODE_DEFS[k].outputs({}), {}, k)
    assert.deepEqual([NODE_DEFS[k].sideEffects, NODE_DEFS[k].needsWorktree, NODE_DEFS[k].waits({})], [false, false, false], k)
  }
  assert.equal(isTriggerKind('action.shell'), false)
  assert.equal(isTriggerKind('trigger.nope'), false)
  assert.deepEqual([...PR_TRIGGER_EVENTS], ['checksFailed', 'checksPassed', 'comments', 'conflict', 'merged', 'closed'])
  assert.deepEqual([...RUN_BY], ['user', 'mcp', 'trek', 'schedule', 'pr', 'task'])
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

test('registry: a PR trigger needs known events, each once; a task trigger needs nothing', () => {
  assert.deepEqual(triggerMessages('trigger.pr', { events: ['checksFailed', 'merged'] }), [])
  assert.deepEqual(triggerMessages('trigger.pr', { events: [] }), ['events: Pick at least one event'])
  assert.deepEqual(triggerMessages('trigger.pr', {}), ['events: Pick at least one event'])
  assert.deepEqual(triggerMessages('trigger.pr', { events: ['opened', 'merged', 'merged'] }), ["events: opened isn't a PR event", 'events: merged is picked twice'])
  assert.deepEqual(prTriggerEvents({ events: ['merged', 'nope', 'merged', 3, 'closed'] }), ['merged', 'closed'])
  assert.deepEqual(prTriggerEvents({}), [])
  assert.deepEqual(triggerMessages('trigger.task', {}), [])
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
  assert.deepEqual(messages(w), ['error:p:Send prompt needs that Start agent step to run before it on every path'])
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
  assert.deepEqual(messages(w), ['error:p:Send prompt needs that Start agent step to run before it on every path'])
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
