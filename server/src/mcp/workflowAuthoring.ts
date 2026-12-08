// Workflow authoring over MCP (get_workflow, save_workflow, describe_workflow_steps): the step catalog, a workflow's
// full definition, and the draft a save sends. Pure; workflow.save / workflow.delete keep every rule.
import type { Project } from '../../../src/shared/model/types'
import type { NodeKind, Workflow, WorkflowProblem } from '../../../src/shared/model/workflows.ts'
import { WRITE_KINDS } from '../../../src/shared/model/workflows.ts'
import { DEFAULT_WORKTREE_TAGS } from '../../../src/shared/types.ts'
import { NODE_DEFS, isNodeKind, needsWorktreeOf } from '../../../src/shared/workflows/registry.ts'
import { typeLabel } from '../../../src/shared/workflows/properties.ts'
import { STEP_DOCS, STEP_RULES } from '../../../src/shared/workflows/stepDocs.ts'
import { referenceProblems, validateWorkflow, workflowRefsOf } from '../../../src/shared/workflows/validate.ts'
import { codedError } from '../errors.ts'
import { triggerOf } from './workflows.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)
const iso = (ms: number): string => new Date(ms).toISOString()
const WRITE_NOTE = 'Needs a ticket or PR provider that can write (the server offers workflowWrites); otherwise the step fails when it runs.'

/** The ids a step's config names that an agent can't read elsewhere: repositories, tags, quick buttons, session types */
function projectIds(project: Project) {
  const s = project.settings
  return {
    repositories: project.repositories.map((r) => ({ id: r.id, name: r.name })),
    worktreeTags: (s.worktreeTags ?? DEFAULT_WORKTREE_TAGS).map((t) => ({ id: t.id, name: t.name })),
    customTags: (s.customTags ?? []).map((t) => ({ id: t.id, name: t.name })),
    quickButtons: (s.terminalButtons ?? []).map((b) => ({ id: b.id, label: b.label })),
    globalQuickButtons: (s.globalTerminalButtons ?? []).map((b) => ({ id: b.id, label: b.label })),
    sessionTypes: (s.sessionTypes ?? []).map((t) => ({ id: t.id, name: t.name })),
    // Run workflow's targets: the Run by hand workflows
    workflows: (project.workflows ?? []).filter((w) => triggerOf(w) === 'trigger.manual').map((w) => ({ id: w.id, name: w.name }))
  }
}

function stepDetail(kind: NodeKind) {
  const def = NODE_DEFS[kind]
  const doc = STEP_DOCS[kind]
  const ex = doc.example
  return {
    kind, group: def.group, label: def.label, summary: doc.summary, fields: doc.fields,
    ports: def.ports(ex), optionalPorts: def.optionalPorts?.(ex) ?? [],
    outputs: Object.fromEntries(Object.entries(def.outputs(ex)).map(([k, t]) => [k, typeLabel(t)])),
    needsWorktree: needsWorktreeOf(kind, ex), sideEffects: def.sideEffects, waits: def.waits(ex),
    example: ex,
    ...((WRITE_KINDS as readonly string[]).includes(kind) ? { note: WRITE_NOTE } : {})
  }
}

/** describe_workflow_steps: the index, the rules and the project's ids; with `kinds`, those kinds in full */
export function describeSteps(kinds: unknown, project: Project) {
  if (kinds === undefined || kinds === null) {
    const steps = (Object.keys(NODE_DEFS) as NodeKind[]).map((kind) => ({ kind, group: NODE_DEFS[kind].group, label: NODE_DEFS[kind].label, summary: STEP_DOCS[kind].summary }))
    return { steps, rules: STEP_RULES, project: projectIds(project) }
  }
  if (!Array.isArray(kinds) || kinds.length === 0 || kinds.some((k) => typeof k !== 'string')) throw bad('kinds must be a list of step kinds, such as ["action.shell", "logic.if"]')
  const unknown = kinds.filter((k) => !isNodeKind(k))
  if (unknown.length > 0) throw bad(`unknown step kinds: ${unknown.join(', ')}; call describe_workflow_steps without kinds for the list`)
  return { steps: [...new Set(kinds as NodeKind[])].map(stepDetail) }
}

export const problemOut = (p: WorkflowProblem) => ({
  severity: p.severity, message: p.message, ...(p.nodeId ? { nodeId: p.nodeId } : {}), ...(p.edgeId ? { edgeId: p.edgeId } : {}), ...(p.field ? { field: p.field } : {})
})

/** get_workflow: the definition as stored (so get → save changes nothing), every problem, the last run */
export function describeWorkflowFull(w: Workflow, project: Project) {
  const trigger = triggerOf(w)
  const problems = [...validateWorkflow(w), ...referenceProblems(w.nodes, workflowRefsOf({ ...project.settings, workflows: project.workflows ?? [] }), w.id)].map(problemOut)
  return {
    id: w.id, version: w.version, name: w.name, description: w.description ?? '', enabled: w.enabled,
    trigger: trigger ? trigger.slice('trigger.'.length) : null,
    inputs: w.inputs, nodes: w.nodes, edges: w.edges, settings: w.settings, notes: w.notes ?? [], frames: w.frames ?? [], problems,
    lastRun: w.lastRun ? { id: w.lastRun.id, status: w.lastRun.status, startedAt: iso(w.lastRun.startedAt) } : null,
    ...(w.lastTriggerProblem ? { lastTriggerProblem: { at: iso(w.lastTriggerProblem.at), text: w.lastTriggerProblem.text } } : {})
  }
}

const COLUMN = 280
const ROW = 160
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const hasPosition = (n: Record<string, unknown>): boolean =>
  isRecord(n.position) && Number.isFinite(n.position.x) && Number.isFinite(n.position.y)

/** Edge ids where missing: `<from>-<port>` (the canvas's edgeIdOf), then `-2`, `-3`… when taken */
export function edgeIdsFilled(edges: unknown[]): unknown[] {
  const taken = new Set(edges.flatMap((e) => (isRecord(e) && typeof e.id === 'string' && e.id !== '' ? [e.id] : [])))
  return edges.map((e) => {
    if (!isRecord(e) || (e.id !== undefined && e.id !== '')) return e
    const from = isRecord(e.from) ? e.from : {}
    const base = `${String(from.node)}-${String(from.port)}`
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
    taken.add(id)
    return { ...e, id }
  })
}

/**
 * Positions for nodes without one: column = steps from the trigger (breadth-first, so loops are fine), rows in
 * the order reached; unreachable nodes in the column after the last. When some nodes have positions, the laid-out
 * ones start a row below the lowest of them.
 */
export function layoutMissing(nodes: unknown[], edges: unknown[]): unknown[] {
  const records = nodes.filter(isRecord)
  const missing = records.filter((n) => !hasPosition(n))
  if (missing.length === 0) return nodes
  const next = new Map<string, string[]>()
  for (const e of edges) {
    if (!isRecord(e) || !isRecord(e.from) || !isRecord(e.to)) continue
    const from = String(e.from.node)
    next.set(from, [...(next.get(from) ?? []), String(e.to.node)])
  }
  const column = new Map<string, number>()
  const trigger = records.find((n) => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger')
  const queue: string[] = trigger ? [String(trigger.id)] : []
  if (trigger) column.set(String(trigger.id), 0)
  while (queue.length > 0) {
    const id = queue.shift()!
    for (const to of next.get(id) ?? []) {
      if (column.has(to)) continue
      column.set(to, column.get(id)! + 1)
      queue.push(to)
    }
  }
  const lastColumn = Math.max(-1, ...column.values())
  const given = records.filter(hasPosition).map((n) => (n.position as { y: number }).y)
  const top = given.length > 0 ? Math.max(...given) + ROW : 0
  const rows = new Map<number, number>()
  const placed = new Map<unknown, { x: number; y: number }>()
  // Rows in the order reached: by column, then by the breadth-first order the map kept
  const reached = new Map([...column.keys()].map((id, i) => [id, i]))
  const colOf = (n: Record<string, unknown>): number => column.get(String(n.id)) ?? lastColumn + 1
  const order = [...missing].sort((a, b) => colOf(a) - colOf(b) || (reached.get(String(a.id)) ?? 0) - (reached.get(String(b.id)) ?? 0))
  for (const n of order) {
    const col = colOf(n)
    const row = rows.get(col) ?? 0
    rows.set(col, row + 1)
    placed.set(n, { x: col * COLUMN, y: top + row * ROW })
  }
  return nodes.map((n) => (placed.has(n) ? { ...(n as Record<string, unknown>), position: placed.get(n) } : n))
}

/**
 * save_workflow's draft for workflow.save. `enabled`: off on a create, the stored value on an update (`askedOther`:
 * the agent asked for something else). `settings` and `inputs` left out: the defaults, or the stored ones.
 * Positions and edge ids filled where missing. Every other check is workflow.save's.
 */
export function prepareDraft(raw: unknown, stored: Workflow | undefined): { draft: Record<string, unknown>; askedOther: boolean } {
  if (!isRecord(raw)) throw bad('workflow is required: the whole definition, as get_workflow returns it (without id to create one)')
  const enabled = stored ? stored.enabled : false
  const askedOther = raw.enabled !== undefined && raw.enabled !== enabled
  const edges = Array.isArray(raw.edges) ? edgeIdsFilled(raw.edges) : raw.edges
  const nodes = Array.isArray(raw.nodes) ? layoutMissing(raw.nodes, Array.isArray(edges) ? edges : []) : raw.nodes
  const { id: rawId, version: _v, createdAt: _c, updatedAt: _u, lastRun: _l, lastTriggerProblem: _p, problems: _pr, trigger: _t, ...rest } = raw
  return {
    draft: {
      ...rest, ...(rawId === null ? {} : rawId === undefined ? {} : { id: rawId }), enabled, nodes, edges,
      settings: raw.settings ?? stored?.settings ?? { concurrency: 'queue' },
      inputs: raw.inputs ?? stored?.inputs ?? []
    },
    askedOther
  }
}
