// The property types a workflow reads: constructors, labels, and the scope every node starts from.
import type { PropertyType, WorkflowInput } from '../model/workflows.ts'

export const T = {
  string: { kind: 'string' } as PropertyType,
  number: { kind: 'number' } as PropertyType,
  boolean: { kind: 'boolean' } as PropertyType,
  /** A datetime is milliseconds since the epoch (a number) in a run's values */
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

/** Walks `path` through `scope`. `missingAt` is the index of the first field that does not exist;
 * `viaNullable` is true when a field before the last is nullable (reading through it may give null). */
export function typeAt(scope: PropertyType, path: string[]): { type?: PropertyType; missingAt?: number; viaNullable?: boolean } {
  let t: PropertyType = scope
  let viaNullable = false
  for (let i = 0; i < path.length; i++) {
    const next = fieldOf(t, path[i])
    if (!next) return { missingAt: i }
    if (i < path.length - 1 && next.nullable) viaNullable = true
    t = next
  }
  return { type: t, viaNullable }
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Walks `path` through a run's values: null when anything on the way is missing, null or not a plain object (arrays are leaves) */
export function valueAt(values: unknown, path: string[]): unknown {
  let v: unknown = values
  for (const name of path) {
    if (!isPlain(v) || !Object.hasOwn(v, name)) return null
    v = v[name]
  }
  return v ?? null
}
