// src/renderer/src/conditionBuilder.ts
// The If step's condition as rows (property / operator / value) joined by all or any — the
// inspector's builder — and back to the condition language (expr.ts). Pure. A condition rows can't
// hold (mixed && and ||, !, a bare property, two properties compared) stays text: parseCondition
// gives null and the builder says why.
import type { PropertyType } from '../../shared/model/workflows.ts'
import type { CmpOp, Expr } from '../../shared/workflows/expr.ts'
import { parseExpr } from '../../shared/workflows/expr.ts'
import { typeAt } from '../../shared/workflows/properties.ts'

/** The language's comparisons, plus "is empty" (`== null`) and "is not empty" (`!= null`) */
export type RowOp = CmpOp | 'empty' | 'notEmpty'

export interface ConditionRow {
  /** `steps.shell1.exitCode`; '' while not chosen */
  path: string
  op: RowOp
  /** As typed: `0`, `prod`, `dev, prod` for `in` */
  value: string
}

export interface BuiltCondition {
  /** all: `&&`, any: `||` */
  join: 'all' | 'any'
  rows: ConditionRow[]
}

export const OP_LABELS: Record<RowOp, string> = {
  '==': 'is',
  '!=': 'is not',
  '<': 'is less than',
  '>': 'is more than',
  '<=': 'is at most',
  '>=': 'is at least',
  contains: 'contains',
  in: 'is one of',
  empty: 'is empty',
  notEmpty: 'is not empty'
}

/** The type at `path`, nullable when an object on the way is; undefined when it is not in scope */
export function pathType(scope: PropertyType, path: string): PropertyType | undefined {
  if (path === '') return undefined
  const r = typeAt(scope, path.split('.'))
  if (!r.type) return undefined
  return r.viaNullable && !r.type.nullable ? { ...r.type, nullable: true } : r.type
}

/** The operators checkExpr accepts for a property of type `t` against a typed-in value */
export function operatorsFor(t: PropertyType | undefined): RowOp[] {
  if (!t) return ['==', '!=']
  let ops: RowOp[]
  switch (t.kind) {
    case 'number':
      ops = ['==', '!=', '<', '>', '<=', '>=']
      break
    case 'boolean':
      ops = ['==', '!=']
      break
    case 'enum':
      ops = ['==', '!=', 'in']
      break
    case 'string':
      ops = ['==', '!=', 'contains', 'in']
      break
    case 'list':
      ops = ['contains']
      break
    default:
      // A datetime compares only with another datetime, and objects not at all
      ops = []
  }
  return t.nullable ? [...ops, 'empty', 'notEmpty'] : ops
}

export type ValueKind = { kind: 'text' } | { kind: 'number' } | { kind: 'boolean' } | { kind: 'enum'; values: string[] } | { kind: 'none' }

/** The control a row's value needs */
export function valueKind(t: PropertyType | undefined, op: RowOp): ValueKind {
  if (op === 'empty' || op === 'notEmpty') return { kind: 'none' }
  const item = op === 'contains' && t?.kind === 'list' ? t.of : t
  if (item?.kind === 'enum' && op !== 'in') return { kind: 'enum', values: item.values }
  if (item?.kind === 'number' && op !== 'in') return { kind: 'number' }
  if (item?.kind === 'boolean' && op !== 'in') return { kind: 'boolean' }
  return { kind: 'text' }
}

/** Whether a literal can stand against a property of type `t` (no type: anything) */
function fits(value: string | number | boolean, t: PropertyType | undefined): boolean {
  if (!t) return true
  if (t.kind === 'number') return typeof value === 'number'
  if (t.kind === 'boolean') return typeof value === 'boolean'
  if (t.kind === 'string' || t.kind === 'enum') return typeof value === 'string'
  return true
}

/**
 * Whether a row can hold `value` against a property of type `t`: it fits, or it is a text a number
 * or yes/no row writes back quoted as it is (a value half typed: `""`, `"1."`). A text that row
 * would write unquoted (`"0"`, `"true"`) stays text, so the builder never changes what it means.
 */
function holds(value: string | number | boolean, t: PropertyType | undefined): boolean {
  if (fits(value, t)) return true
  return typeof value === 'string' && (t?.kind === 'number' || t?.kind === 'boolean') && literal(value, t) === quote(value)
}

function rowOf(e: Expr, scope?: PropertyType): ConditionRow | null {
  if (e.t !== 'cmp') return null
  const l = e.l
  const r = e.r
  if (l.t !== 'path') return null
  const path = l.path.join('.')
  const t = scope ? pathType(scope, path) : undefined
  // A list property is tested with contains only; rows write `in` as a list
  if (t?.kind === 'list' && e.op !== 'contains') return null
  // What a contains on a list compares with is one of its items
  const item = e.op === 'contains' && t?.kind === 'list' ? t.of : t
  if (r.t === 'lit') {
    if (e.op === 'in') return null
    if (r.value === null) return e.op === '==' ? { path, op: 'empty', value: '' } : e.op === '!=' ? { path, op: 'notEmpty', value: '' } : null
    // A number written in exponent form would not read back as a number
    if (typeof r.value === 'number' && !/^-?\d+(\.\d+)?$/.test(String(r.value))) return null
    if (scope && !holds(r.value, item)) return null
    return { path, op: e.op, value: String(r.value) }
  }
  if (r.t === 'list' && e.op === 'in') {
    const items: string[] = []
    for (const i of r.items) {
      if (i.t !== 'lit' || i.value === null) return null
      const text = String(i.value)
      if (text.includes(',') || text !== text.trim() || text === '') return null
      if (scope && !holds(i.value, t)) return null
      items.push(text)
    }
    return { path, op: 'in', value: items.join(', ') }
  }
  return null
}

/** The rows of `text`; null when rows can't hold it (it stays text). With `scope`, a literal of the wrong type for its property stays text too. */
export function parseCondition(text: string, scope?: PropertyType): BuiltCondition | null {
  if (text.trim() === '') return { join: 'all', rows: [] }
  let tree: Expr
  try {
    tree = parseExpr(text)
  } catch {
    return null
  }
  const seen: { join: 'and' | 'or' | null } = { join: null }
  const parts: Expr[] = []
  const flatten = (e: Expr): boolean => {
    if (e.t === 'and' || e.t === 'or') {
      if (seen.join !== null && seen.join !== e.t) return false
      seen.join = e.t
      return flatten(e.l) && flatten(e.r)
    }
    parts.push(e)
    return true
  }
  if (!flatten(tree)) return null
  const rows: ConditionRow[] = []
  for (const p of parts) {
    const row = rowOf(p, scope)
    if (!row) return null
    rows.push(row)
  }
  const built: BuiltCondition = { join: seen.join === 'or' ? 'any' : 'all', rows }
  // The last word: what the rows write back must mean what was typed. Both texts are parsed and
  // printed canonically (positions dropped, numbers and texts told apart, a chain of one join
  // flattened so `a && (b && c)` equals `a && b && c`); any difference left stays text. Without a
  // scope the rows can't be written back (a value's type comes from its property), so there is no check.
  if (scope && !sameMeaning(conditionText(built, scope), tree)) return null
  return built
}

function sameMeaning(back: string, tree: Expr): boolean {
  try {
    return canonical(parseExpr(back)) === canonical(tree)
  } catch {
    return false
  }
}

/** One text per meaning: positions dropped, `&&`/`||` chains flattened */
function canonical(e: Expr): string {
  switch (e.t) {
    case 'lit':
      return JSON.stringify(e.value)
    case 'path':
      return e.path.join('.')
    case 'list':
      return `[${e.items.map(canonical).join(',')}]`
    case 'not':
      return `!(${canonical(e.e)})`
    case 'cmp':
      return `(${canonical(e.l)} ${e.op} ${canonical(e.r)})`
    case 'and':
    case 'or': {
      const parts: string[] = []
      const walk = (x: Expr): void => {
        if (x.t === e.t) {
          walk(x.l)
          walk(x.r)
        } else parts.push(canonical(x))
      }
      walk(e)
      return `${e.t}(${parts.join(',')})`
    }
  }
}

const quote = (v: string): string => `"${v.replace(/[\\"]/g, (m) => `\\${m}`)}"`

/** A typed-in value as a literal of type `t`; a value that isn't one (a number field holding "abc") is quoted, so the checker says so */
function literal(value: string, t: PropertyType | undefined): string {
  const v = value.trim()
  if (t?.kind === 'number') return /^-?\d+(\.\d+)?$/.test(v) ? v : quote(value)
  if (t?.kind === 'boolean') return v === 'true' || v === 'false' ? v : quote(value)
  return quote(value)
}

function rowText(r: ConditionRow, scope: PropertyType): string {
  if (r.op === 'empty') return `${r.path} == null`
  if (r.op === 'notEmpty') return `${r.path} != null`
  const t = pathType(scope, r.path)
  if (r.op === 'in') {
    const items = r.value.split(',').map((v) => v.trim()).filter((v) => v !== '')
    return `${r.path} in [${items.map((v) => literal(v, t)).join(', ')}]`
  }
  const item = r.op === 'contains' && t?.kind === 'list' ? t.of : t
  return `${r.path} ${r.op} ${literal(r.value, item)}`
}

/** The rows as a condition; rows without a property are left out */
export function conditionText(b: BuiltCondition, scope: PropertyType): string {
  return b.rows
    .filter((r) => r.path !== '')
    .map((r) => rowText(r, scope))
    .join(b.join === 'any' ? ' || ' : ' && ')
}
