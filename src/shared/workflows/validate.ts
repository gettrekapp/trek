// Workflow graph validation (PROTOCOL.md, "Workflows"): the structure, the loops, and each node's
// expressions against the properties guaranteed to reach it. Shared by the server (save, run) and
// the canvas (problems strip, inspector autocomplete).
import type { NodeKind, PrTriggerEvent, PropertyType, RunTriggerFields, TicketSearchProvider, Workflow, WorkflowInput, WorkflowNode, WorkflowProblem, WorkflowRefs } from '../model/workflows.ts'
import { CLOSE_SESSION_STEPS, MAX_RUN_TICKET_ID, MAX_RUN_TICKET_TITLE, MAX_RUN_TICKET_URL, MAX_TICKET_STATUS } from '../model/workflows.ts'
import { T, baseScope, typeAt } from './properties.ts'
import { checkExpr } from './expr.ts'
import { runWorkflowTargetOf } from './subruns.ts'
import { checkShellTemplate, checkTemplate } from './template.ts'
import { NODE_DEFS, idList, isNodeKind, isObject, isTriggerKind, needsWorktreeOf, portsOf, prTriggerEvents, startAgentsEntries, startAgentsKeys, ticketScopeOf, ticketSearchFilter, ticketTriggerStatuses, triggerNeedsWorktree } from './registry.ts'
import { templateInputs } from '../quickButtonTemplate.ts'
import { quickButtonListOf } from './quickButton.ts'
import { DEFAULT_AGENT_ID } from '../plugins/agents.ts'
import { JEV_NEEDS_KEY } from './decide.ts'
import { MAX_CHECK_NAME, MAX_FAILED_NAMES } from '../prWatch.ts'
import { FINDING_STEPS, withFinding } from './findings.ts'

type Graph = Pick<Workflow, 'inputs' | 'nodes' | 'edges'>

const err = (message: string, nodeId?: string, extra: Partial<WorkflowProblem> = {}): WorkflowProblem => ({
  severity: 'error', message, ...(nodeId !== undefined ? { nodeId } : {}), ...extra
})

export function hasErrors(problems: readonly WorkflowProblem[]): boolean {
  return problems.some((p) => p.severity === 'error')
}

interface Analysis {
  problems: WorkflowProblem[]
  trigger?: WorkflowNode
  reachable: Set<string>
  /** nodeId → the nodes run on every path from the trigger to it (it excluded) */
  before: Map<string, Set<string>>
  /** like `before`, counting only steps that succeeded on every path in (an error edge or a continue-on-error step may have failed) */
  succeededBefore: Map<string, Set<string>>
  nodes: Map<string, WorkflowNode>
  /** nodeId → port → target nodeId */
  out: Map<string, Map<string, string>>
}

/** A draft from the canvas may have nodes without a config object */
function normalise(w: Graph): Graph {
  const plain = (c: unknown): boolean => c !== null && typeof c === 'object' && !Array.isArray(c)
  return { ...w, nodes: w.nodes.map((n) => (plain(n.config) ? n : { ...n, config: {} })) }
}

function analyse(w: Graph): Analysis {
  const problems: WorkflowProblem[] = []
  const nodes = new Map<string, WorkflowNode>()
  for (const n of w.nodes) if (isNodeKind(n.kind)) nodes.set(n.id, n)
  const triggers = w.nodes.filter((n) => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger')
  if (triggers.length === 0) problems.push(err('no trigger: add Run by hand'))
  for (const extra of triggers.slice(1)) problems.push(err('only one trigger per workflow', extra.id))
  const trigger = triggers[0]

  // Edges: one per port, to a known non-trigger node
  const out = new Map<string, Map<string, string>>()
  for (const e of w.edges) {
    const from = nodes.get(e.from.node)
    const to = nodes.get(e.to.node)
    if (!from || !to) {
      const unknownKind = [e.from.node, e.to.node].some((id) => !nodes.has(id) && w.nodes.some((n) => n.id === id))
      problems.push(err(unknownKind ? 'connection to an unknown step' : 'connection to a step that is gone', undefined, { edgeId: e.id }))
      continue
    }
    if (!portsOf(from).includes(e.from.port)) { problems.push(err(`${NODE_DEFS[from.kind].label.toLowerCase()} has no port ${e.from.port}`, from.id, { edgeId: e.id })); continue }
    if (NODE_DEFS[to.kind].group === 'trigger') { problems.push(err('nothing can lead into the trigger', to.id, { edgeId: e.id })); continue }
    const ports = out.get(from.id) ?? new Map<string, string>()
    if (ports.has(e.from.port)) { problems.push(err(`port ${e.from.port} has two connections`, from.id, { edgeId: e.id })); continue }
    ports.set(e.from.port, to.id)
    out.set(from.id, ports)
  }
  const succ = (id: string): string[] => [...(out.get(id)?.values() ?? [])]

  // Reachability
  const reachable = new Set<string>()
  const stack = trigger ? [trigger.id] : []
  while (stack.length) {
    const id = stack.pop()!
    if (reachable.has(id)) continue
    reachable.add(id)
    stack.push(...succ(id))
  }

  // Must-run-before sets: intersection over predecessors, to a fixpoint (null = not yet known).
  // `onlySuccess`: a predecessor counts only through an edge it took after succeeding.
  const preds = new Map<string, { from: string; port: string }[]>()
  for (const [from, ports] of out) for (const [port, to] of ports) preds.set(to, [...(preds.get(to) ?? []), { from, port }])
  const mustRun = (onlySuccess: boolean): Map<string, Set<string>> => {
    const before = new Map<string, Set<string> | null>()
    for (const id of reachable) before.set(id, id === trigger?.id ? new Set() : null)
    let changed = true
    while (changed) {
      changed = false
      for (const id of reachable) {
        if (id === trigger?.id) continue
        let acc = null as Set<string> | null
        for (const p of preds.get(id) ?? []) {
          const pb = before.get(p.from)
          if (pb === null || pb === undefined) continue
          const withP = new Set(pb)
          if (!onlySuccess || (p.port !== 'error' && nodes.get(p.from)!.onError !== 'continue')) withP.add(p.from)
          acc = acc === null ? withP : new Set([...acc].filter((x) => withP.has(x)))
        }
        const cur = before.get(id)
        if (acc !== null && (cur === null || cur!.size !== acc.size || [...acc].some((x) => !cur!.has(x)))) {
          before.set(id, acc)
          changed = true
        }
      }
    }
    return new Map([...before].map(([k, v]) => [k, v ?? new Set<string>()]))
  }

  return { problems, trigger, reachable, before: mustRun(false), succeededBefore: mustRun(true), nodes, out }
}

function scopeFor(w: Graph, a: Analysis, nodeId: string): PropertyType {
  const ran = a.before.get(nodeId) ?? new Set<string>()
  const ok = a.succeededBefore.get(nodeId) ?? new Set<string>()
  const steps: Record<string, Record<string, PropertyType>> = {}
  let worktreeRequired = a.trigger ? triggerNeedsWorktree(a.trigger) : true
  for (const id of ran) {
    const n = a.nodes.get(id)!
    const def = NODE_DEFS[n.kind]
    const outs = Object.fromEntries(Object.entries(def.outputs(n.config)).map(([k, t]) => [k, ok.has(id) ? t : T.nullable(t)]))
    // W8: passes, how many times the step has finished in this run
    steps[id] = { ...outs, error: T.nullable(T.string), passes: T.number }
    if (def.setsSubject && ok.has(id)) worktreeRequired = true
  }
  return baseScope({ worktreeRequired, trigger: a.trigger ?? null, inputs: w.inputs, steps })
}

/** The steps the trigger can reach (the canvas dims the others) */
export function reachableSteps(draft: Pick<Graph, 'nodes' | 'edges'>): Set<string> {
  return analyse(normalise({ inputs: [], ...draft })).reachable
}

/** What a node's expressions can read; undefined for a node the trigger can't reach */
export function scopeAt(draft: Graph, nodeId: string): PropertyType | undefined {
  const w = normalise(draft)
  const a = analyse(w)
  return a.reachable.has(nodeId) ? scopeFor(w, a, nodeId) : undefined
}

/** Strongly connected components with a cycle (Tarjan) */
function loops(ids: Iterable<string>, succ: (id: string) => string[]): string[][] {
  let index = 0
  const idx = new Map<string, number>()
  const low = new Map<string, number>()
  const on = new Set<string>()
  const stack: string[] = []
  const found: string[][] = []
  const visit = (v: string): void => {
    idx.set(v, index); low.set(v, index); index++
    stack.push(v); on.add(v)
    for (const w of succ(v)) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)) }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!))
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = []
      let w: string
      do { w = stack.pop()!; on.delete(w); comp.push(w) } while (w !== v)
      if (comp.length > 1 || succ(v).includes(v)) found.push(comp)
    }
  }
  for (const id of ids) if (!idx.has(id)) visit(id)
  return found
}

/** The nodes the trigger reaches when every node of `kind` is taken out of the graph */
function reachableWithout(a: Analysis, kind: NodeKind): Set<string> {
  const seen = new Set<string>()
  const stack = a.trigger ? [a.trigger.id] : []
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id) || a.nodes.get(id)?.kind === kind) continue
    seen.add(id)
    stack.push(...(a.out.get(id)?.values() ?? []))
  }
  return seen
}

/** The steps whose session a Send prompt or a Run quick button in that step's tab can name (W6a adds Run quick button; W7a Start agents, with `agent`) */
const SESSION_STEPS: readonly NodeKind[] = ['action.startAgent', 'action.quickButton', 'action.startAgents']

/**
 * The workflow's problems. `refs` (W6a): the project's quick buttons, session types and custom tags, to check
 * the steps' references against; absent, references aren't checked (a run's start, a client without them)
 */
export function validateWorkflow(draft: Graph, refs?: WorkflowRefs): WorkflowProblem[] {
  const w = normalise(draft)
  const a = analyse(w)
  const problems = [...a.problems]
  const order = w.nodes.map((n) => n.id)
  for (const n of w.nodes) {
    if (!isNodeKind(n.kind)) { problems.push(err(`unknown step kind ${String(n.kind)}`, n.id)); continue }
    for (const p of NODE_DEFS[n.kind].check(n.config)) problems.push({ ...p, nodeId: n.id })
    if (n.onError !== undefined && NODE_DEFS[n.kind].group === 'trigger') {
      problems.push({ severity: 'warning', nodeId: n.id, field: 'onError', message: 'a trigger has no error handling: onError is ignored' })
    } else if (n.onError === 'continue' && NODE_DEFS[n.kind].ports(n.config).length > 1) {
      problems.push(err('"continue on error" needs a step with one way out: use route instead', n.id, { field: 'onError' }))
    }
    if (!a.reachable.has(n.id)) {
      if (NODE_DEFS[n.kind].group === 'trigger') continue
      problems.push({ severity: 'warning', nodeId: n.id, message: 'not reachable from the trigger' })
      continue
    }
    const optional = NODE_DEFS[n.kind].optionalPorts?.(n.config) ?? []
    for (const port of portsOf(n)) {
      if (optional.includes(port)) continue
      if (!a.out.get(n.id)?.has(port)) problems.push(err(`${port} isn't connected: connect it to the next step or to End`, n.id))
    }
  }
  // An event-started run has no inputs (optional ones read as null): a required one can't be filled (W3a)
  if (a.trigger && a.trigger.kind !== 'trigger.manual') {
    for (const i of w.inputs) {
      if (i.required) problems.push(err(`An event can't fill ${i.label}: make it optional`, a.trigger.id, { field: 'inputs' }))
    }
  }
  const succ = (id: string): string[] => [...(a.out.get(id)?.values() ?? [])]
  for (const comp of loops(order.filter((id) => a.reachable.has(id)), succ)) {
    // A Wait, or a Request decision (a person answers it), keeps a loop from spinning
    if (comp.some((id) => a.nodes.get(id)?.kind === 'logic.wait' || a.nodes.get(id)?.kind === 'decide.request')) continue
    for (const id of order.filter((x) => comp.includes(x))) problems.push(err('this loop has no Wait in it', id))
  }
  for (const n of w.nodes) {
    if (!isNodeKind(n.kind) || !a.reachable.has(n.id)) continue
    const def = NODE_DEFS[n.kind]
    const scope = scopeFor(w, a, n.id)
    for (const f of def.expressions(n.config)) {
      // W7b: finding.* is this finding's in Work through findings' prompt, and nowhere else
      const fieldScope = n.kind === 'action.workFindings' && f.field === 'prompt' ? withFinding(scope) : scope
      const found = f.kind === 'expr' ? checkExpr(f.text, fieldScope, 'boolean') : f.kind === 'shell' ? checkShellTemplate(f.text, fieldScope) : checkTemplate(f.text, fieldScope)
      for (const p of found) problems.push(err(p.message, n.id, { field: f.field }))
    }
    // The step whose tab a Send prompt, a Run quick button in a step's tab, or (W7b) Work through findings in a step's tab
    // uses: `from`, or Work through findings' `stepFrom`
    const sessionField = n.kind === 'action.workFindings' ? 'stepFrom' : 'from'
    if (n.kind === 'action.sendPrompt' || ((n.kind === 'action.quickButton' || n.kind === 'action.workFindings') && n.config.where === 'step')) {
      const raw = n.config[sessionField]
      const from = a.nodes.get(String(raw))
      const named = typeof raw === 'string' && raw.trim() !== ''
      if (named && (!from || !SESSION_STEPS.includes(from.kind) || !a.succeededBefore.get(n.id)?.has(from.id))) {
        const who = n.kind === 'action.sendPrompt' ? 'Send prompt' : n.kind === 'action.quickButton' ? 'Run quick button' : 'Work through findings'
        problems.push(err(`${who} needs that Start agent, Start agents or Run quick button step to run before it on every path`, n.id, { field: sessionField }))
      }
      // W7a: a Start agents step has a tab per agent: `agent` picks one by its key
      if (named && from?.kind === 'action.startAgents') {
        const agent = typeof n.config.agent === 'string' ? n.config.agent : ''
        if (agent === '') problems.push(err(`${from.id} started several agents; choose which one this step uses`, n.id, { field: 'agent' }))
        else if (!startAgentsKeys(from.config).includes(agent)) problems.push(err(`${from.id} has no agent ${agent}`, n.id, { field: 'agent' }))
      }
    }
    // W7b: the steps whose findings it works through ran before it on every path (succeeded or not: a failed one's findings count)
    if (n.kind === 'action.workFindings' && Array.isArray(n.config.from)) {
      for (const id of n.config.from) {
        if (typeof id !== 'string' || id.trim() === '') continue
        const from = a.nodes.get(id)
        if (!from || !FINDING_STEPS.includes(from.kind) || !a.before.get(n.id)?.has(id)) {
          problems.push(err(`Work through findings needs ${id} to be a Start agent or Start agents step that runs before it on every path`, n.id, { field: 'from' }))
        }
      }
    }
    // Close sessions: the steps whose sessions it closes ran before it on every path (succeeded or not)
    if (n.kind === 'action.closeSessions' && Array.isArray(n.config.from)) {
      for (const id of n.config.from) {
        if (typeof id !== 'string' || id.trim() === '') continue
        const from = a.nodes.get(id)
        if (!from || !CLOSE_SESSION_STEPS.includes(from.kind) || !a.before.get(n.id)?.has(id)) {
          problems.push(err(`Close sessions needs ${id} to be a Start agent, Start agents or Work through findings step that runs before it on every path`, n.id, { field: 'from' }))
        }
      }
    }
    // W6b: a Return gives back what a Promote took: some Promote (any one) must run before it on every path, so
    // with every Promote taken out of the graph the trigger can't reach it. A Promote that failed and continued
    // still counts (the Return then fails at run time)
    if (n.kind === 'action.returnFromPrimary' && reachableWithout(a, 'action.promote').has(n.id)) {
      problems.push(err('Return from primary needs a Promote before it on every path', n.id))
    }
    if (n.kind === 'decide.ask' && Array.isArray(n.config.state)) {
      for (const path of n.config.state) {
        // Empty or spaced entries are the registry's "A State entry is empty" / "has spaces around it"
        if (typeof path !== 'string' || path.trim() === '' || path.trim() !== path) continue
        if (typeAt(scope, path.split('.')).type === undefined) problems.push(err(`${path} isn't available here`, n.id, { field: 'state' }))
      }
    }
    // A Run quick button in an earlier step's tab (W6a) is where that step was: its own check covers it (it ran
    // before on every path, so a worktree it needed is there here too); a Start agent's tab may be a Global one
    const inStepTab = n.kind === 'action.quickButton' && n.config.where === 'step'
    if (!inStepTab && needsWorktreeOf(n.kind, n.config)) {
      const wt = scope.kind === 'object' ? scope.fields.worktree : undefined
      if (wt?.nullable) {
        const how =
          a.trigger?.kind === 'trigger.schedule' ? 'pin one on the schedule'
          : a.trigger?.kind === 'trigger.ticket' ? 'start it from a linked ticket'
          : 'turn off "allow runs without a worktree"'
        problems.push(err(`needs a worktree: ${how} or add Create worktree before it`, n.id))
      }
    }
    // Run workflow: a target that needs a worktree, from a step where the run may have none
    if (n.kind === 'action.runWorkflow' && refs?.workflows) {
      const target = refs.workflows.find((t) => t.id === n.config.workflowId)
      const wt = scope.kind === 'object' ? scope.fields.worktree : undefined
      if (target && target.trigger === 'trigger.manual' && target.needsWorktree && wt?.nullable) {
        problems.push(err(`${target.name} runs on a worktree, and this run may have none: add Create worktree before it, or let ${target.name} run without one`, n.id, { field: 'workflowId' }))
      }
    }
  }
  if (refs) problems.push(...referenceProblems(w.nodes, refs, selfIdOf(draft)))
  return sortProblems(problems, order)
}

/** The draft's own id, when it has one (a stored workflow does, a new draft doesn't) */
function selfIdOf(draft: Graph): string | undefined {
  const id = (draft as unknown as { id?: unknown }).id
  return typeof id === 'string' ? id : undefined
}

/** The project settings a workflow's steps may name (W6a): the server's ProjectSettings and the renderer's project both fit */
export interface WorkflowRefSettings {
  terminalButtons?: WorkflowRefs['quickButtons']
  globalTerminalButtons?: WorkflowRefs['globalQuickButtons']
  sessionTypes?: WorkflowRefs['sessionTypes']
  customTags?: WorkflowRefs['customTags']
  /** The project's workflows, for Run workflow's target (absent: not checked) */
  workflows?: ReadonlyArray<{ id: string; name: string; inputs: WorkflowInput[]; nodes: readonly Pick<WorkflowNode, 'kind' | 'config'>[] }>
}

/**
 * The project's lists a workflow's steps may name (W6a): what a save, list_workflows' problems and the editor check
 * references against. Starting a run never does (a step naming a deleted one fails when it runs). W7c: `ticketProviders`,
 * the ticket providers on in the project (workflow.save's, from the plugin registry): absent, an any-ticket trigger's provider isn't checked
 */
export function workflowRefsOf(settings: WorkflowRefSettings, ticketProviders?: ReadonlyArray<TicketSearchProvider>): WorkflowRefs {
  return {
    quickButtons: settings.terminalButtons ?? [],
    globalQuickButtons: settings.globalTerminalButtons ?? [],
    // With their initialMessage: a typed Start agent with Wait needs a first message from its Prompt or its type
    sessionTypes: settings.sessionTypes ?? [],
    customTags: settings.customTags ?? [],
    ...(ticketProviders ? { ticketProviders } : {}),
    ...(settings.workflows ? { workflows: settings.workflows.map(runWorkflowTargetOf) } : {})
  }
}

/** A Run workflow step against the project's workflows: there, not this one, Run by hand, its inputs filled (error) and known (warning) */
function runWorkflowProblems(nodeId: string, c: Record<string, unknown>, workflows: NonNullable<WorkflowRefs['workflows']>, selfId: string | undefined): WorkflowProblem[] {
  if (c.workflowId === selfId) return [err("a workflow can't start itself", nodeId, { field: 'workflowId' })]
  const target = workflows.find((w) => w.id === c.workflowId)
  if (!target) return [err("that workflow isn't in this project", nodeId, { field: 'workflowId' })]
  if (target.trigger !== 'trigger.manual') {
    const how = target.trigger && isNodeKind(target.trigger) ? NODE_DEFS[target.trigger].label : 'no trigger'
    return [err(`${target.name} starts ${target.trigger ? how : 'with no trigger'}, not by hand: only Run by hand workflows can be started by another`, nodeId, { field: 'workflowId' })]
  }
  const out: WorkflowProblem[] = []
  const given = isObject(c.inputs) ? c.inputs : {}
  for (const d of target.inputs) {
    const v = given[d.key]
    const empty = v === undefined || (typeof v === 'string' && v.trim() === '')
    if (empty && d.required && d.type !== 'boolean') out.push(err(`Fill ${d.label}: ${target.name} needs it`, nodeId, { field: `inputs.${d.key}` }))
    else if (empty) continue
    else if (d.type === 'enum' && typeof v === 'string' && !v.includes('{{') && v.trim() !== '' && !(d.options ?? []).includes(v.trim())) {
      out.push(err(`${d.label} must be one of ${(d.options ?? []).join(', ')}`, nodeId, { field: `inputs.${d.key}` }))
    }
  }
  for (const key of Object.keys(given)) {
    if (!target.inputs.some((d) => d.key === key)) out.push({ severity: 'warning', nodeId, field: `inputs.${key}`, message: `${target.name} has no input ${key} any more` })
  }
  return out
}

/** W6a: steps naming a quick button, session type or custom tag the project doesn't have (validateWorkflow's, unsorted) */
export function referenceProblems(nodes: readonly WorkflowNode[], refs: WorkflowRefs, selfId?: string): WorkflowProblem[] {
  const out: WorkflowProblem[] = []
  for (const n of nodes) {
    const c = n.config
    if (n.kind === 'action.quickButton' && typeof c.buttonId === 'string' && c.buttonId !== '') {
      // The buttons under the tab it runs in: an earlier step's tab is a Global one when that step runs in Global
      const list = quickButtonListOf(nodes, n) === 'global' ? refs.globalQuickButtons : refs.quickButtons
      const button = list.find((b) => b.id === c.buttonId)
      if (!button) out.push(err("that quick button isn't in this project", n.id, { field: 'buttonId' }))
      else out.push(...buttonInputProblems(n.id, button.text, c.inputs))
    }
    // Run workflow: the workflow it starts (when the caller knows the project's workflows)
    if (n.kind === 'action.runWorkflow' && refs.workflows && typeof c.workflowId === 'string' && c.workflowId !== '') {
      out.push(...runWorkflowProblems(n.id, c, refs.workflows, selfId))
    }
    // A blank id is the registry's "Choose a session type, or none"
    if (n.kind === 'action.startAgent' && typeof c.sessionTypeId === 'string' && c.sessionTypeId.trim() !== '') {
      const type = refs.sessionTypes.find((t) => t.id === c.sessionTypeId)
      if (!type) out.push(err("that session type isn't in this project", n.id, { field: 'sessionTypeId' }))
      // No first message from either: the session starts idle, so a Wait on it could only time out
      else if (c.wait === true && blank(c.prompt) && blank(type.initialMessage)) {
        out.push(err(`${type.name} has no first message: give a Prompt, or turn off Wait`, n.id, { field: 'prompt' }))
      }
    }
    // W7b: the fixer's session type (a new tab only); its prompt is always given, so no first-message rule
    if (n.kind === 'action.workFindings' && c.where !== 'step' && typeof c.sessionTypeId === 'string' && c.sessionTypeId.trim() !== '') {
      if (!refs.sessionTypes.some((t) => t.id === c.sessionTypeId)) out.push(err("that session type isn't in this project", n.id, { field: 'sessionTypeId' }))
    }
    // W7a: each agent's session type, as Start agent's
    if (n.kind === 'action.startAgents') {
      startAgentsEntries(c).forEach(({ index: i, row: a }) => {
        if (typeof a.sessionTypeId !== 'string' || a.sessionTypeId.trim() === '') return
        const who = a.key !== '' ? a.key : `Agent ${i + 1}`
        const type = refs.sessionTypes.find((t) => t.id === a.sessionTypeId)
        if (!type) out.push(err(`${who}: that session type isn't in this project`, n.id, { field: `agents.${i}.sessionTypeId` }))
        else if (c.wait === true && blank(a.prompt) && blank(type.initialMessage)) {
          out.push(err(`${type.name} has no first message: give ${who} a Prompt, or turn off Wait`, n.id, { field: `agents.${i}.prompt` }))
        }
      })
    }
    // W7c: an any-ticket trigger's provider, against the project's ticket providers (when the caller knows them); a blank one is
    // the registry's "Choose a ticket provider that can search"
    if (n.kind === 'trigger.ticket' && ticketScopeOf(c) === 'any' && refs.ticketProviders) {
      const { provider } = ticketSearchFilter(c)
      const found = refs.ticketProviders.find((p) => p.id === provider)
      if (provider !== '' && !found) out.push({ severity: 'warning', nodeId: n.id, field: 'provider', message: "that ticket provider isn't on in this project" })
      else if (found && !found.canSearch) out.push(err(`${found.name} can't search tickets yet`, n.id, { field: 'provider' }))
    }
    if (n.kind === 'action.customTags') {
      for (const field of ['add', 'remove'] as const) {
        const gone = idList(c[field]).filter((id) => !refs.customTags.some((t) => t.id === id))
        if (gone.length) out.push({ severity: 'warning', nodeId: n.id, field, message: `a tag isn't in this project any more (${gone.join(', ')})` })
      }
    }
  }
  return out
}

const blank = (v: unknown): boolean => typeof v !== 'string' || v.trim() === ''

/** A Run quick button step's inputs against its button's {INPUT} names: each filled (error), none extra (warning) */
function buttonInputProblems(nodeId: string, text: string, inputs: unknown): WorkflowProblem[] {
  const out: WorkflowProblem[] = []
  const asked = templateInputs(text)
  const given = isObject(inputs) ? inputs : {}
  for (const name of asked) {
    const v = given[name]
    if (typeof v !== 'string' || v.trim() === '') out.push(err(`Fill ${name}: the quick button asks for it`, nodeId, { field: `inputs.${name}` }))
  }
  for (const name of Object.keys(given)) {
    if (!asked.includes(name)) out.push({ severity: 'warning', nodeId, field: `inputs.${name}`, message: `the quick button doesn't ask for ${name} any more` })
  }
  return out
}

/** Workflow-level first, then by node order, edge problems with their node */
function sortProblems(problems: WorkflowProblem[], order: string[]): WorkflowProblem[] {
  const rank = (p: WorkflowProblem): number => (p.nodeId === undefined ? -1 : order.indexOf(p.nodeId))
  return problems.map((p, i) => ({ p, i })).sort((x, y) => rank(x.p) - rank(y.p) || x.i - y.i).map((x) => x.p)
}

/** What the server can use to answer Decide steps in a project now (`workflow.decideStatus`) */
export interface DecideAvailability {
  /** The typesafe plugin is on and a key is set */
  jev: boolean
  /** Agents with the decide hook that are on in the project */
  agents: string[]
  /** The project's default agent, when it has the decide hook */
  defaultAgent: string | null
}

/**
 * Who answers a Decide step: Jev or an agent. `agent` is the agent that answers, or under Auto the
 * one that would answer if Jev fails; null only for a step set to plain Jev. An unknown provider
 * reads as Auto.
 */
export function resolveDecideProvider(config: Record<string, unknown>, availability: DecideAvailability): { provider: 'jev' | 'agent'; agent: string | null } {
  const setting = config.provider === 'jev' || config.provider === 'agent' ? config.provider : 'auto'
  const agent = typeof config.agent === 'string' && config.agent.trim() !== '' ? config.agent : (availability.defaultAgent ?? DEFAULT_AGENT_ID)
  if (setting === 'jev') return { provider: 'jev', agent: null }
  if (setting === 'auto' && availability.jev) return { provider: 'jev', agent }
  return { provider: 'agent', agent }
}

/**
 * The Decide steps' problems that depend on the server (a TypeSafe key, agents with the decide
 * hook), for the canvas only: the server doesn't refuse these, it fails the step when it runs.
 */
export function decideProblems(draft: Pick<Graph, 'nodes'>, availability: DecideAvailability): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  for (const n of draft.nodes) {
    if (n.kind !== 'decide.ask') continue
    const config = n.config ?? {}
    const { provider, agent } = resolveDecideProvider(config, availability)
    if (config.provider === 'jev' && !availability.jev) {
      problems.push({ severity: 'warning', nodeId: n.id, field: 'provider', message: JEV_NEEDS_KEY })
    }
    if (agent === null || availability.agents.includes(agent)) continue
    if (provider === 'agent') {
      // "pick an agent that can" only when another agent can; "use Jev" only when it has a key
      const jev = availability.jev ? 'use Jev' : 'add a TypeSafe key for Jev (Settings → Plugins → TypeSafe)'
      const message = availability.agents.some((a) => a !== agent)
        ? `${agent} can't answer decisions: pick an agent that can, or ${jev}`
        : `${agent} can't answer decisions on this server: ${jev}`
      problems.push({ severity: 'error', nodeId: n.id, field: 'agent', message })
    } else problems.push({ severity: 'warning', nodeId: n.id, field: 'agent', message: `if Jev fails, ${agent} can't answer instead` })
  }
  return problems
}

/** Control and formatting characters, as prWatch's checkName strips them */
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/
/** A status name as a tracker gives one: text, not blank, at most MAX_TICKET_STATUS characters, no control characters */
const isStatusName = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && Array.from(v).length <= MAX_TICKET_STATUS && !CONTROL_CHARS.test(v)
/** W7c: an any-ticket test event's `ticket` fields */
const TEST_TICKET_FIELDS = ['id', 'status', 'title', 'url']

/** A test event's fields per trigger kind (W3a): `workflow.run`'s `trigger` */
const TEST_FIELDS: Record<string, readonly string[]> = {
  'trigger.manual': [],
  'trigger.schedule': ['slot'],
  'trigger.pr': ['event', 'checks', 'comments'],
  'trigger.task': ['task'],
  'trigger.ticket': ['from', 'to', 'byWorkflow']
}
/** The largest time a Date can hold (milliseconds since 1970) */
const MAX_DATE = 8.64e15
/** A test event's task text, at most (a task's own limits) */
const TASK_FIELD_MAX: Record<'id' | 'title' | 'description' | 'branch', number> = { id: 80, title: 200, description: 20_000, branch: 250 }

/**
 * Checks a hand run's test event (`workflow.run`'s `trigger`) against the workflow's trigger (W3a):
 * its kind's fields with their types, nothing else. Run by hand takes none (absent or `{}`); the others
 * come back with `test: true`. A PR test event must be one of the trigger's events; a ticket test event's
 * `to` one of the trigger's To names and its `from` one of its From names (any name when From is empty).
 * W7c: an any-ticket trigger's test event is `{ticket: {id, status, title?, url?}}`, its status one of the trigger's statuses.
 */
export function checkTestTrigger(trigger: Pick<WorkflowNode, 'kind' | 'config'>, fields: unknown): { ok: true; trigger: RunTriggerFields } | { ok: false; problem: string } {
  const no = (problem: string): { ok: false; problem: string } => ({ ok: false, problem })
  const kind = trigger.kind
  if (!isTriggerKind(kind)) return no(`${kind} isn't a trigger`)
  if (fields !== undefined && !isObject(fields)) return no('the test event must be an object')
  const f: Record<string, unknown> = fields ?? {}
  // W7c: an any-ticket trigger's event is the ticket that entered
  const allowed = kind === 'trigger.ticket' && ticketScopeOf(trigger.config) === 'any' ? ['ticket'] : TEST_FIELDS[kind]
  for (const key of Object.keys(f)) if (!allowed.includes(key)) return no(`no test event field named ${key}`)
  switch (kind) {
    case 'trigger.manual':
      return { ok: true, trigger: { kind: 'manual', test: false } }
    case 'trigger.schedule': {
      const slot = f.slot
      if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot > MAX_DATE) return no('slot must be a date and time (milliseconds since 1970)')
      return { ok: true, trigger: { kind: 'schedule', test: true, slot } }
    }
    case 'trigger.pr': {
      const events = prTriggerEvents(trigger.config ?? {})
      if (events.length === 0) return no('this trigger has no events: pick at least one')
      const event = f.event
      if (typeof event !== 'string' || !(events as string[]).includes(event)) return no(`event must be one of this trigger's events: ${events.join(', ')}`)
      // Absent is the event's default; a field that is there (null included) must have its type
      const checks = f.checks === undefined ? [] : f.checks
      if (!Array.isArray(checks) || checks.length > MAX_FAILED_NAMES || checks.some((c) => typeof c !== 'string' || c.length > MAX_CHECK_NAME)) {
        return no(`checks must be a list of at most ${MAX_FAILED_NAMES} check names`)
      }
      // A real check's name is cleaned of these (prWatch's checkName)
      if ((checks as string[]).some((c) => CONTROL_CHARS.test(c))) return no("a check name can't have control characters")
      if (event !== 'checksFailed' && checks.length > 0) return no('checks only go with the checksFailed event')
      const comments = f.comments === undefined ? (event === 'comments' ? 1 : 0) : f.comments
      if (typeof comments !== 'number' || !Number.isSafeInteger(comments)) return no('comments must be a whole number')
      if (event === 'comments' && comments < 1) return no('comments must be a whole number from 1')
      if (event !== 'comments' && comments !== 0) return no('comments only go with the comments event')
      return { ok: true, trigger: { kind: 'pr', test: true, event: event as PrTriggerEvent, checks: [...(checks as string[])], comments } }
    }
    case 'trigger.task': {
      const t = f.task
      if (!isObject(t)) return no('task must be { id, title, description, branch }')
      for (const key of Object.keys(t)) if (!Object.hasOwn(TASK_FIELD_MAX, key)) return no(`no test event field named task.${key}`)
      for (const [key, max] of Object.entries(TASK_FIELD_MAX)) {
        const v = t[key]
        if (typeof v !== 'string' || v.length > max) return no(`task.${key} must be text of at most ${max} characters`)
      }
      return { ok: true, trigger: { kind: 'task', test: true, task: { id: t.id as string, title: t.title as string, description: t.description as string, branch: t.branch as string } } }
    }
    case 'trigger.ticket': {
      if (ticketScopeOf(trigger.config) === 'any') {
        const { statuses } = ticketSearchFilter(trigger.config ?? {})
        if (statuses.length === 0) return no('this trigger has no statuses: pick at least one')
        const t = f.ticket
        if (!isObject(t)) return no('ticket must be { id, status, title, url }')
        for (const key of Object.keys(t)) if (!TEST_TICKET_FIELDS.includes(key)) return no(`no test event field named ticket.${key}`)
        if (typeof t.id !== 'string' || t.id.trim() === '' || Array.from(t.id).length > MAX_RUN_TICKET_ID || CONTROL_CHARS.test(t.id)) {
          return no(`ticket.id must be an id of at most ${MAX_RUN_TICKET_ID} characters`)
        }
        if (!isStatusName(t.status) || !statuses.includes(t.status)) return no(`ticket.status must be one of this trigger's statuses: ${statuses.join(', ')}`)
        const title = t.title === undefined ? '' : t.title
        if (typeof title !== 'string' || Array.from(title).length > MAX_RUN_TICKET_TITLE) return no(`ticket.title must be text of at most ${MAX_RUN_TICKET_TITLE} characters`)
        const url = t.url === undefined ? '' : t.url
        if (typeof url !== 'string' || Array.from(url).length > MAX_RUN_TICKET_URL) return no(`ticket.url must be text of at most ${MAX_RUN_TICKET_URL} characters`)
        return { ok: true, trigger: { kind: 'ticket', test: true, scope: 'any', event: 'entered', ticket: { id: t.id.trim(), status: t.status, title, url } } }
      }
      const statuses = ticketTriggerStatuses(trigger.config ?? {})
      if (statuses.to.length === 0) return no('this trigger has no statuses: pick at least one')
      const { from, to } = f
      if (!isStatusName(from)) return no(`from must be a status name of at most ${MAX_TICKET_STATUS} characters`)
      if (!isStatusName(to)) return no(`to must be a status name of at most ${MAX_TICKET_STATUS} characters`)
      if (!statuses.to.includes(to)) return no(`to must be one of this trigger's statuses: ${statuses.to.join(', ')}`)
      if (statuses.from.length > 0 && !statuses.from.includes(from)) return no(`from must be one of this trigger's From statuses: ${statuses.from.join(', ')}`)
      const byWorkflow = f.byWorkflow === undefined ? false : f.byWorkflow
      if (typeof byWorkflow !== 'boolean') return no('byWorkflow must be true or false')
      return { ok: true, trigger: { kind: 'ticket', test: true, from, to, byWorkflow } }
    }
  }
}

/**
 * The Run dialog's test event prefill (W3a): a schedule's slot now; a PR's first event (checks ["build"]
 * when it is checksFailed, 1 comment when comments); a sample task on the subject's branch; a ticket's
 * first From name (else "In Progress") to its first To name (else "In Review"), not by a workflow (W3c).
 * Run by hand: none.
 */
export function sampleTrigger(trigger: Pick<WorkflowNode, 'kind' | 'config'>, now: number, subjectBranch: string | null): Record<string, unknown> {
  switch (trigger.kind) {
    case 'trigger.schedule':
      return { slot: now }
    case 'trigger.pr': {
      const event = prTriggerEvents(trigger.config ?? {})[0] ?? 'checksFailed'
      return { event, checks: event === 'checksFailed' ? ['build'] : [], comments: event === 'comments' ? 1 : 0 }
    }
    case 'trigger.task':
      return { task: { id: 'sample', title: 'Sample task', description: '', branch: subjectBranch ?? '' } }
    case 'trigger.ticket': {
      // W7c: a sample ticket in the trigger's first status
      if (ticketScopeOf(trigger.config) === 'any') {
        return { ticket: { id: 'SAMPLE-1', status: ticketSearchFilter(trigger.config ?? {}).statuses[0] ?? 'Todo', title: 'Sample ticket', url: '' } }
      }
      const statuses = ticketTriggerStatuses(trigger.config ?? {})
      return { from: statuses.from[0] ?? 'In Progress', to: statuses.to[0] ?? 'In Review', byWorkflow: false }
    }
    default:
      return {}
  }
}
