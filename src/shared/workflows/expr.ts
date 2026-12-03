// The condition language of If nodes (PROTOCOL.md, "Workflows"): typed, no calls. parseExpr makes
// the tree, checkExpr types it against a node's scope, evalExpr runs it on a run's values.
import type { PropertyType } from '../model/workflows.ts'
import { typeAt, typeLabel, valueAt } from './properties.ts'

export type CmpOp = '==' | '!=' | '<' | '>' | '<=' | '>=' | 'contains' | 'in'

export type Expr =
  | { t: 'lit'; value: string | number | boolean | null; at: number }
  | { t: 'path'; path: string[]; at: number }
  | { t: 'list'; items: Expr[]; at: number }
  | { t: 'not'; e: Expr; at: number }
  | { t: 'and' | 'or'; l: Expr; r: Expr }
  | { t: 'cmp'; op: CmpOp; l: Expr; r: Expr; at: number }

export class ExprError extends Error {
  readonly at: number
  constructor(message: string, at: number) {
    super(message)
    this.at = at
  }
}

type Tok =
  | { k: 'num'; v: number; at: number }
  | { k: 'str'; v: string; at: number }
  | { k: 'id'; v: string; at: number }
  | { k: 'op'; v: string; at: number }
  | { k: 'eof'; at: number }

const OPS = ['==', '!=', '<=', '>=', '&&', '||', '<', '>', '!', '(', ')', '[', ']', ',', '.']

const WS = /\s+/y
const NUM = /-?\d+(?:\.\d+)?/y
const ID = /[A-Za-z_][A-Za-z0-9_]*/y
const ESCAPES = new Set(['\\', '"', "'"])

function match(re: RegExp, text: string, i: number): string | undefined {
  re.lastIndex = i
  return re.exec(text)?.[0]
}

function tokenize(text: string): Tok[] {
  const toks: Tok[] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const ws = match(WS, text, i)
    if (ws) { i += ws.length; continue }
    if (c === '"' || c === "'") {
      const start = i
      let v = ''
      i++
      while (i < text.length && text[i] !== c) {
        if (text[i] === '\\') {
          if (i + 1 >= text.length) { i++; break }
          if (!ESCAPES.has(text[i + 1])) throw new ExprError(`unknown escape \\${text[i + 1]}`, i)
          v += text[i + 1]
          i += 2
        } else v += text[i++]
      }
      if (i >= text.length) throw new ExprError('unclosed text', start)
      i++
      toks.push({ k: 'str', v, at: start })
      continue
    }
    // a "-" starts a negative number only where a value is expected
    const prev = toks[toks.length - 1]
    const afterValue = prev !== undefined && (prev.k === 'num' || prev.k === 'str' || prev.k === 'id' || (prev.k === 'op' && (prev.v === ')' || prev.v === ']')))
    const num = c === '-' && afterValue ? undefined : match(NUM, text, i)
    if (num) { toks.push({ k: 'num', v: Number(num), at: i }); i += num.length; continue }
    const id = match(ID, text, i)
    if (id) { toks.push({ k: 'id', v: id, at: i }); i += id.length; continue }
    const op = OPS.find((o) => text.startsWith(o, i))
    if (!op) throw new ExprError(`unexpected "${c}"`, i)
    toks.push({ k: 'op', v: op, at: i })
    i += op.length
  }
  toks.push({ k: 'eof', at: text.length })
  return toks
}

const MAX_DEPTH = 32
const MAX_NODES = 500

export function parseExpr(text: string): Expr {
  const toks = tokenize(text)
  let pos = 0
  let depth = 0
  let nodes = 0
  const peek = (): Tok => toks[pos]
  const isOp = (v: string): boolean => { const t = peek(); return t.k === 'op' && t.v === v }
  const unexpected = (t: Tok): ExprError =>
    t.k === 'eof' ? new ExprError('expected a value', t.at) : new ExprError(`unexpected "${'v' in t ? t.v : ''}"`, t.at)
  const expectOp = (v: string): void => { if (!isOp(v)) throw unexpected(peek()); pos++ }

  const node = <N extends Expr>(n: N): N => {
    if (++nodes > MAX_NODES) throw new ExprError('the condition is too long', peek().at)
    return n
  }
  const nested = <R>(f: () => R): R => {
    if (++depth > MAX_DEPTH) throw new ExprError('the condition is too deeply nested', peek().at)
    const r = f()
    depth--
    return r
  }

  const primary = (): Expr => {
    const t = peek()
    if (t.k === 'num' || t.k === 'str') { pos++; return node({ t: 'lit', value: t.v, at: t.at }) }
    if (t.k === 'op' && t.v === '(') { pos++; const e = nested(or); expectOp(')'); return e }
    if (t.k === 'op' && t.v === '[') {
      pos++
      const items: Expr[] = []
      nested(() => {
        if (!isOp(']')) {
          items.push(or())
          while (isOp(',')) { pos++; items.push(or()) }
        }
      })
      expectOp(']')
      return node({ t: 'list', items, at: t.at })
    }
    if (t.k === 'id') {
      pos++
      if (t.v === 'true' || t.v === 'false') return node({ t: 'lit', value: t.v === 'true', at: t.at })
      if (t.v === 'null') return node({ t: 'lit', value: null, at: t.at })
      if (t.v === 'contains' || t.v === 'in') throw new ExprError(`unexpected "${t.v}"`, t.at)
      const path = [t.v]
      while (isOp('.')) {
        const dot = peek()
        pos++
        const name = peek()
        if (name.k !== 'id') throw new ExprError('expected a property name after "."', dot.at + 1)
        pos++
        path.push(name.v)
      }
      return node({ t: 'path', path, at: t.at })
    }
    throw unexpected(t)
  }
  const cmp = (): Expr => {
    const l = primary()
    const t = peek()
    const op = t.k === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(t.v) ? t.v : t.k === 'id' && (t.v === 'contains' || t.v === 'in') ? t.v : undefined
    if (!op) return l
    pos++
    return node({ t: 'cmp', op: op as CmpOp, l, r: primary(), at: t.at })
  }
  const not = (): Expr => {
    if (isOp('!')) { const at = peek().at; pos++; return node({ t: 'not', e: nested(not), at }) }
    return cmp()
  }
  const and = (): Expr => {
    let l = not()
    while (isOp('&&')) { pos++; l = node({ t: 'and', l, r: not() }) }
    return l
  }
  const or = (): Expr => {
    let l = and()
    while (isOp('||')) { pos++; l = node({ t: 'or', l, r: and() }) }
    return l
  }
  const e = or()
  if (peek().k !== 'eof') throw unexpected(peek())
  return e
}

export interface ExprProblem {
  message: string
  at: number
}

type Ty = PropertyType | { kind: 'null' }

const base = (t: Ty): string => (t.kind === 'enum' ? 'string' : t.kind)
const label = (t: Ty): string => (t.kind === 'null' ? 'empty' : typeLabel({ ...t, nullable: false } as PropertyType))
const nullable = (t: Ty): boolean => t.kind === 'null' || t.nullable === true
const pathText = (e: Expr): string => (e.t === 'path' ? e.path.join('.') : 'the value')

/** Problems in `text` against `scope`; `want`: the type the whole expression must have */
export function checkExpr(text: string, scope: PropertyType, want?: 'boolean'): ExprProblem[] {
  let tree: Expr
  try {
    tree = parseExpr(text)
  } catch (err) {
    if (err instanceof ExprError) return [{ message: err.message, at: err.at }]
    throw err
  }
  const problems: ExprProblem[] = []
  const fail = (message: string, at: number): Ty | undefined => { problems.push({ message, at }); return undefined }

  const typeOf = (e: Expr): Ty | undefined => {
    switch (e.t) {
      case 'lit':
        if (e.value === null) return { kind: 'null' }
        return { kind: typeof e.value === 'string' ? 'string' : typeof e.value === 'number' ? 'number' : 'boolean' } as Ty
      case 'path': {
        const r = typeAt(scope, e.path)
        if (r.missingAt !== undefined) return fail(`unknown property ${e.path.slice(0, r.missingAt + 1).join('.')}`, e.at)
        return r.viaNullable ? { ...r.type!, nullable: true } : r.type
      }
      case 'list':
        return fail('a list can only follow "in"', e.at)
      case 'not': {
        const t = typeOf(e.e)
        if (t && base(t) !== 'boolean') return fail(`! needs yes/no, not ${label(t)}`, e.at)
        return { kind: 'boolean' }
      }
      case 'and':
      case 'or': {
        const l = typeOf(e.l)
        const r = typeOf(e.r)
        const op = e.t === 'and' ? '&&' : '||'
        for (const [t, side] of [[l, e.l], [r, e.r]] as const) {
          if (t && base(t) !== 'boolean') fail(`${op} needs yes/no on both sides, not ${label(t)}`, at(side))
        }
        return { kind: 'boolean' }
      }
      case 'cmp':
        return checkCmp(e)
    }
  }

  const at = (e: Expr): number => ('at' in e ? e.at : at(e.l))

  const equalable = (l: Ty, r: Ty, lExpr: Expr, rExpr: Expr, op: string): void => {
    if (l.kind === 'null' || r.kind === 'null') {
      const other = l.kind === 'null' ? r : l
      const otherExpr = l.kind === 'null' ? rExpr : lExpr
      if (!nullable(other)) fail(`${pathText(otherExpr)} is never empty`, at(otherExpr))
      return
    }
    for (const x of [l, r]) {
      if (x.kind === 'list' || x.kind === 'object') {
        fail(`${op} compares text, numbers, yes/no or dates, not ${label(x)}`, at(lExpr))
        return
      }
    }
    for (const [en, lit, enExpr] of [[l, rExpr, lExpr], [r, lExpr, rExpr]] as const) {
      if (en.kind === 'enum' && lit.t === 'lit' && typeof lit.value === 'string' && !en.values.includes(lit.value)) {
        fail(`"${lit.value}" is not one of ${pathText(enExpr)}'s values: ${en.values.join(', ')}`, lit.at)
        return
      }
    }
    if (base(l) !== base(r)) fail(`${op} can't compare ${label(l)} with ${label(r)}`, at(lExpr))
  }

  const checkCmp = (e: Extract<Expr, { t: 'cmp' }>): Ty | undefined => {
    const l = typeOf(e.l)
    if (e.op === 'in') {
      if (e.r.t !== 'list') return fail('"in" needs a list: [..]', at(e.r))
      for (const item of e.r.items) {
        const r = typeOf(item)
        if (l && r) equalable(l, r, e.l, item, 'in')
      }
      return { kind: 'boolean' }
    }
    const r = typeOf(e.r)
    if (!l || !r) return { kind: 'boolean' }
    if (e.op === '==' || e.op === '!=') equalable(l, r, e.l, e.r, e.op)
    else if (e.op === 'contains') {
      const ok = (base(l) === 'string' && base(r) === 'string') || (l.kind === 'list' && base(l.of) === base(r))
      if (!ok) fail(`contains needs text in text, or an item in a list, not ${label(r)} in ${label(l)}`, e.at)
    } else {
      const ok = l.kind === r.kind && (l.kind === 'number' || l.kind === 'datetime')
      if (!ok) fail(`${e.op} needs two numbers or two dates, not ${label(l)} and ${label(r)}`, e.at)
    }
    return { kind: 'boolean' }
  }

  const t = typeOf(tree)
  if (want === 'boolean' && t && problems.length === 0 && base(t) !== 'boolean') {
    problems.push({ message: `the condition must be yes/no, not ${label(t)}`, at: 0 })
  }
  return problems
}

/** Runs a checked expression on a run's values (the scope's shape, as plain JSON). Datetimes are
 * milliseconds since the epoch. Null compares unequal to every non-null value (`x != 0` is true when
 * x is null); ordering and `contains` with null are false. */
export function evalExpr(text: string, values: Record<string, unknown>): unknown {
  return evaluate(parseExpr(text), values)
}

function evaluate(e: Expr, values: Record<string, unknown>): unknown {
  switch (e.t) {
    case 'lit':
      return e.value
    case 'path':
      return valueAt(values, e.path)
    case 'list':
      return e.items.map((i) => evaluate(i, values))
    case 'not':
      return !evaluate(e.e, values)
    case 'and':
      return Boolean(evaluate(e.l, values)) && Boolean(evaluate(e.r, values))
    case 'or':
      return Boolean(evaluate(e.l, values)) || Boolean(evaluate(e.r, values))
    case 'cmp': {
      const l = evaluate(e.l, values)
      const r = evaluate(e.r, values)
      switch (e.op) {
        case '==': return l === r
        case '!=': return l !== r
        case 'in': return Array.isArray(r) && r.includes(l)
        case 'contains':
          if (typeof l === 'string' && typeof r === 'string') return l.includes(r)
          return Array.isArray(l) && l.includes(r)
        default:
          if (typeof l !== 'number' || typeof r !== 'number') return false
          return e.op === '<' ? l < r : e.op === '>' ? l > r : e.op === '<=' ? l <= r : l >= r
      }
    }
  }
}
