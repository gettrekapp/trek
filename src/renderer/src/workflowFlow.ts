// src/renderer/src/workflowFlow.ts
// The graph as React Flow draws it — a card per step, a line per connection — and a run's marks
// for the canvas's run mode. Pure: these are React Flow's node and edge shapes written out, so the
// tests need no React Flow. Connections React Flow can't draw (to a step that is gone or unknown, from
// a port the step doesn't have, into the trigger) are left out: the problems strip lists them.
import type { BoardColor, StepRecord, StepStatus, WorkflowProblem, WorkflowRefs, WorkflowRun } from '../../shared/model/workflows.ts'
import type { NodeGroup } from '../../shared/workflows/registry.ts'
import { NODE_DEFS, isNodeKind, portsOf } from '../../shared/workflows/registry.ts'
import { reachableSteps } from '../../shared/workflows/validate.ts'
import { shownStepStatus } from '../../shared/workflows/runs.ts'
import { stepServerText } from '../../shared/workflows/workerSteps.ts'
import type { Graph } from './workflowGraph.ts'
import { nodeSummary, type MissingRef } from './workflows.ts'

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
  /** On a run's graph: what the step decided (`bug · 0.82`); absent elsewhere */
  result?: string
  /** On a run's graph: how many times the step ran, when a loop brought the run back to it (2 or more); absent elsewhere */
  runs?: number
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

/** `refs` (W6a): the project's lists, so a card names its quick button, session type or tags; `missing`: nodeSummary's */
export function flowNodes(
  graph: Graph, problems: readonly WorkflowProblem[], status?: ReadonlyMap<string, StepStatus>, result?: ReadonlyMap<string, string>, refs?: WorkflowRefs,
  missing: MissingRef = 'notFound'
): FlowNode[] {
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
        summary: known ? nodeSummary(n, refs, missing, graph.nodes) : 'A step this version of Trek does not know',
        ports: known ? portsOf(n) : [],
        hasInput: !trigger,
        unreachable: !trigger && !reachable.has(n.id),
        errors: mine.filter((p) => p.severity === 'error').length,
        warnings: mine.filter((p) => p.severity === 'warning').length,
        status: status?.get(n.id) ?? null,
        ...(result?.has(n.id) ? { result: result.get(n.id) as string } : {})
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
  /** nodeId → its last live record's status */
  status: Map<string, StepStatus>
  /** The edges the run took: a live record's port to the next live record's step */
  taken: Set<string>
  /** nodeId → what its last record decided (Decide steps that answered, Request decision steps answered or timed out) */
  result: Map<string, string>
  /** nodeId → how many live records it has: more than 1 when a loop brought the run back to it */
  runs: Map<string, number>
}

/** A Decide step's outputs as its card says them: `bug · 0.82`; `no answer` for an invalid agent reply sent to low_confidence; null when it gave none */
function decisionResult(outputs: Record<string, unknown> | undefined): string | null {
  if (!outputs || !('answer' in outputs)) return null
  const { answer, confidence } = outputs
  if (answer === null) return 'no answer'
  if (typeof answer !== 'string') return null
  return typeof confidence === 'number' && Number.isFinite(confidence) ? `${answer} · ${confidence.toFixed(2)}` : answer
}

/** A Request decision step's outputs as its card says them: the key picked, or `timed out`; null while it waits */
function requestResult(outputs: Record<string, unknown> | undefined): string | null {
  if (!outputs || typeof outputs.answer !== 'string') return null
  return outputs.answer === 'timeout' && outputs.answeredBy === '' ? 'timed out' : outputs.answer
}

export function runMarks(run: Pick<WorkflowRun, 'snapshot' | 'steps'> & Partial<Pick<WorkflowRun, 'wait'>>): RunMarks {
  const status = new Map<string, StepStatus>()
  const result = new Map<string, string>()
  const runs = new Map<string, number>()
  // Run handling: a set-aside record (retried, or from a Run from here point on) no longer counts: it marks no card,
  // adds nothing to ×N, and the path runs between live records only
  const live: StepRecord[] = []
  for (const [i, s] of run.steps.entries()) {
    if (s.setAside === true) continue
    live.push(s)
    status.set(s.nodeId, shownStepStatus(s, i === run.steps.length - 1 ? run.wait : undefined))
    runs.set(s.nodeId, (runs.get(s.nodeId) ?? 0) + 1)
    const own = s.kind === 'decide.ask' ? decisionResult(s.outputs) : s.kind === 'decide.request' ? requestResult(s.outputs) : null
    const text = [own, stepServerText(s)].filter(Boolean).join(' · ') || null
    if (text !== null) result.set(s.nodeId, text)
    else result.delete(s.nodeId)
  }
  const taken = new Set<string>()
  for (let i = 0; i + 1 < live.length; i++) {
    const a = live[i]
    const b = live[i + 1]
    if (!a.port) continue
    const e = run.snapshot.edges.find((x) => x.from.node === a.nodeId && x.from.port === a.port && x.to.node === b.nodeId)
    if (e) taken.add(e.id)
  }
  return { status, taken, result, runs }
}

export type NoteCardData = { boardId: string; text: string; color: BoardColor; editable: boolean }
export type FrameCardData = { boardId: string; label: string; color: BoardColor; editable: boolean }

export interface BoardFlowNode {
  id: string
  type: 'note' | 'frame'
  position: { x: number; y: number }
  width: number
  height: number
  /** Frames sit behind steps (-1), notes above them (1) */
  zIndex: number
  /** Frames are dragged by their label bar only, so edges and steps inside stay clickable */
  dragHandle?: string
  deletable: boolean
  data: NoteCardData | FrameCardData
}

/** The board's React Flow nodes: frames first (behind), then notes. `editable`: false when offline */
export function boardFlowNodes(graph: Pick<Graph, 'nodes' | 'edges'> & Partial<Pick<Graph, 'notes' | 'frames'>>, editable: boolean): BoardFlowNode[] {
  return [
    ...(graph.frames ?? []).map((f): BoardFlowNode => ({
      id: `frame:${f.id}`, type: 'frame', position: { ...f.position }, width: f.size.w, height: f.size.h, zIndex: -1, dragHandle: '.wf-frame-head',
      deletable: editable, data: { boardId: f.id, label: f.label, color: f.color, editable }
    })),
    ...(graph.notes ?? []).map((n): BoardFlowNode => ({
      id: `note:${n.id}`, type: 'note', position: { ...n.position }, width: n.size.w, height: n.size.h, zIndex: 1,
      deletable: editable, data: { boardId: n.id, text: n.text, color: n.color, editable }
    }))
  ]
}
