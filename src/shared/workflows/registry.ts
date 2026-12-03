// The node kinds a workflow is built from (PROTOCOL.md, "Workflows"): one definition each, read by
// the server's engine and validation and by the canvas, so the two always agree.
import type { NodeKind, PropertyType, WorkflowNode, WorkflowProblem } from '../model/workflows.ts'
import { T } from './properties.ts'

export type NodeGroup = 'trigger' | 'action' | 'logic'

export interface ExpressionField {
  field: string
  kind: 'expr' | 'template' | 'shell'
  text: string
}

export interface NodeDef {
  kind: NodeKind
  group: NodeGroup
  label: string
  /** Its output ports, before onError's `error` */
  ports(config: Record<string, unknown>): string[]
  /** Its outputs' types, read as steps.<id>.<name> by later nodes */
  outputs(config: Record<string, unknown>): Record<string, PropertyType>
  /** Problems in the config's own values (not its expressions' types) */
  check(config: Record<string, unknown>): WorkflowProblem[]
  /** The config's expression and template fields */
  expressions(config: Record<string, unknown>): ExpressionField[]
  needsWorktree: boolean
  /** Acts on something outside the run: never run twice after a restart */
  sideEffects: boolean
  waits(config: Record<string, unknown>): boolean
  /** Makes a worktree the run's subject */
  setsSubject?: boolean
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const problem = (field: string, message: string): WorkflowProblem => ({ severity: 'error', field, message })
const required = (config: Record<string, unknown>, field: string, label: string): WorkflowProblem[] =>
  str(config[field]).trim() === '' ? [problem(field, `${label} is empty`)] : []
const wholeIn = (config: Record<string, unknown>, field: string, label: string, min: number, max: number, optional: boolean): WorkflowProblem[] => {
  const v = config[field]
  if (optional && v === undefined) return []
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? [] : [problem(field, `${label} must be a whole number from ${min} to ${max}`)]
}
const template = (config: Record<string, unknown>, ...fields: string[]): ExpressionField[] =>
  fields.filter((f) => typeof config[f] === 'string').map((f) => ({ field: f, kind: 'template' as const, text: config[f] as string }))
const SESSION_STATUS = T.enumOf(['started', 'done', 'complete', 'exited', 'timeout'])

const none = (): Record<string, PropertyType> => ({})
const next = (): string[] => ['next']
const never = (): boolean => false
const noExpr = (): ExpressionField[] => []

const action = (kind: NodeKind, label: string, d: Partial<NodeDef>): NodeDef => ({
  kind, group: 'action', label, ports: next, outputs: none, check: () => [], expressions: noExpr,
  needsWorktree: false, sideEffects: true, waits: never, ...d
})

export const NODE_DEFS: Record<NodeKind, NodeDef> = {
  'trigger.manual': {
    kind: 'trigger.manual', group: 'trigger', label: 'Run by hand', ports: next, outputs: none,
    check: (c) => (c.allowNoWorktree === undefined || typeof c.allowNoWorktree === 'boolean' ? [] : [problem('allowNoWorktree', 'Allow runs without a worktree must be yes or no')]),
    expressions: noExpr, needsWorktree: false, sideEffects: false, waits: never
  },
  'logic.if': {
    kind: 'logic.if', group: 'logic', label: 'If', ports: () => ['true', 'false'], outputs: none,
    check: (c) => required(c, 'condition', 'Condition'),
    expressions: (c) => (typeof c.condition === 'string' ? [{ field: 'condition', kind: 'expr', text: c.condition }] : []),
    needsWorktree: false, sideEffects: false, waits: never
  },
  'logic.end': {
    kind: 'logic.end', group: 'logic', label: 'End', ports: () => [], outputs: none,
    check: (c) => (c.outcome === undefined || c.outcome === 'succeeded' || c.outcome === 'failed' ? [] : [problem('outcome', 'Outcome must be succeeded or failed')]),
    expressions: noExpr, needsWorktree: false, sideEffects: false, waits: never
  },
  'logic.wait': {
    kind: 'logic.wait', group: 'logic', label: 'Wait', ports: next, outputs: none,
    check: (c) => wholeIn(c, 'minutes', 'Minutes', 1, 10080, false),
    expressions: noExpr, needsWorktree: false, sideEffects: false, waits: () => true
  },
  'action.createWorktree': action('action.createWorktree', 'Create worktree', {
    outputs: () => ({ worktreeId: T.string, branch: T.string }),
    check: (c) => [...required(c, 'repositoryId', 'Repository'), ...required(c, 'branch', 'Branch')],
    expressions: (c) => template(c, 'branch'),
    setsSubject: true
  }),
  'action.startAgent': action('action.startAgent', 'Start agent', {
    outputs: () => ({ sessionId: T.string, status: SESSION_STATUS }),
    check: (c) => [...required(c, 'prompt', 'Prompt'), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true)],
    expressions: (c) => template(c, 'prompt', 'title'),
    waits: (c) => c.wait === true
  }),
  'action.sendPrompt': action('action.sendPrompt', 'Send prompt', {
    outputs: () => ({ status: SESSION_STATUS }),
    check: (c) => [...required(c, 'from', 'Session'), ...required(c, 'prompt', 'Prompt'), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true)],
    expressions: (c) => template(c, 'prompt'),
    waits: (c) => c.wait === true
  }),
  'action.shell': action('action.shell', 'Run command', {
    outputs: () => ({ exitCode: T.number, stdout: T.string, stderr: T.string }),
    check: (c) => [...required(c, 'command', 'Command'), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 120, true)],
    expressions: (c) => (typeof c.command === 'string' ? [{ field: 'command', kind: 'shell', text: c.command }] : []),
    needsWorktree: true
  }),
  'action.setTag': action('action.setTag', 'Set tag', {
    check: (c) => (c.tag === null || typeof c.tag === 'string' ? [] : [problem('tag', 'Choose a tag, or none')]),
    needsWorktree: true
  }),
  'action.setNote': action('action.setNote', 'Set note', {
    check: (c) => (c.mode === 'replace' || c.mode === 'append' ? [] : [problem('mode', 'Mode must be replace or append')]),
    expressions: (c) => template(c, 'note'),
    needsWorktree: true
  }),
  'action.setTicket': action('action.setTicket', 'Set ticket', {
    check: (c) => required(c, 'ticket', 'Ticket'),
    expressions: (c) => template(c, 'ticket'),
    needsWorktree: true
  }),
  'action.linkPr': action('action.linkPr', 'Link pull request', {
    check: (c) => required(c, 'url', 'Pull request link'),
    expressions: (c) => template(c, 'url'),
    needsWorktree: true
  })
}

export function isNodeKind(kind: unknown): kind is NodeKind {
  return typeof kind === 'string' && Object.hasOwn(NODE_DEFS, kind)
}

/** Whether a step of this kind can route its errors to an error port (triggers and End cannot) */
export function canRouteErrors(kind: NodeKind): boolean {
  return NODE_DEFS[kind].group !== 'trigger' && kind !== 'logic.end'
}

export function portsOf(node: WorkflowNode): string[] {
  const def = NODE_DEFS[node.kind]
  const ports = def.ports(node.config)
  return node.onError === 'route' && canRouteErrors(node.kind) ? [...ports, 'error'] : ports
}
