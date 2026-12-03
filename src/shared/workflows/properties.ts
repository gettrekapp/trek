// The property types a workflow reads: constructors, labels, and the scope every node starts from.
import type { PropertyType, WorkflowInput } from '../model/workflows.ts'

type Obj = Extract<PropertyType, { kind: 'object' }>

export const T = {
  string: { kind: 'string' } as PropertyType,
  number: { kind: 'number' } as PropertyType,
  boolean: { kind: 'boolean' } as PropertyType,
  datetime: { kind: 'datetime' } as PropertyType,
  enumOf: (values: string[]): PropertyType => ({ kind: 'enum', values }),
  list: (of: PropertyType): PropertyType => ({ kind: 'list', of }),
  object: (fields: Record<string, PropertyType>): PropertyType => ({ kind: 'object', fields }),
  nullable: (t: PropertyType): PropertyType => ({ ...t, nullable: true })
}

const BASE: Record<PropertyType['kind'], string> = {
  string: 'text', number: 'number', boolean: 'yes/no', datetime: 'date and time', enum: '', list: '', object: 'object'
}

export function typeLabel(t: PropertyType): string {
  const base = t.kind === 'enum' ? `one of ${t.values.join(', ')}` : t.kind === 'list' ? `list of ${typeLabel(t.of)}` : BASE[t.kind]
  return t.nullable ? `${base} or empty` : base
}

/** The field's type; undefined when `t` is not an object or lacks it */
export function fieldOf(t: PropertyType, name: string): PropertyType | undefined {
  if (t.kind !== 'object') return undefined
  return Object.hasOwn(t.fields, name) ? t.fields[name] : undefined
}

export const WORKTREE_TYPE = T.object({
  id: T.string, name: T.string, branch: T.string, path: T.string,
  tag: T.nullable(T.string), customTags: T.list(T.string), note: T.nullable(T.string)
})
export const TICKET_TYPE = T.object({ id: T.string })
export const PR_TYPE = T.object({ url: T.string, watched: T.boolean })
export const TRIGGER_TYPE = T.object({ kind: T.enumOf(['manual']), by: T.enumOf(['user', 'mcp', 'trek']) })

export function inputType(i: WorkflowInput): PropertyType {
  const t = i.type === 'enum' ? T.enumOf(i.options ?? []) : T[i.type]
  return i.required ? t : T.nullable(t)
}

export interface ScopeParts {
  /** The trigger forbids runs without a worktree, or a Create worktree step ran on every path in */
  worktreeRequired: boolean
  inputs: WorkflowInput[]
  /** nodeId → its outputs' types, for the steps that ran on every path in */
  steps: Record<string, Record<string, PropertyType>>
}

/** What a node can read: the root object of its expressions */
export function baseScope(p: ScopeParts): PropertyType {
  return T.object({
    worktree: p.worktreeRequired ? WORKTREE_TYPE : T.nullable(WORKTREE_TYPE),
    ticket: T.nullable(TICKET_TYPE),
    pr: T.nullable(PR_TYPE),
    trigger: TRIGGER_TYPE,
    inputs: T.object(Object.fromEntries(p.inputs.map((i) => [i.key, inputType(i)]))),
    steps: T.object(Object.fromEntries(Object.entries(p.steps).map(([id, out]) => [id, T.object(out)])))
  })
}

export type { Obj as ObjectType }
