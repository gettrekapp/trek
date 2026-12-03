// src/renderer/src/workflowFlow.ts
// The graph as React Flow draws it — a card per step, a line per connection — and a run's marks
// for the read-only run graph. Pure: these are React Flow's node and edge shapes written out, so the
// tests need no React Flow. Connections React Flow can't draw (to a step that is gone or unknown, from
// a port the step doesn't have, into the trigger) are left out: the problems strip lists them.
import type { StepStatus, WorkflowProblem, WorkflowRun } from '../../shared/model/workflows.ts'
import type { NodeGroup } from '../../shared/workflows/registry.ts'
import { NODE_DEFS, isNodeKind, portsOf } from '../../shared/workflows/registry.ts'
import { reachableSteps } from '../../shared/workflows/validate.ts'
import type { Graph } from './workflowGraph.ts'
import { nodeSummary } from './workflows.ts'

/** A step card's data. A type alias, not an interface: React Flow's node data must be a plain record. */
export type StepCardData = {
  nodeId: string
  label: string
  group: NodeGroup | 'unknown'
  summary: string
  /** Its output ports, in order (with `error` when on error = route) */
  ports: string[]
  /** Every step but the trigger can be led into */
  hasInput: boolean
  /** Not the trigger, and the trigger can't reach it: the run never gets there */
  unreachable: boolean
  errors: number
  warnings: number
  /** On a run's graph: its last record's status; null when the run never reached it, and in the editor */
  status: StepStatus | null
}

export interface FlowNode {
  id: string
  type: 'step'
  position: { x: number; y: number }
  data: StepCardData
  /** The trigger is not */
  deletable: boolean
}

export interface FlowEdge {
  id: string
  source: string
  sourceHandle: string
  target: string
  /** The port's name, where its step has more than one way out */
  label?: string
  /** `taken` (a run went this way), `port-error` (an error route) */
  className?: string
}

export function flowNodes(graph: Graph, problems: readonly WorkflowProblem[], status?: ReadonlyMap<string, StepStatus>): FlowNode[] {
  const reachable = reachableSteps(graph)
  return graph.nodes.map((n): FlowNode => {
    const known = isNodeKind(n.kind)
    const trigger = known && NODE_DEFS[n.kind].group === 'trigger'
    const mine = problems.filter((p) => p.nodeId === n.id)
    return {
      id: n.id,
      type: 'step',
      position: n.position,
      deletable: !trigger,
      data: {
        nodeId: n.id,
        label: known ? NODE_DEFS[n.kind].label : String(n.kind),
        group: known ? NODE_DEFS[n.kind].group : 'unknown',
        summary: known ? nodeSummary(n) : 'A step this version of Trek does not know',
        ports: known ? portsOf(n) : [],
        hasInput: !trigger,
        unreachable: !trigger && !reachable.has(n.id),
        errors: mine.filter((p) => p.severity === 'error').length,
        warnings: mine.filter((p) => p.severity === 'warning').length,
        status: status?.get(n.id) ?? null
      }
    }
  })
}

export function flowEdges(graph: Graph, taken?: ReadonlySet<string>): FlowEdge[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const out: FlowEdge[] = []
  for (const e of graph.edges) {
    const from = byId.get(e.from.node)
    const to = byId.get(e.to.node)
    if (!from || !to || !isNodeKind(from.kind) || !isNodeKind(to.kind)) continue
    if (NODE_DEFS[to.kind].group === 'trigger') continue
    const ports = portsOf(from)
    if (!ports.includes(e.from.port)) continue
    const classes = [e.from.port === 'error' ? 'port-error' : '', taken?.has(e.id) ? 'taken' : ''].filter((c) => c !== '')
    out.push({
      id: e.id,
      source: e.from.node,
      sourceHandle: e.from.port,
      target: e.to.node,
      ...(ports.length > 1 ? { label: e.from.port } : {}),
      ...(classes.length > 0 ? { className: classes.join(' ') } : {})
    })
  }
  return out
}

export interface RunMarks {
  /** nodeId → its last record's status */
  status: Map<string, StepStatus>
  /** The edges the run took: a record's port to the next record's step */
  taken: Set<string>
}

export function runMarks(run: Pick<WorkflowRun, 'snapshot' | 'steps'>): RunMarks {
  const status = new Map<string, StepStatus>()
  for (const s of run.steps) status.set(s.nodeId, s.status)
  const taken = new Set<string>()
  for (let i = 0; i + 1 < run.steps.length; i++) {
    const a = run.steps[i]
    const b = run.steps[i + 1]
    if (!a.port) continue
    const e = run.snapshot.edges.find((x) => x.from.node === a.nodeId && x.from.port === a.port && x.to.node === b.nodeId)
    if (e) taken.add(e.id)
  }
  return { status, taken }
}
