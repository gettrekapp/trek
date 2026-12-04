// Workflow graph validation (PROTOCOL.md, "Workflows"): the structure, the loops, and each node's
// expressions against the properties guaranteed to reach it. Shared by the server (save, run) and
// the canvas (problems strip, inspector autocomplete).
import type { PropertyType, Workflow, WorkflowNode, WorkflowProblem } from '../model/workflows.ts'
import { T, baseScope, typeAt } from './properties.ts'
import { checkExpr } from './expr.ts'
import { checkShellTemplate, checkTemplate } from './template.ts'
import { NODE_DEFS, isNodeKind, portsOf } from './registry.ts'
import { DEFAULT_AGENT_ID } from '../plugins/agents.ts'
import { JEV_NEEDS_KEY } from './decide.ts'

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
  let worktreeRequired = a.trigger?.config.allowNoWorktree !== true
  for (const id of ran) {
    const n = a.nodes.get(id)!
    const def = NODE_DEFS[n.kind]
    const outs = Object.fromEntries(Object.entries(def.outputs(n.config)).map(([k, t]) => [k, ok.has(id) ? t : T.nullable(t)]))
    steps[id] = { ...outs, error: T.nullable(T.string) }
    if (def.setsSubject && ok.has(id)) worktreeRequired = true
  }
  return baseScope({ worktreeRequired, inputs: w.inputs, steps })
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

export function validateWorkflow(draft: Graph): WorkflowProblem[] {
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
      const found = f.kind === 'expr' ? checkExpr(f.text, scope, 'boolean') : f.kind === 'shell' ? checkShellTemplate(f.text, scope) : checkTemplate(f.text, scope)
      for (const p of found) problems.push(err(p.message, n.id, { field: f.field }))
    }
    if (n.kind === 'action.sendPrompt') {
      const from = a.nodes.get(String(n.config.from))
      const named = typeof n.config.from === 'string' && n.config.from.trim() !== ''
      if (named && (!from || from.kind !== 'action.startAgent' || !a.succeededBefore.get(n.id)?.has(from.id))) {
        problems.push(err('Send prompt needs that Start agent step to run before it on every path', n.id, { field: 'from' }))
      }
    }
    if (n.kind === 'decide.ask' && Array.isArray(n.config.state)) {
      for (const path of n.config.state) {
        // Empty or spaced entries are the registry's "A State entry is empty" / "has spaces around it"
        if (typeof path !== 'string' || path.trim() === '' || path.trim() !== path) continue
        if (typeAt(scope, path.split('.')).type === undefined) problems.push(err(`${path} isn't available here`, n.id, { field: 'state' }))
      }
    }
    if (def.needsWorktree) {
      const wt = scope.kind === 'object' ? scope.fields.worktree : undefined
      if (wt?.nullable) problems.push(err('needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it', n.id))
    }
  }
  return sortProblems(problems, order)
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
