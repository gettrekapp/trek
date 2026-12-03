// The condition language of If nodes (PROTOCOL.md, "Workflows"): typed, no calls. parseExpr makes
// the tree, checkExpr types it against a node's scope, evalExpr runs it on a run's values.
import type { PropertyType } from '../model/workflows.ts'
import { fieldOf, typeLabel } from './properties.ts'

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

function tokenize(text: string): Tok[] {
  const toks: Tok[] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === '"' || c === "'") {
      const start = i
      let v = ''
      i++
      while (i < text.length && text[i] !== c) {
        if (text[i] === '\\' && i + 1 < text.length) { v += text[i + 1]; i += 2 } else v += text[i++]
      }
      if (i >= text.length) throw new ExprError('unclosed text', start)
      i++
      toks.push({ k: 'str', v, at: start })
      continue
    }
    const num = /^\d+(\.\d+)?/.exec(text.slice(i))
    if (num) { toks.push({ k: 'num', v: Number(num[0]), at: i }); i += num[0].length; continue }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))
    if (id) { toks.push({ k: 'id', v: id[0], at: i }); i += id[0].length; continue }
    const op = OPS.find((o) => text.startsWith(o, i))
    if (!op) throw new ExprError(`unexpected "${c}"`, i)
    toks.push({ k: 'op', v: op, at: i })
    i += op.length
  }
  toks.push({ k: 'eof', at: text.length })
  return toks
}

export function parseExpr(text: string): Expr {
  const toks = tokenize(text)
  let pos = 0
  const peek = (): Tok => toks[pos]
  const isOp = (v: string): boolean => { const t = peek(); return t.k === 'op' && t.v === v }
  const isWord = (v: string): boolean => { const t = peek(); return t.k === 'id' && t.v === v }
  const unexpected = (t: Tok): ExprError =>
    t.k === 'eof' ? new ExprError('expected a value', t.at) : new ExprError(`unexpected "${'v' in t ? t.v : ''}"`, t.at)
  const expectOp = (v: string): void => { if (!isOp(v)) throw unexpected(peek()); pos++ }

  const primary = (): Expr => {
    const t = peek()
    if (t.k === 'num' || t.k === 'str') { pos++; return { t: 'lit', value: t.v, at: t.at } }
    if (t.k === 'op' && t.v === '(') { pos++; const e = or(); expectOp(')'); return e }
    if (t.k === 'op' && t.v === '[') {
      pos++
      const items: Expr[] = []
      if (!isOp(']')) {
        items.push(or())
        while (isOp(',')) { pos++; items.push(or()) }
      }
      expectOp(']')
      return { t: 'list', items, at: t.at }
    }
    if (t.k === 'id') {
      pos++
      if (t.v === 'true' || t.v === 'false') return { t: 'lit', value: t.v === 'true', at: t.at }
      if (t.v === 'null') return { t: 'lit', value: null, at: t.at }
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
      return { t: 'path', path, at: t.at }
    }
    throw unexpected(t)
  }
  const cmp = (): Expr => {
    const l = primary()
    const t = peek()
    const op = t.k === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(t.v) ? t.v : t.k === 'id' && (t.v === 'contains' || t.v === 'in') ? t.v : undefined
    if (!op) return l
    pos++
    return { t: 'cmp', op: op as CmpOp, l, r: primary(), at: t.at }
  }
  const not = (): Expr => {
    if (isOp('!')) { const at = peek().at; pos++; return { t: 'not', e: not(), at } }
    return cmp()
  }
  const and = (): Expr => {
    let l = not()
    while (isOp('&&')) { pos++; l = { t: 'and', l, r: not() } }
    return l
  }
  const or = (): Expr => {
    let l = and()
    while (isOp('||')) { pos++; l = { t: 'or', l, r: and() } }
    return l
  }
  const e = or()
  if (peek().k !== 'eof') throw unexpected(peek())
  return e
}
