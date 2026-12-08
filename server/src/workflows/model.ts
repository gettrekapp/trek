// Workflows on the server: the input checks and the list mutations (PROTOCOL.md, "Workflows").
// Pure functions; the handlers apply them to the project. A save keeps a workflow with graph
// problems (autosave works mid-edit) but stores it disabled while any is an error.
import type { BoardColor, BoardSize, Workflow, WorkflowEdge, WorkflowFrame, WorkflowInput, WorkflowInputDraft, WorkflowNode, WorkflowNote, WorkflowProblem, WorkflowRefs, WorkflowSettings } from '../../../src/shared/model/workflows.ts'
import {
  BOARD_COLORS, BOARD_MAX_SIZE, BOARD_MIN_SIZE, MAX_FRAME_LABEL, MAX_NODE_CONFIG, MAX_NOTE_TEXT, MAX_WORKFLOW_FRAMES, MAX_WORKFLOW_NOTES, MAX_WORKFLOWS, MAX_WORKFLOW_DESCRIPTION, MAX_WORKFLOW_EDGES, MAX_WORKFLOW_INPUTS, MAX_WORKFLOW_NAME, MAX_WORKFLOW_NODES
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

const COLORS_TEXT = 'yellow, green, blue, pink or grey'

/** A board item's id, position, size and color (what notes and frames share) */
function checkBoardBase(raw: unknown, i: number, field: 'notes' | 'frames', what: 'note' | 'frame'): { id: string; position: { x: number; y: number }; size: BoardSize; color: BoardColor; raw: Record<string, unknown> } {
  if (!isRecord(raw)) throw bad(`${field}[${i}] must be an object`)
  const id = raw.id
  if (typeof id !== 'string' || id === '' || id.length > 40) throw bad(`${field}[${i}]: id must be 1–40 characters`)
  const pos = raw.position
  if (!isRecord(pos) || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) throw bad(`${what} ${id}: position must be { x, y } numbers`)
  const size = raw.size
  const okSide = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= BOARD_MIN_SIZE && v <= BOARD_MAX_SIZE
  if (!isRecord(size) || !okSide(size.w) || !okSide(size.h)) throw bad(`${what} ${id}: size must be { w, h } of ${BOARD_MIN_SIZE}–${BOARD_MAX_SIZE}`)
  if (!(BOARD_COLORS as readonly unknown[]).includes(raw.color)) throw bad(`${what} ${id}: color must be ${COLORS_TEXT}`)
  return { id, position: { x: pos.x as number, y: pos.y as number }, size: { w: size.w as number, h: size.h as number }, color: raw.color as BoardColor, raw }
}

function checkNote(raw: unknown, i: number): WorkflowNote {
  const { raw: r, ...base } = checkBoardBase(raw, i, 'notes', 'note')
  if (typeof r.text !== 'string' || r.text.length > MAX_NOTE_TEXT) throw bad(`note ${base.id}: text must be at most ${MAX_NOTE_TEXT} characters`)
  return { id: base.id, position: base.position, size: base.size, text: r.text, color: base.color }
}

function checkFrame(raw: unknown, i: number): WorkflowFrame {
  const { raw: r, ...base } = checkBoardBase(raw, i, 'frames', 'frame')
  if (typeof r.label !== 'string' || r.label.length > MAX_FRAME_LABEL) throw bad(`frame ${base.id}: label must be at most ${MAX_FRAME_LABEL} characters`)
  return { id: base.id, position: base.position, size: base.size, label: r.label, color: base.color }
}

function checkSettings(raw: unknown): WorkflowSettings {
  if (!isRecord(raw)) throw bad('settings must be an object')
  if (raw.concurrency !== 'parallel' && raw.concurrency !== 'skip' && raw.concurrency !== 'queue') throw bad('settings.concurrency must be parallel, skip or queue')
  const out: WorkflowSettings = { concurrency: raw.concurrency }
  const provider = raw.decideProvider
  if (provider !== undefined) {
    if (provider !== 'auto' && provider !== 'jev' && provider !== 'agent') throw bad('settings.decideProvider must be auto, jev or agent')
    // Kept as given and absent when absent: an unchanged save of a workflow from before W2a changes nothing
    out.decideProvider = provider
  }
  if (raw.stepApproval !== undefined) {
    if (typeof raw.stepApproval !== 'boolean') throw bad('settings.stepApproval must be true or false')
    out.stepApproval = raw.stepApproval
  }
  return out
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
  const notes = raw.notes === undefined ? undefined : list(raw.notes, 'notes', MAX_WORKFLOW_NOTES, checkNote)
  const frames = raw.frames === undefined ? undefined : list(raw.frames, 'frames', MAX_WORKFLOW_FRAMES, checkFrame)
  unique([...(notes ?? []), ...(frames ?? [])].map((b) => b.id), 'board item id')
  return {
    ...(raw.id !== undefined ? { id: raw.id as string } : {}),
    name, ...(description ? { description } : {}), enabled: raw.enabled, inputs, nodes, edges, settings: checkSettings(raw.settings),
    ...(notes !== undefined ? { notes } : {}), ...(frames !== undefined ? { frames } : {})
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
  const stored0 = input.id === undefined ? undefined : list.find((w) => w.id === input.id)
  // Absent keeps the stored lists (an older client or an agent that knows nothing of them can't erase them); empty is stored absent
  const notes = input.notes ?? stored0?.notes ?? []
  const frames = input.frames ?? stored0?.frames ?? []
  // Unique across both lists once merged: a save sending only notes can't reuse a kept frame's id
  unique([...notes, ...frames].map((b) => b.id), 'board item id')
  const board = { ...(notes.length ? { notes } : {}), ...(frames.length ? { frames } : {}) }
  const fields = {
    name: input.name, ...(input.description ? { description: input.description } : {}), enabled,
    inputs: input.inputs, nodes: input.nodes, edges: input.edges, settings: input.settings, ...board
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
    inputs: before.inputs, nodes: before.nodes, edges: before.edges, settings: before.settings,
    ...(before.notes?.length ? { notes: before.notes } : {}), ...(before.frames?.length ? { frames: before.frames } : {})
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
