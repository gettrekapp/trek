// Workflows on the server: the input checks and the list mutations (PROTOCOL.md, "Workflows").
// Pure functions; the handlers apply them to the project. A save keeps a workflow with graph
// problems (autosave works mid-edit) but stores it disabled while any is an error.
import type { ProjectSettings } from '../../../src/shared/model/types.ts'
import type { Workflow, WorkflowEdge, WorkflowInput, WorkflowInputDraft, WorkflowNode, WorkflowProblem, WorkflowRefs, WorkflowSettings } from '../../../src/shared/model/workflows.ts'
import {
  MAX_NODE_CONFIG, MAX_WORKFLOWS, MAX_WORKFLOW_DESCRIPTION, MAX_WORKFLOW_EDGES, MAX_WORKFLOW_INPUTS, MAX_WORKFLOW_NAME, MAX_WORKFLOW_NODES
} from '../../../src/shared/model/workflows.ts'
import { isNodeKind } from '../../../src/shared/workflows/registry.ts'
import { hasErrors, validateWorkflow } from '../../../src/shared/workflows/validate.ts'
import { deepEqual } from '../../../src/shared/sync/jsonDiff.ts'
import { codedError } from '../errors.ts'
import { withScheduleState } from './schedule.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const NODE_ID = /^[A-Za-z][A-Za-z0-9_]{0,39}$/
const INPUT_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/

function checkNode(raw: unknown, i: number): WorkflowNode {
  if (!isRecord(raw)) throw bad(`nodes[${i}] must be an object`)
  const id = raw.id
  if (typeof id !== 'string' || !NODE_ID.test(id)) throw bad(`node id "${String(id)}" must be a letter then letters, digits or _ (at most 40)`)
  if (!isNodeKind(raw.kind)) throw bad(`node ${id}: unknown kind ${String(raw.kind)}`)
  const pos = raw.position
  if (!isRecord(pos) || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) throw bad(`node ${id}: position must be { x, y } numbers`)
  if (!isRecord(raw.config)) throw bad(`node ${id}: config must be an object`)
  let size: number
  try {
    size = JSON.stringify(raw.config).length
  } catch {
    throw bad(`node ${id}: config is not plain JSON`)
  }
  if (size > MAX_NODE_CONFIG) throw bad(`node ${id}: config is over ${MAX_NODE_CONFIG} characters as JSON`)
  if (raw.onError !== undefined && raw.onError !== 'fail' && raw.onError !== 'continue' && raw.onError !== 'route') {
    throw bad(`node ${id}: onError must be fail, continue or route`)
  }
  return {
    id, kind: raw.kind, position: { x: pos.x as number, y: pos.y as number }, config: structuredClone(raw.config),
    ...(raw.onError !== undefined && raw.onError !== 'fail' ? { onError: raw.onError } : {})
  }
}

function checkEdge(raw: unknown, i: number): WorkflowEdge {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '' || raw.id.length > 80) throw bad(`edges[${i}] needs an id of 1–80 characters`)
  const from = raw.from
  const to = raw.to
  if (!isRecord(from) || typeof from.node !== 'string' || typeof from.port !== 'string' || !isRecord(to) || typeof to.node !== 'string') {
    throw bad(`edge ${raw.id} must be { from: { node, port }, to: { node } }`)
  }
  if (!NODE_ID.test(from.node) || !NODE_ID.test(to.node)) throw bad(`edge ${raw.id}: node ids must be a letter then letters, digits or _ (at most 40)`)
  if (from.port === '' || from.port.length > 40) throw bad(`edge ${raw.id}: port must be 1–40 characters`)
  return { id: raw.id, from: { node: from.node, port: from.port }, to: { node: to.node } }
}

function checkInputDef(raw: unknown, i: number): WorkflowInput {
  if (!isRecord(raw)) throw bad(`inputs[${i}] must be an object`)
  const key = raw.key
  if (typeof key !== 'string' || !INPUT_KEY.test(key)) throw bad(`input key "${String(key)}" must be a lowercase letter then letters, digits or _ (at most 40)`)
  const label = typeof raw.label === 'string' ? raw.label.trim() : ''
  if (label === '' || label.length > 80) throw bad(`input ${key}: label must be 1–80 characters`)
  if (raw.type !== 'string' && raw.type !== 'number' && raw.type !== 'boolean' && raw.type !== 'enum') throw bad(`input ${key}: type must be string, number, boolean or enum`)
  if (typeof raw.required !== 'boolean') throw bad(`input ${key}: required must be true or false`)
  if (raw.type !== 'enum') return { key, label, type: raw.type, required: raw.required }
  const options = raw.options
  if (!Array.isArray(options) || options.length < 1 || options.length > 50 || options.some((o) => typeof o !== 'string' || o === '' || o.length > 80) || new Set(options).size !== options.length) {
    throw bad(`input ${key}: an enum needs 1–50 distinct options`)
  }
  return { key, label, type: 'enum', options: [...options], required: raw.required }
}

function checkSettings(raw: unknown): WorkflowSettings {
  if (!isRecord(raw)) throw bad('settings must be an object')
  if (raw.concurrency !== 'parallel' && raw.concurrency !== 'skip' && raw.concurrency !== 'queue') throw bad('settings.concurrency must be parallel, skip or queue')
  const provider = raw.decideProvider
  if (provider === undefined) return { concurrency: raw.concurrency }
  if (provider !== 'auto' && provider !== 'jev' && provider !== 'agent') throw bad('settings.decideProvider must be auto, jev or agent')
  // Kept as given and absent when absent: an unchanged save of a workflow from before W2a changes nothing
  return { concurrency: raw.concurrency, decideProvider: provider }
}

const list = <T>(raw: unknown, field: string, max: number, check: (v: unknown, i: number) => T): T[] => {
  if (!Array.isArray(raw) || raw.length > max) throw bad(`${field} must be a list of at most ${max}`)
  return raw.map(check)
}

const unique = (ids: string[], what: string): void => {
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) throw bad(`${what} "${id}" is used twice`)
    seen.add(id)
  }
}

export function checkWorkflowInput(raw: unknown): WorkflowInputDraft {
  if (!isRecord(raw)) throw bad('workflow must be an object')
  if (raw.id !== undefined && (typeof raw.id !== 'string' || raw.id === '' || raw.id.length > 80)) throw bad('id must be 1–80 characters')
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (name === '' || name.length > MAX_WORKFLOW_NAME) throw bad(`name must be 1–${MAX_WORKFLOW_NAME} characters`)
  const description = typeof raw.description === 'string' ? raw.description.trim() : raw.description === undefined ? '' : null
  if (description === null || description.length > MAX_WORKFLOW_DESCRIPTION) throw bad(`description must be text of at most ${MAX_WORKFLOW_DESCRIPTION} characters`)
  if (typeof raw.enabled !== 'boolean') throw bad('enabled must be true or false')
  const nodes = list(raw.nodes, 'nodes', MAX_WORKFLOW_NODES, checkNode)
  unique(nodes.map((n) => n.id), 'node id')
  const edges = list(raw.edges, 'edges', MAX_WORKFLOW_EDGES, checkEdge)
  unique(edges.map((e) => e.id), 'edge id')
  const inputs = list(raw.inputs, 'inputs', MAX_WORKFLOW_INPUTS, checkInputDef)
  unique(inputs.map((i) => i.key), 'input key')
  return {
    ...(raw.id !== undefined ? { id: raw.id as string } : {}),
    name, ...(description ? { description } : {}), enabled: raw.enabled, inputs, nodes, edges, settings: checkSettings(raw.settings)
  }
}

/**
 * The project's lists a workflow's steps may name (W6a): what a save and get_workflow's problems check
 * references against. Starting a run never does (a step naming a deleted one fails when it runs).
 */
export function workflowRefsOf(settings: ProjectSettings): WorkflowRefs {
  return {
    quickButtons: settings.terminalButtons ?? [],
    globalQuickButtons: settings.globalTerminalButtons ?? [],
    sessionTypes: settings.sessionTypes ?? [],
    customTags: settings.customTags ?? []
  }
}

export function findWorkflow(list: readonly Workflow[], id: string): Workflow {
  const w = list.find((x) => x.id === id)
  if (!w) throw codedError('NOT_FOUND', `No workflow with id "${id}"`)
  return w
}

/**
 * Creates (no id) or updates one. `expectedVersion`, when given, must match the stored workflow's
 * (an update only). A save that would store what is already there changes nothing (`changed` false):
 * its version, updatedAt and the list stay as they were. `refs` (W6a, workflowRefsOf): the project's lists, so a
 * step naming a quick button, session type or tag the project lacks is a problem.
 */
export function saveWorkflow(
  list: readonly Workflow[], input: WorkflowInputDraft, now: number, newId: () => string, expectedVersion?: number, refs?: WorkflowRefs
): { list: Workflow[]; id: string; problems: WorkflowProblem[]; changed: boolean } {
  const problems = validateWorkflow(input, refs)
  const enabled = input.enabled && !hasErrors(problems)
  const fields = {
    name: input.name, ...(input.description ? { description: input.description } : {}), enabled,
    inputs: input.inputs, nodes: input.nodes, edges: input.edges, settings: input.settings
  }
  if (input.id === undefined) {
    if (list.length >= MAX_WORKFLOWS) throw codedError('CAPACITY', `a project holds at most ${MAX_WORKFLOWS} workflows`)
    const created = withScheduleState(undefined, { id: newId(), ...fields, version: 1, createdAt: now, updatedAt: now }, now)
    return { list: [...list, created], id: created.id, problems, changed: true }
  }
  const stored = list.find((w) => w.id === input.id)
  if (expectedVersion !== undefined && stored?.version !== expectedVersion) {
    throw codedError('CONFLICT', `the workflow was changed elsewhere (version ${stored ? stored.version : 'none'}, expected ${expectedVersion}): reload it`)
  }
  const before = findWorkflow(list, input.id)
  const storedFields = {
    name: before.name, ...(before.description ? { description: before.description } : {}), enabled: before.enabled,
    inputs: before.inputs, nodes: before.nodes, edges: before.edges, settings: before.settings
  }
  if (deepEqual(storedFields, fields)) return { list: list as Workflow[], id: before.id, problems, changed: false }
  const saved: Workflow = {
    id: before.id, ...fields, version: before.version + 1, createdAt: before.createdAt, updatedAt: now,
    ...(before.lastRun ? { lastRun: before.lastRun } : {}),
    // Server-set (W3a): a client's save never sets or clears it
    ...(before.lastTriggerProblem ? { lastTriggerProblem: before.lastTriggerProblem } : {})
  }
  // Server-set (W3a): the schedule's state goes on, or starts afresh for a new cron or a switch on
  const kept = withScheduleState(before, saved, now)
  return { list: list.map((w) => (w.id === kept.id ? kept : w)), id: kept.id, problems, changed: true }
}

export function deleteWorkflow(list: readonly Workflow[], id: string): Workflow[] {
  findWorkflow(list, id)
  return list.filter((w) => w.id !== id)
}
