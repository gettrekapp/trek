// src/renderer/src/workflowGraph.ts
// The canvas's edits to a workflow's graph (Editor tab). Pure: no React, no React Flow — the canvas
// turns its gestures into these, and canvasSession.ts keeps the result, its undo and its saves.
import type { DecideMode, DecideProviderSetting, NodeKind, OnError, PrTriggerEvent, Workflow, WorkflowEdge, WorkflowFrame, WorkflowNode, WorkflowNote, WorkflowProblem } from '../../shared/model/workflows.ts'
import { DECIDE_DEFAULT_THRESHOLD, DECIDE_KEY_RE, DECIDE_RESERVED_KEYS, MAX_WORKFLOW_NODES, PR_TRIGGER_EVENTS, REQUEST_RESERVED_KEYS, WORK_FINDINGS_DEFAULT_PROMPT, WORK_FINDINGS_DEFAULT_SEVERITIES, WRITE_KINDS } from '../../shared/model/workflows.ts'
import type { NodeGroup } from '../../shared/workflows/registry.ts'
import { NODE_DEFS, canRouteErrors, decideOptions, isNodeKind, portsOf, requestOptions } from '../../shared/workflows/registry.ts'

/** The part of a workflow the canvas edits: its steps and connections, and its board (notes, frames) */
export interface Graph {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  notes: WorkflowNote[]
  frames: WorkflowFrame[]
}

export interface Spot {
  x: number
  y: number
}

/** The workflow's graph, as a deep copy */
export function graphOf(w: Pick<Workflow, 'nodes' | 'edges'> & Partial<Pick<Workflow, 'notes' | 'frames'>>): Graph {
  return structuredClone({ nodes: w.nodes, edges: w.edges, notes: w.notes ?? [], frames: w.frames ?? [] })
}

/** Objects with their keys sorted, recursively; arrays keep their order */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]))
  }
  return v
}

/**
 * The parts of a graph the server keeps, in a fixed key order. The server rebuilds every node and
 * edge when it stores a graph (key order, no `onError: 'fail'`, no extra fields), so a graph and
 * its stored copy must compare equal.
 */
function canonical(g: Graph): unknown {
  return {
    nodes: g.nodes.map((n) => ({
      id: n.id,
      kind: n.kind,
      x: n.position?.x,
      y: n.position?.y,
      config: sortKeys(n.config),
      onError: n.onError && n.onError !== 'fail' ? n.onError : undefined
    })),
    edges: g.edges.map((e) => ({ id: e.id, from: e.from.node, port: e.from.port, to: e.to.node })),
    notes: (g.notes ?? []).map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, w: n.size.w, h: n.size.h, text: n.text, color: n.color })),
    frames: (g.frames ?? []).map((f) => ({ id: f.id, x: f.position.x, y: f.position.y, w: f.size.w, h: f.size.h, label: f.label, color: f.color }))
  }
}

export function sameGraph(a: Graph, b: Graph): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

/** What a new step's defaults come from */
export interface DefaultsContext {
  /** The project's repositories' ids; the first is Create worktree's */
  repositoryIds: readonly string[]
  /** The project's worktree tag ids, in order; the first is Set tag's */
  tagIds: readonly string[]
  /** The workflow's default Decide provider (settings.decideProvider; absent: auto) */
  decideProvider?: DecideProviderSetting
  /** A new Schedule trigger's time zone (absent: this computer's, localTimeZone) */
  timeZone?: string
}

/** This computer's time zone (a new schedule's, and the time zone list's "this computer") */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** A new step's config: the choices made, the text fields empty (problems until filled) */
export function defaultConfig(kind: NodeKind, ctx: DefaultsContext): Record<string, unknown> {
  switch (kind) {
    case 'trigger.manual':
      return {}
    case 'trigger.schedule':
      // Weekdays at 09:00, in the context's time zone or this computer's
      return { cron: '0 9 * * 1-5', timeZone: ctx.timeZone ?? localTimeZone() }
    case 'trigger.pr':
      return { events: ['checksFailed'] }
    case 'trigger.task':
      return {}
    case 'trigger.ticket':
      // To is picked from the provider's list (at least one); From empty: any status
      return { to: [], from: [] }
    case 'logic.if':
      return { condition: '' }
    case 'logic.end':
      return {}
    case 'logic.wait':
      return { minutes: 5 }
    case 'action.createWorktree':
      return { repositoryId: ctx.repositoryIds[0] ?? '', branch: '' }
    case 'action.promote':
    case 'action.returnFromPrimary':
    case 'action.stopStack':
      return {}
    case 'action.startStack':
      return { waitUntilRunning: true }
    case 'action.startAgent':
      return { prompt: '', wait: true }
    case 'action.startAgents':
      return { agents: [{ key: 'agent1', prompt: '' }, { key: 'agent2', prompt: '' }], wait: true }
    case 'action.workFindings':
      return { from: [], severities: [...WORK_FINDINGS_DEFAULT_SEVERITIES], where: 'new', prompt: WORK_FINDINGS_DEFAULT_PROMPT }
    case 'action.closeSessions':
      return { from: [] }
    case 'action.sendPrompt':
      return { from: '', prompt: '', wait: true }
    case 'action.shell':
      return { command: '' }
    case 'action.setTag':
      return { tag: ctx.tagIds[0] ?? null }
    case 'action.setNote':
      return { mode: 'replace', note: '' }
    case 'action.setTicket':
    case 'action.readTicket':
      return { ticket: '' }
    case 'action.linkPr':
      return { url: '', watch: false }
    case 'action.setTicketStatus':
      return { status: '' }
    case 'action.setTicketAssignee':
      return { assignee: 'me' }
    case 'action.commentOnPr':
      return { body: '' }
    case 'action.quickButton':
      return { buttonId: '', where: 'new', wait: true }
    case 'action.customTags':
      return { add: [], remove: [] }
    case 'action.speak':
      return { text: '' }
    case 'action.runWorkflow':
      return { workflowId: '', inputs: {}, wait: true }
    case 'decide.ask':
      return {
        mode: 'choice',
        question: '',
        options: [
          { key: 'option_a', description: '' },
          { key: 'option_b', description: '' }
        ],
        state: [],
        threshold: DECIDE_DEFAULT_THRESHOLD,
        provider: ctx.decideProvider ?? 'auto'
      }
    case 'decide.request':
      return {
        question: '',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' }
        ]
      }
  }
}

const ID_BASE: Record<NodeKind, string> = {
  'trigger.manual': 'manual',
  'trigger.schedule': 'schedule',
  'trigger.pr': 'prEvent',
  'trigger.task': 'taskStart',
  'trigger.ticket': 'ticket',
  'logic.if': 'if',
  'logic.end': 'end',
  'logic.wait': 'wait',
  'action.createWorktree': 'worktree',
  'action.promote': 'promote',
  'action.returnFromPrimary': 'return',
  'action.startStack': 'stack',
  'action.stopStack': 'stopStack',
  'action.startAgent': 'agent',
  'action.startAgents': 'agents',
  'action.workFindings': 'fix',
  'action.closeSessions': 'close',
  'action.sendPrompt': 'prompt',
  'action.shell': 'shell',
  'action.setTag': 'tag',
  'action.setNote': 'note',
  'action.setTicket': 'ticket',
  'action.linkPr': 'pr',
  'action.readTicket': 'read',
  'action.setTicketStatus': 'status',
  'action.setTicketAssignee': 'assign',
  'action.commentOnPr': 'comment',
  'action.quickButton': 'button',
  'action.customTags': 'labels',
  'action.speak': 'speak',
  'action.runWorkflow': 'run',
  'decide.ask': 'decide',
  'decide.request': 'request'
}

/** A readable id for a new step: its kind's base and the smallest free number (`shell1`) */
export function newNodeId(kind: NodeKind, taken: Iterable<string>): string {
  const used = new Set(taken)
  for (let n = 1; ; n++) {
    const id = `${ID_BASE[kind]}${n}`
    if (!used.has(id)) return id
  }
}

/** A port has at most one edge, so its id is where it starts */
export const edgeIdOf = (from: string, port: string): string => `${from}-${port}`

export type PaletteGroup = { group: NodeGroup; title: string; kinds: readonly NodeKind[] }

/** The palette, in order; a kind a server may not run is shown only by one that does (paletteGroups) */
export const PALETTE: readonly PaletteGroup[] = [
  { group: 'trigger', title: 'Triggers', kinds: ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task', 'trigger.ticket'] },
  {
    group: 'action',
    title: 'Actions',
    kinds: [
      'action.startAgent', 'action.startAgents', 'action.workFindings', 'action.closeSessions', 'action.sendPrompt', 'action.shell', 'action.createWorktree', 'action.promote', 'action.returnFromPrimary', 'action.startStack', 'action.stopStack',
      'action.setTag', 'action.setNote', 'action.readTicket', 'action.setTicket', 'action.linkPr', 'action.setTicketStatus', 'action.setTicketAssignee', 'action.commentOnPr', 'action.quickButton', 'action.customTags', 'action.speak', 'action.runWorkflow'
    ]
  },
  { group: 'logic', title: 'Logic', kinds: ['logic.if', 'logic.wait', 'logic.end'] },
  { group: 'decide', title: 'Decide', kinds: ['decide.ask', 'decide.request'] }
]

/**
 * The palette's groups for this server:
 * - Decide only with `workflowDecide`, Request decision only with `workflowRequest`.
 * - The event triggers only with `workflowTriggers`; the ticket trigger only with `workflowTicketTrigger`.
 * - Set ticket status and Comment on PR only with `workflowWrites`.
 * - Run quick button, Custom tags and Speak only with `workflowTrekSteps` (an older server refuses those kinds).
 * - Promote and Return from primary only with `workflowPrimary` (W6b).
 * - Start agents only with `workflowAgents` (W7a); Work through findings only with `workflowFindings` (W7b).
 * - Read ticket only with `workflowReadTicket`; Close sessions only with `workflowSessionReuse`.
 * - Set ticket assignee only with `workflowWrites` and `workflowTicketAssignee`; Run workflow only with `workflowSubruns`.
 * - Start stack and Stop stack only with `stackLimit`.
 * A group with nothing left goes. Run by hand is always offered.
 */
export function paletteGroups(decide: boolean, request = false, triggers = false, writes = false, ticket = false, trekSteps = false, primary = false, agents = false, findings = false, readTicket = false, sessionReuse = false, assignee = false, subruns = false, stacks = false): readonly PaletteGroup[] {
  const offered = (k: NodeKind): boolean => {
    // Run workflow, with `workflowSubruns`
    if (k === 'action.runWorkflow') return subruns
    // Start stack and Stop stack, with `stackLimit`
    if (k === 'action.startStack' || k === 'action.stopStack') return stacks
    // Close sessions, with `workflowSessionReuse`
    if (k === 'action.closeSessions') return sessionReuse
    // Set ticket assignee, a write, with `workflowTicketAssignee` too
    if (k === 'action.setTicketAssignee') return writes && assignee
    // Read ticket, with `workflowReadTicket`
    if (k === 'action.readTicket') return readTicket
    // W7b: Work through findings, with `workflowFindings`
    if (k === 'action.workFindings') return findings
    // W7a: Start agents, with `workflowAgents`
    if (k === 'action.startAgents') return agents
    // W6b: Promote and Return from primary, with `workflowPrimary`
    if (k === 'action.promote' || k === 'action.returnFromPrimary') return primary
    // W6a: Run quick button, Custom tags and Speak, with `workflowTrekSteps`
    if (k === 'action.quickButton' || k === 'action.customTags' || k === 'action.speak') return trekSteps
    if (k === 'decide.ask') return decide
    if (k === 'decide.request') return request
    if (k === 'trigger.ticket') return ticket
    if (NODE_DEFS[k].group === 'trigger' && k !== 'trigger.manual') return triggers
    if ((WRITE_KINDS as readonly NodeKind[]).includes(k)) return writes
    return true
  }
  return PALETTE.map((g) => ({ ...g, kinds: g.kinds.filter(offered) })).filter((g) => g.kinds.length > 0)
}

/**
 * The trigger kinds this server runs (the inspector's Replace trigger): Run by hand, the event triggers with
 * `workflowTriggers`, the ticket trigger with `workflowTicketTrigger` (W3c)
 */
export function triggerChoices(triggers: boolean, ticket = false): readonly NodeKind[] {
  return paletteGroups(true, true, triggers, false, ticket).find((g) => g.group === 'trigger')?.kinds ?? []
}

/**
 * A Schedule trigger's cron line in its inspector: `typed` is what the field shows, `applied` the line last put
 * into the graph. The canvas autosaves and the server stores an invalid workflow off, so a half-typed line
 * ("0 9 * *") must stay here until it is a schedule that can run, or until the user leaves the field.
 */
export interface CronDraft {
  typed: string
  applied: string
}

export const cronDraft = (stored: string): CronDraft => ({ typed: stored, applied: stored })

/** The stored line changed elsewhere (undo, redo, another window): the field shows it; otherwise the draft stands */
export function cronDraftSynced(d: CronDraft, stored: string): CronDraft {
  return stored === d.applied ? d : cronDraft(stored)
}

/** A keystroke: `apply` when the line is a schedule that can run (no cron problem in the trigger's own check) and new */
export function cronDraftTyped(d: CronDraft, line: string, timeZone: string): { draft: CronDraft; apply: boolean } {
  const ready = line !== d.applied && !NODE_DEFS['trigger.schedule'].check({ cron: line, timeZone }).some((p) => p.field === 'cron')
  return { draft: { typed: line, applied: ready ? line : d.applied }, apply: ready }
}

/** Leaving the field (blur, Enter): what was typed is applied, invalid or not, so its problem shows */
export function cronDraftLeft(d: CronDraft): { draft: CronDraft; apply: boolean } {
  return d.typed === d.applied ? { draft: d, apply: false } : { draft: cronDraft(d.typed), apply: true }
}

export interface ReplaceTriggerOption {
  value: string
  label: string
  disabled?: true
}

/**
 * The trigger inspector's Replace trigger select: the other kinds `offered` (triggerChoices) after a
 * "Choose another trigger…" placeholder. A trigger this server doesn't run (an event trigger, without
 * workflowTriggers) is the selected option itself, marked and not choosable, so the select never shows
 * another kind as the current one. Null: nothing else to pick.
 */
export function replaceTriggerOptions(current: NodeKind, offered: readonly NodeKind[]): { value: string; options: ReplaceTriggerOption[] } | null {
  const others: ReplaceTriggerOption[] = offered.filter((k) => k !== current).map((k) => ({ value: k, label: NODE_DEFS[k].label }))
  if (others.length === 0) return null
  if (offered.includes(current)) return { value: '', options: [{ value: '', label: 'Choose another trigger…' }, ...others] }
  return { value: current, options: [{ value: current, label: `${NODE_DEFS[current].label} (needs a newer server)`, disabled: true }, ...others] }
}

/** One line on what a kind does: the palette's and the quick-add's */
export const KIND_LINES: Record<NodeKind, string> = {
  'trigger.manual': 'Starts when you press Run',
  'trigger.schedule': 'Starts at set times',
  'trigger.pr': 'Starts when a pull request changes',
  'trigger.task': 'Starts when you start a task with it',
  'trigger.ticket': "Starts when a linked ticket's status changes",
  'logic.if': 'Goes one of two ways on a condition',
  'logic.end': 'Ends the run',
  'logic.wait': 'Waits some minutes',
  'action.createWorktree': 'Makes a branch and its worktree',
  'action.promote': 'Moves the branch into the main checkout',
  'action.returnFromPrimary': 'Moves the branch back into a worktree',
  'action.startStack': "Starts the worktree's dev stack when a slot is free",
  'action.stopStack': "Stops the worktree's dev stack",
  'action.startAgent': 'Starts an agent session with a prompt',
  'action.startAgents': 'Starts 2 to 6 agents at once',
  'action.workFindings': 'Sends each finding to an agent to fix',
  'action.closeSessions': 'Closes the sessions steps started',
  'action.sendPrompt': 'Sends a prompt to a session a step started',
  'action.shell': 'Runs a command in the worktree',
  'action.setTag': "Sets the worktree's tag",
  'action.setNote': "Sets or adds to the worktree's note",
  'action.setTicket': 'Links a ticket to the worktree',
  'action.linkPr': 'Links a pull request to the worktree',
  'action.readTicket': 'Reads a ticket by id or link',
  'action.setTicketStatus': "Sets the linked ticket's status",
  'action.setTicketAssignee': 'Assigns the linked ticket to you, nobody or a person',
  'action.commentOnPr': 'Comments on the linked pull request',
  'action.quickButton': 'Runs a quick button in a tab',
  'action.customTags': "Adds or removes the worktree's custom tags",
  'action.speak': 'Says something aloud',
  'action.runWorkflow': 'Starts another workflow',
  'decide.ask': 'Asks AI which way to go',
  'decide.request': 'Waits for you to choose'
}

export const isTrigger = (n: Pick<WorkflowNode, 'kind'>): boolean => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger'

const round = (p: Spot): Spot => ({ x: Math.round(p.x), y: Math.round(p.y) })

/** Why a step of `kind` can't be added now; null when it can */
export function addBlocked(graph: Graph, kind: NodeKind): string | null {
  if (graph.nodes.length >= MAX_WORKFLOW_NODES) return `A workflow has at most ${MAX_WORKFLOW_NODES} steps`
  if (NODE_DEFS[kind].group === 'trigger' && graph.nodes.some(isTrigger)) return 'A workflow has one trigger'
  return null
}

/** The graph with a new step of `kind` at `position`, and its id; null when it can't be added */
export function addNode(graph: Graph, kind: NodeKind, position: Spot, ctx: DefaultsContext): { graph: Graph; id: string } | null {
  if (addBlocked(graph, kind) !== null) return null
  const id = newNodeId(kind, graph.nodes.map((n) => n.id))
  const node: WorkflowNode = { id, kind, position: round(position), config: defaultConfig(kind, ctx) }
  return { graph: { ...graph, nodes: [...graph.nodes, node] }, id }
}

/**
 * The kinds the quick-add offers for `query`: those that can be added, in palette order, whose label or line has it.
 * Without `groups`, no Decide (fail safe: a caller offers it only by passing paletteGroups(true)).
 */
export function quickAddItems(graph: Graph, query: string, groups: readonly PaletteGroup[] = paletteGroups(false)): NodeKind[] {
  const q = query.trim().toLowerCase()
  return groups
    .flatMap((g) => g.kinds)
    .filter((k) => addBlocked(graph, k) === null)
    .filter((k) => q === '' || NODE_DEFS[k].label.toLowerCase().includes(q) || KIND_LINES[k].toLowerCase().includes(q))
}

const NEAR_X = 200
const NEAR_Y = 100
const STEP_Y = 120

/** `spot`, moved down until no step's top-left is near it (a step added from the palette doesn't land on another) */
export function freeSpot(graph: Graph, spot: Spot): Spot {
  let p = round(spot)
  while (graph.nodes.some((n) => Math.abs(n.position.x - p.x) < NEAR_X && Math.abs(n.position.y - p.y) < NEAR_Y)) p = { x: p.x, y: p.y + STEP_Y }
  return p
}

export function moveNodes(graph: Graph, positions: ReadonlyMap<string, Spot>): Graph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      const p = positions.get(n.id)
      return p ? { ...n, position: round(p) } : n
    })
  }
}

/** Without the steps (never the trigger) and their connections, and without the edges */
export function removeElements(graph: Graph, nodeIds: readonly string[], edgeIds: readonly string[]): Graph {
  const gone = new Set(nodeIds.filter((id) => graph.nodes.some((n) => n.id === id && !isTrigger(n))))
  const cut = new Set(edgeIds)
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => !gone.has(n.id)),
    edges: graph.edges.filter((e) => !cut.has(e.id) && !gone.has(e.from.node) && !gone.has(e.to.node))
  }
}

/**
 * The workflow's one trigger as `kind` instead (the inspector's Replace trigger): the same id and place,
 * the new kind's defaults, and its `next` connection kept (every trigger kind has the one `next` port);
 * one graph, so one undo step. Null when there is no trigger, `kind` isn't a trigger kind, or it already is one.
 */
export function replaceTrigger(graph: Graph, kind: NodeKind, ctx: DefaultsContext): { graph: Graph; id: string } | null {
  if (!isNodeKind(kind) || NODE_DEFS[kind].group !== 'trigger') return null
  const old = graph.nodes.find(isTrigger)
  if (!old || old.kind === kind) return null
  const nodes = graph.nodes.map((n): WorkflowNode => (n.id === old.id ? { id: n.id, kind, position: n.position, config: defaultConfig(kind, ctx) } : n))
  return { graph: dropLostPorts({ ...graph, nodes }, old.id), id: old.id }
}

/** A PR trigger's events with `event` ticked (`on`) or unticked, in PR_TRIGGER_EVENTS' order; anything unknown is dropped */
export function prEventsWith(events: unknown, event: PrTriggerEvent, on: boolean): PrTriggerEvent[] {
  const set = new Set<unknown>(Array.isArray(events) ? events : [])
  if (on) set.add(event)
  else set.delete(event)
  return PR_TRIGGER_EVENTS.filter((e) => set.has(e))
}

/** Why `from`'s `port` can't lead to `to`; null when it can */
export function connectBlocked(graph: Graph, from: string, port: string, to: string): string | null {
  const a = graph.nodes.find((n) => n.id === from)
  const b = graph.nodes.find((n) => n.id === to)
  if (!a || !b || !isNodeKind(a.kind) || !isNodeKind(b.kind)) return 'That step is gone'
  if (!portsOf(a).includes(port)) return `${NODE_DEFS[a.kind].label} has no port ${port}`
  if (isTrigger(b)) return 'Nothing can lead into the trigger'
  if (a.id === b.id) return 'A step cannot lead to itself'
  return null
}

/** `from`'s `port` leads to `to`, instead of where it led before; null when it can't */
export function connect(graph: Graph, from: string, port: string, to: string): Graph | null {
  if (connectBlocked(graph, from, port, to) !== null) return null
  const id = edgeIdOf(from, port)
  // Also drops an edge with this id but another from/port, so edge ids stay unique
  const edges = graph.edges.filter((e) => !(e.from.node === from && e.from.port === port) && e.id !== id)
  return { ...graph, edges: [...edges, { id, from: { node: from, port }, to: { node: to } }] }
}

/** `from`'s `port` leads nowhere */
export function disconnect(graph: Graph, from: string, port: string): Graph {
  return { ...graph, edges: graph.edges.filter((e) => !(e.from.node === from && e.from.port === port)) }
}

/** The step's config with `patch` over it; an undefined value removes its key */
export function setConfig(graph: Graph, nodeId: string, patch: Record<string, unknown>): Graph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (n.id !== nodeId) return n
      const config: Record<string, unknown> = { ...n.config, ...patch }
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete config[k]
      return { ...n, config }
    })
  }
}

/** 'fail' (the default) is stored as no onError; leaving 'route' drops the error port's edge */
export function setOnError(graph: Graph, nodeId: string, onError: OnError): Graph {
  const target = graph.nodes.find((n) => n.id === nodeId)
  if (!target || !isNodeKind(target.kind) || !canRouteErrors(target.kind)) return graph
  const nodes = graph.nodes.map((n) => {
    if (n.id !== nodeId) return n
    const next: WorkflowNode = { ...n }
    if (onError === 'fail') delete next.onError
    else next.onError = onError
    return next
  })
  const edges = onError === 'route' ? graph.edges : graph.edges.filter((e) => !(e.from.node === nodeId && e.from.port === 'error'))
  return { ...graph, nodes, edges }
}

export interface PortTarget {
  port: string
  /** The step it leads to; null: nowhere yet */
  to: string | null
}

/** Each of the step's ports, in order, and where it leads */
export function portTargets(graph: Graph, nodeId: string): PortTarget[] {
  const n = graph.nodes.find((x) => x.id === nodeId)
  if (!n || !isNodeKind(n.kind)) return []
  return portsOf(n).map((port) => ({ port, to: graph.edges.find((e) => e.from.node === nodeId && e.from.port === port)?.to.node ?? null }))
}

/** The steps a port of `from` may lead to, for the inspector's "Goes to" */
export function targetChoices(graph: Graph, from: string): { id: string; label: string }[] {
  return graph.nodes
    .filter((n) => isNodeKind(n.kind) && !isTrigger(n) && n.id !== from)
    .map((n) => ({ id: n.id, label: `${NODE_DEFS[n.kind].label} · ${n.id}` }))
}

/** A number field's text as config: a whole number as a number, empty as nothing (the default), anything else kept as typed so the step's check flags it */
export function numberConfig(text: string): number | string | undefined {
  const t = text.trim()
  if (t === '') return undefined
  return /^\d+$/.test(t) ? Number(t) : text
}

/** What a whole-number field (a time limit) shows: the typed text while it still means the stored value ('07', '15 '), else the stored value (an undo, another window) */
export function minutesText(typed: string, stored: unknown): string {
  return numberConfig(typed) === stored ? typed : numberText(stored)
}

/** A number config as the field's text */
export function numberText(v: unknown): string {
  return typeof v === 'number' ? String(v) : typeof v === 'string' ? v : ''
}

/** The step a problem is on (a connection's problem: the step it leaves); null for the workflow's own, or a step that is gone */
export function problemTarget(graph: Graph, p: Pick<WorkflowProblem, 'nodeId' | 'edgeId'>): string | null {
  if (p.nodeId !== undefined) return graph.nodes.some((n) => n.id === p.nodeId) ? p.nodeId : null
  const e = p.edgeId === undefined ? undefined : graph.edges.find((x) => x.id === p.edgeId)
  return e && graph.nodes.some((n) => n.id === e.from.node) ? e.from.node : null
}

// ---- Decide and Request decision steps' options (W2a, W2b) ----------------------------------------

/**
 * A Decide step's options as stored (choice and score; yes/no has none). One definition, in the shared
 * registry: non-objects are dropped, and a missing or non-string key reads as '' so the editor shows it as invalid.
 */
export { decideOptions }

/** The keys a step's options can't take: its own ways out (Decide: low_confidence, error; Request decision: timeout, error) */
export function reservedKeys(kind: NodeKind): readonly string[] {
  return kind === 'decide.request' ? REQUEST_RESERVED_KEYS : DECIDE_RESERVED_KEYS
}

/** Why `key` can't be the key of option `index` among `keys`; null when it can. `reserved` is the step kind's (reservedKeys; Decide's by default) */
export function decideKeyProblem(keys: readonly string[], index: number, key: string, reserved: readonly string[] = DECIDE_RESERVED_KEYS): string | null {
  if (!DECIDE_KEY_RE.test(key)) return 'Use a–z, 0–9 and _, starting with a letter (at most 30)'
  if (reserved.includes(key)) return `${key} is taken by the step's own way out`
  if (keys.some((k, i) => i !== index && k === key)) return 'Another option has this key'
  return null
}

/** A step with options: Decide or Request decision */
const optionStep = (graph: Graph, nodeId: string): WorkflowNode | undefined =>
  graph.nodes.find((n) => n.id === nodeId && (n.kind === 'decide.ask' || n.kind === 'decide.request'))
/** A Decide step (its mode is its own) */
const askStep = (graph: Graph, nodeId: string): WorkflowNode | undefined => graph.nodes.find((n) => n.id === nodeId && n.kind === 'decide.ask')

type StepOption = { key: string; description: string } | { key: string; label: string }

/** The step's options as stored, read by its kind's reader so each keeps its own text field (description or label) */
const stepOptions = (n: WorkflowNode): StepOption[] => (n.kind === 'decide.request' ? requestOptions(n.config) : decideOptions(n.config))

/** Without the step's edges from ports it no longer has */
function dropLostPorts(graph: Graph, nodeId: string): Graph {
  const n = graph.nodes.find((x) => x.id === nodeId)
  if (!n || !isNodeKind(n.kind)) return graph
  const ports = new Set(portsOf(n))
  return { ...graph, edges: graph.edges.filter((e) => e.from.node !== nodeId || ports.has(e.from.port)) }
}

/** The option to act on: the one at `at` when it has `key` (the inspector passes its row), else the first with `key`; -1 when none */
function optionIndex(options: readonly { key: string }[], key: string, at: number | undefined): number {
  if (at !== undefined && options[at]?.key === key) return at
  return options.findIndex((o) => o.key === key)
}

/**
 * Option `oldKey` (the one at `at`, when given) is now `newKey`, and its connection moves with it (one graph:
 * one undo step); null when the key can't be used. In a malformed step where another option still has
 * `oldKey`, that port is still there, so its connection stays.
 */
export function renameDecideKey(graph: Graph, nodeId: string, oldKey: string, newKey: string, at?: number): Graph | null {
  const n = optionStep(graph, nodeId)
  if (!n) return null
  const options = stepOptions(n)
  const index = optionIndex(options, oldKey, at)
  if (index < 0) return null
  if (newKey === oldKey) return graph
  if (decideKeyProblem(options.map((o) => o.key), index, newKey, reservedKeys(n.kind)) !== null) return null
  const next = options.map((o, i) => (i === index ? { ...o, key: newKey } : o))
  const g = setConfig(graph, nodeId, { options: next })
  const portStays = next.some((o) => o.key === oldKey)
  const edges = g.edges
    // a stale edge from a port named like the new key would share its id
    .filter((e) => !(e.from.node === nodeId && e.from.port === newKey))
    .map((e) => (!portStays && e.from.node === nodeId && e.from.port === oldKey ? { id: edgeIdOf(nodeId, newKey), from: { node: nodeId, port: newKey }, to: e.to } : e))
  return { ...g, edges }
}

/** Without option `key` (the one at `at`, when given) and its connection; the connection stays while another option still has `key` */
export function removeDecideOption(graph: Graph, nodeId: string, key: string, at?: number): Graph {
  const n = optionStep(graph, nodeId)
  if (!n) return graph
  const options = stepOptions(n)
  const index = optionIndex(options, key, at)
  if (index < 0) return graph
  const next = options.filter((_, i) => i !== index)
  const g = setConfig(graph, nodeId, { options: next })
  if (next.some((o) => o.key === key)) return g
  return { ...g, edges: g.edges.filter((e) => !(e.from.node === nodeId && e.from.port === key)) }
}

/** The first free key: option_a … option_z, then option_27 … */
function freeOptionKey(keys: readonly string[]): string {
  const used = new Set(keys)
  for (const letter of 'abcdefghijklmnopqrstuvwxyz') if (!used.has(`option_${letter}`)) return `option_${letter}`
  for (let n = 27; ; n++) if (!used.has(`option_${n}`)) return `option_${n}`
}

/** With one more option at the end (its step's check flags too many) */
export function addDecideOption(graph: Graph, nodeId: string): Graph {
  const n = optionStep(graph, nodeId)
  if (!n) return graph
  const options = stepOptions(n)
  const key = freeOptionKey(options.map((o) => o.key))
  return setConfig(graph, nodeId, { options: [...options, n.kind === 'decide.request' ? { key, label: '' } : { key, description: '' }] })
}

/** Option `index` moved by `delta` (−1 up, +1 down); the same graph when it can't move */
export function moveDecideOption(graph: Graph, nodeId: string, index: number, delta: -1 | 1): Graph {
  const n = optionStep(graph, nodeId)
  if (!n) return graph
  const options = stepOptions(n)
  const to = index + delta
  if (index < 0 || index >= options.length || to < 0 || to >= options.length) return graph
  const next = [...options]
  ;[next[index], next[to]] = [next[to], next[index]]
  return setConfig(graph, nodeId, { options: next })
}

/** The step's mode: yes/no has no options and keeps its meanings; choice and score keep the options (two fresh ones when there were none); edges from lost ports go */
export function setDecideMode(graph: Graph, nodeId: string, mode: DecideMode): Graph {
  const n = askStep(graph, nodeId)
  if (!n) return graph
  let options = decideOptions(n.config)
  if (mode === 'yesno') options = []
  else if (options.length === 0)
    options =
      mode === 'score'
        ? [
            { key: 'low', description: '' },
            { key: 'high', description: '' }
          ]
        : [
            { key: 'option_a', description: '' },
            { key: 'option_b', description: '' }
          ]
  const patch: Record<string, unknown> = { mode, options }
  if (mode !== 'yesno') {
    patch.yesMeans = undefined
    patch.noMeans = undefined
  }
  return dropLostPorts(setConfig(graph, nodeId, patch), nodeId)
}

/**
 * A Request decision's time limit (minutes; typed text kept for its check to flag; undefined or blank: none).
 * With one it has a `timeout` way out; without, the key goes (never '' or null, which would read as a limit)
 * and so do that way out and its connection (one graph: one undo step).
 */
export function setRequestTimeout(graph: Graph, nodeId: string, minutes: number | string | undefined): Graph {
  const n = graph.nodes.find((x) => x.id === nodeId && x.kind === 'decide.request')
  if (!n) return graph
  const value = typeof minutes === 'string' && minutes.trim() === '' ? undefined : minutes
  return dropLostPorts(setConfig(graph, nodeId, { timeoutMinutes: value }), nodeId)
}

/**
 * The confidence threshold's text as config: a decimal as a number, anything else kept as typed so the
 * step's check flags it. A half-typed decimal stores its number ('0.' and '0.0' are 0, '0.50' is 0.5),
 * so the field keeps its own text (thresholdText) for typing to go on.
 */
export function thresholdConfig(text: string): number | string {
  const t = text.trim()
  return /^(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : text
}

/** What the threshold field shows: the typed text while it still means the stored value, else the stored value (an undo, another window) */
export function thresholdText(typed: string, stored: unknown): string {
  return thresholdConfig(typed) === stored || (typed === '' && stored === undefined) ? typed : numberText(stored)
}
