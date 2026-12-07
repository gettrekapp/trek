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
    sessionTypes: (s.sessionTypes ?? []).map((t) => ({ id: t.id, name: t.name }))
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

const problemOut = (p: WorkflowProblem) => ({
  severity: p.severity, message: p.message, ...(p.nodeId ? { nodeId: p.nodeId } : {}), ...(p.edgeId ? { edgeId: p.edgeId } : {}), ...(p.field ? { field: p.field } : {})
})

/** get_workflow: the definition as stored (so get → save changes nothing), every problem, the last run */
export function describeWorkflowFull(w: Workflow, project: Project) {
  const trigger = triggerOf(w)
  const problems = [...validateWorkflow(w), ...referenceProblems(w.nodes, workflowRefsOf(project.settings))].map(problemOut)
  return {
    id: w.id, version: w.version, name: w.name, description: w.description ?? '', enabled: w.enabled,
    trigger: trigger ? trigger.slice('trigger.'.length) : null,
    inputs: w.inputs, nodes: w.nodes, edges: w.edges, settings: w.settings, problems,
    lastRun: w.lastRun ? { id: w.lastRun.id, status: w.lastRun.status, startedAt: iso(w.lastRun.startedAt) } : null,
    ...(w.lastTriggerProblem ? { lastTriggerProblem: { at: iso(w.lastTriggerProblem.at), text: w.lastTriggerProblem.text } } : {})
  }
}
