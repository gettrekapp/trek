// scripts/workflowExtras.test.mjs — Workflows W7c: Run quick button into an open Global tab and the ticket trigger for any
// ticket in the shared model, registry and checker; the any-ticket test event; the save-time provider check.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkTestTrigger, referenceProblems, sampleTrigger, validateWorkflow, workflowRefsOf } from '../src/shared/workflows/validate.ts'
import { NODE_DEFS, anyTicketLabel, needsWorktreeOf, ticketScopeOf, ticketSearchFilter, triggerNeedsWorktree } from '../src/shared/workflows/registry.ts'
import { triggerType } from '../src/shared/workflows/properties.ts'
import { quickButtonListOf } from '../src/shared/workflows/quickButton.ts'
import { QUICK_BUTTON_WHERE, TICKET_SEARCH_FAILED } from '../src/shared/model/workflows.ts'

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** trigger → steps in a line → end */
const line = (trigger, steps) => {
  const nodes = [trigger, ...steps, node('end', 'logic.end')]
  return { inputs: [], nodes, edges: nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)) }
}
const errors = (w, refs) => validateWorkflow(w, refs).filter((p) => p.severity === 'error').map((p) => `${p.nodeId ?? ''}:${p.field ?? ''}:${p.message}`)
const manualNone = () => node('t', 'trigger.manual', { allowNoWorktree: true })
const anyTicket = (over = {}) => node('t', 'trigger.ticket', { scope: 'any', provider: 'linear', statuses: ['In Review'], ...over })
const qbTab = (over = {}) => node('qb', 'action.quickButton', { buttonId: 'rc', where: 'globalTab', tabTitle: 'Claude', ...over })
const REFS = {
  quickButtons: [{ id: 'wt-only', label: 'Worktree', text: 'x' }],
  globalQuickButtons: [{ id: 'rc', label: 'Request Changes', text: 'Request changes on [session_title]' }],
  sessionTypes: [],
  customTags: []
}

// ---- Run quick button into an open Global tab ----

test("Run quick button's where gains globalTab: a tab title template, no worktree, the Global list", () => {
  assert.deepEqual(QUICK_BUTTON_WHERE, ['new', 'global', 'step', 'globalTab'])
  const check = (c) => NODE_DEFS['action.quickButton'].check(c).map((p) => `${p.field}:${p.message}`)
  assert.deepEqual(check({ buttonId: 'rc', where: 'globalTab', tabTitle: 'Claude' }), [])
  assert.deepEqual(check({ buttonId: 'rc', where: 'globalTab' }), ['tabTitle:Tab title is empty'])
  assert.deepEqual(check({ buttonId: 'rc', where: 'globalTab', tabTitle: '  ' }), ['tabTitle:Tab title is empty'])
  assert.deepEqual(check({ buttonId: 'rc', where: 'nowhere' }), ['where:Where must be one of new, global, step, globalTab'])
  assert.equal(needsWorktreeOf('action.quickButton', { where: 'globalTab' }), false)
  assert.equal(needsWorktreeOf('action.quickButton', { where: 'new' }), true)
  const fields = (c) => NODE_DEFS['action.quickButton'].expressions(c).map((e) => e.field)
  assert.deepEqual(fields({ where: 'globalTab', tabTitle: 'Claude {{ trigger.kind }}' }), ['tabTitle'])
  assert.deepEqual(fields({ where: 'new', tabTitle: 'stale' }), [], 'a stale tab title on another place is not checked')
  const nodes = [qbTab(), node('qb2', 'action.quickButton', { where: 'step', from: 'qb' })]
  assert.equal(quickButtonListOf(nodes, nodes[0]), 'global')
  assert.equal(quickButtonListOf(nodes, nodes[1]), 'global', 'a step in its tab is in a Global tab too')
})

test('a workflow running a quick button into an open Global tab: no worktree needed; the tab title is checked; the button from the Global list', () => {
  assert.deepEqual(errors(line(manualNone(), [qbTab()]), REFS), [])
  assert.deepEqual(errors(line(manualNone(), [qbTab({ tabTitle: '{{ trigger.kind }} review' })]), REFS), [])
  assert.ok(errors(line(manualNone(), [qbTab({ tabTitle: '{{ nope }}' })]), REFS).some((e) => e.startsWith('qb:tabTitle:unknown property nope')))
  assert.deepEqual(errors(line(manualNone(), [qbTab({ buttonId: 'wt-only' })]), REFS), ["qb:buttonId:that quick button isn't in this project"])
})

// ---- The ticket trigger for any ticket ----

test('a ticket trigger for any ticket: a provider, 1–20 statuses, assignedToMe yes or no; linked or absent is W3c as before', () => {
  const check = (c) => NODE_DEFS['trigger.ticket'].check(c).map((p) => `${p.field}:${p.message}`)
  assert.deepEqual(check({ scope: 'any', provider: 'linear', statuses: ['In Review'] }), [])
  assert.deepEqual(check({ scope: 'any', provider: 'linear', statuses: ['In Review', 'Todo'], assignedToMe: true }), [])
  assert.deepEqual(check({ scope: 'any', provider: ' ', statuses: ['In Review'] }), ['provider:Choose a ticket provider that can search'])
  assert.deepEqual(check({ scope: 'any', provider: 'linear', statuses: [] }), ['statuses:Pick at least one status'])
  assert.deepEqual(check({ scope: 'any', provider: 'linear' }), ['statuses:Pick at least one status'])
  assert.deepEqual(check({ scope: 'any', provider: 'linear', statuses: ['Todo', 'Todo'] }), ['statuses:Statuses: Todo is picked twice'])
  assert.deepEqual(check({ scope: 'any', provider: 'linear', statuses: ['{{ x }}'] }), ['statuses:Statuses: a status is a name from the list, not a template'])
  assert.deepEqual(check({ scope: 'any', provider: 'linear', statuses: ['Todo'], assignedToMe: 'yes' }), ['assignedToMe:Assigned to me must be yes or no'])
  assert.deepEqual(check({ scope: 'some', to: ['Todo'] }), ['scope:Scope must be linked or any'])
  assert.deepEqual(check({ scope: 'linked', to: ['Todo'] }), [])
  assert.deepEqual(check({ to: [] }), ['to:Pick at least one status to change to'], "W3c's words unchanged")
  assert.deepEqual([ticketScopeOf({}), ticketScopeOf({ scope: 'linked' }), ticketScopeOf({ scope: 'any' }), ticketScopeOf({ scope: 'x' })], ['linked', 'linked', 'any', 'linked'])
  assert.deepEqual(ticketSearchFilter({ provider: ' linear ', statuses: [' In Review ', 'Todo', 'Todo', 7], assignedToMe: true }), { provider: 'linear', statuses: ['In Review', 'Todo'], assignedToMe: true })
  assert.deepEqual(ticketSearchFilter({}), { provider: '', statuses: [], assignedToMe: false })
  assert.equal(triggerNeedsWorktree(anyTicket()), false)
  assert.equal(triggerNeedsWorktree(node('t', 'trigger.ticket', { to: ['Todo'] })), true)
})

test("an any-ticket run's values: trigger.event and trigger.ticket.* are typed; a linked trigger's from/to are not there", () => {
  const condition = (text) => node('if1', 'logic.if', { condition: text })
  const ifLine = (trigger, text) => {
    const nodes = [trigger, condition(text), node('end', 'logic.end')]
    return { inputs: [], nodes, edges: [edge('t', 'next', 'if1'), edge('if1', 'true', 'end'), edge('if1', 'false', 'end')] }
  }
  assert.deepEqual(errors(ifLine(anyTicket(), 'trigger.event == "entered" && trigger.ticket.status == "In Review" && trigger.ticket.id != ""')), [])
  assert.ok(errors(ifLine(anyTicket(), 'trigger.from == "Todo"')).some((e) => e.includes('unknown property trigger.from')))
  assert.ok(errors(ifLine(node('t', 'trigger.ticket', { to: ['Done'] }), 'trigger.ticket.id == "x"')).some((e) => e.includes('unknown property trigger.ticket')))
  const t = triggerType(anyTicket())
  assert.deepEqual(Object.keys(t.fields), ['kind', 'by', 'test', 'event', 'ticket'])
  assert.deepEqual(Object.keys(t.fields.ticket.fields), ['id', 'status', 'title', 'url'])
  // A worktree step after it: no worktree in such a run
  assert.deepEqual(errors(line(anyTicket(), [node('n1', 'action.setNote', { mode: 'replace', note: 'x' })])), [
    'n1::needs a worktree: start it from a linked ticket or add Create worktree before it'
  ])
  assert.deepEqual(errors(line(anyTicket(), [node('wt', 'action.createWorktree', { repositoryId: 'r1', branch: 'fix/{{ trigger.ticket.id }}' }), node('n1', 'action.setNote', { mode: 'replace', note: '{{ trigger.ticket.title }}' })])), [])
})

test("an any-ticket trigger's test event: { ticket: { id, status, title?, url? } }, status one of its statuses; its sample", () => {
  const t = anyTicket({ statuses: ['In Review', 'Todo'] })
  const ticket = { id: 'ENG-1', status: 'Todo', title: 'Fix login', url: 'https://tracker.example/ENG-1' }
  assert.deepEqual(checkTestTrigger(t, { ticket }), { ok: true, trigger: { kind: 'ticket', test: true, scope: 'any', event: 'entered', ticket } })
  assert.deepEqual(checkTestTrigger(t, { ticket: { id: 'ENG-1', status: 'Todo' } }), { ok: true, trigger: { kind: 'ticket', test: true, scope: 'any', event: 'entered', ticket: { id: 'ENG-1', status: 'Todo', title: '', url: '' } } })
  const spaced = checkTestTrigger(t, { ticket: { id: ' ENG-1 ', status: 'Todo' } })
  assert.equal(spaced.ok && spaced.trigger.ticket.id, 'ENG-1', 'the id is trimmed')
  const no = (fields) => {
    const r = checkTestTrigger(t, fields)
    return r.ok ? 'ok' : r.problem
  }
  assert.equal(no({ ticket: { ...ticket, status: 'Done' } }), "ticket.status must be one of this trigger's statuses: In Review, Todo")
  assert.equal(no({ ticket: { ...ticket, id: ' ' } }), 'ticket.id must be an id of at most 100 characters')
  assert.equal(no({ ticket: { ...ticket, id: 'x'.repeat(101) } }), 'ticket.id must be an id of at most 100 characters')
  assert.equal(no({ ticket: { ...ticket, title: 7 } }), 'ticket.title must be text of at most 500 characters')
  assert.equal(no({ ticket: { ...ticket, url: 'u'.repeat(2001) } }), 'ticket.url must be text of at most 2000 characters')
  assert.equal(no({ ticket: { ...ticket, team: 'ENG' } }), 'no test event field named ticket.team')
  assert.equal(no({ ticket: 'ENG-1' }), 'ticket must be { id, status, title, url }')
  assert.equal(no({ from: 'Todo', to: 'In Review' }), 'no test event field named from')
  assert.equal(no(undefined), 'ticket must be { id, status, title, url }')
  assert.equal(checkTestTrigger(node('t', 'trigger.ticket', { to: ['Done'] }), { ticket }).ok, false, 'a linked trigger takes from/to, not a ticket')
  assert.deepEqual(sampleTrigger(t, 0, null), { ticket: { id: 'SAMPLE-1', status: 'In Review', title: 'Sample ticket', url: '' } })
})

test("the project's ticket providers: one that can't search is a save error; one that isn't on, a warning; unchecked without the list", () => {
  const providers = [{ id: 'linear', name: 'Linear', canSearch: true }, { id: 'azure-devops', name: 'Azure DevOps', canSearch: false }]
  const refs = workflowRefsOf({}, providers)
  assert.deepEqual(refs.ticketProviders, providers)
  assert.equal('ticketProviders' in workflowRefsOf({}), false, 'absent unless given')
  const problems = (trigger) => referenceProblems([trigger], refs).map((p) => [p.severity, p.field, p.message])
  assert.deepEqual(problems(anyTicket()), [])
  assert.deepEqual(problems(anyTicket({ provider: 'azure-devops' })), [['error', 'provider', "Azure DevOps can't search tickets yet"]])
  assert.deepEqual(problems(anyTicket({ provider: 'jira' })), [['warning', 'provider', "that ticket provider isn't on in this project"]])
  assert.deepEqual(problems(node('t', 'trigger.ticket', { to: ['Done'] })), [], 'a linked trigger names no provider')
  assert.deepEqual(referenceProblems([anyTicket({ provider: 'azure-devops' })], workflowRefsOf({})), [])
  assert.equal(TICKET_SEARCH_FAILED, 'Ticket search failed: ')
})

test('anyTicketLabel: "Any ticket in <statuses>" (" · mine"), "no status yet" when none, cut to 80 characters (79 and an ellipsis)', () => {
  assert.equal(anyTicketLabel({ statuses: ['In Review', ' Ready '] }), 'Any ticket in In Review, Ready')
  assert.equal(anyTicketLabel({ statuses: ['In Review'], assignedToMe: true }), 'Any ticket in In Review · mine')
  assert.equal(anyTicketLabel({ statuses: [] }), 'Any ticket: no status yet')
  assert.equal(anyTicketLabel({}), 'Any ticket: no status yet')
  const long = anyTicketLabel({ statuses: ['A'.repeat(40), 'B'.repeat(40)], assignedToMe: true })
  assert.equal(long.length, 80)
  assert.equal(long, `${`Any ticket in ${'A'.repeat(40)}, ${'B'.repeat(40)}`.slice(0, 79)}…`)
  // Exactly 80 is kept whole
  const exact = { statuses: ['C'.repeat(80 - 'Any ticket in '.length)] }
  assert.equal(anyTicketLabel(exact), `Any ticket in ${'C'.repeat(66)}`)
})
