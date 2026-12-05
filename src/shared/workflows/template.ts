// {{ path }} templates in workflow text fields: prompts, commands, notes. Paths only, no expressions.
import type { PropertyType } from '../model/workflows.ts'
import { typeAt, valueAt } from './properties.ts'
import type { ExprProblem } from './expr.ts'

const HOLE = /\{\{([^}]*)\}\}/g
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

interface Hole { raw: string; path: string[] | null; at: number }

function holes(text: string): { holes: Hole[]; unclosedAt?: number } {
  const out: Hole[] = []
  let last = 0
  for (const m of text.matchAll(HOLE)) {
    const inner = m[1].trim()
    out.push({ raw: inner, path: PATH.test(inner) ? inner.split('.') : null, at: m.index })
    last = m.index + m[0].length
  }
  const open = text.indexOf('{{', last)
  return open >= 0 ? { holes: out, unclosedAt: open } : { holes: out }
}

export function templatePaths(text: string): string[][] {
  return holes(text).holes.flatMap((h) => (h.path ? [h.path] : []))
}

export function checkTemplate(text: string, scope: PropertyType): ExprProblem[] {
  const { holes: found, unclosedAt } = holes(text)
  const problems: ExprProblem[] = []
  for (const h of found) {
    if (!h.path) { problems.push({ message: `{{ ${h.raw} }} must be a property path like ticket.id`, at: h.at }); continue }
    const r = typeAt(scope, h.path)
    if (r.missingAt !== undefined) problems.push({ message: `unknown property ${h.path.slice(0, r.missingAt + 1).join('.')}`, at: h.at })
    else if (r.type!.kind === 'object') problems.push({ message: `{{ ${h.raw} }} is an object: name one of its fields`, at: h.at })
  }
  if (unclosedAt !== undefined) problems.push({ message: '"{{" is not closed', at: unclosedAt })
  return problems
}

const scalar = (x: unknown): x is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof x)

/** One hole's value as text; throws when it is empty in this run, an object, or a list of objects */
function holeText(inner: string, values: Record<string, unknown>): string {
  const raw = inner.trim()
  if (!PATH.test(raw)) throw new Error(`{{ ${raw} }} must be a property path like ticket.id`)
  const v = valueAt(values, raw.split('.'))
  if (v === null || v === undefined) throw new Error(`{{ ${raw} }} is empty in this run`)
  if (Array.isArray(v)) {
    if (!v.every(scalar)) throw new Error(`{{ ${raw} }} is a list of objects`)
    return v.join(', ')
  }
  if (scalar(v)) return String(v)
  throw new Error(`{{ ${raw} }} is an object: name one of its fields`)
}

/** The text with each hole filled; throws when a hole's value is empty (null) in this run. */
export function renderTemplate(text: string, values: Record<string, unknown>): string {
  return text.replace(HOLE, (_m, inner: string) => holeText(inner, values))
}

type QuoteState = 'outside' | 'single' | 'double' | 'ansi'
type FrameKind = 'top' | 'group' | 'sub' | 'back' | 'arith' | 'dbracket' | 'param' | 'subscript'

interface Frame {
  kind: FrameKind
  quote: QuoteState
  /** Open brackets of the frame's own kind (parentheses, braces, brackets) */
  depth: number
  /** Some word of the simple command is one that evaluates its arguments */
  evalCmd: boolean
  /** The command word of the simple command has been seen */
  cmdDone: boolean
  /** The holes of the simple command so far */
  cmdHoles: ShellHole[]
  /** The simple command's command word, when it is a plain word */
  cmdWord?: string
  /** The words after the command word so far, and where the latest began */
  args: number
  argAt: number
  /** The argument word (its number in `args`) that last held a hole; 0: none */
  holeArg: number
}

interface ShellHole { at: number; end: number; inner: string; state: QuoteState; refusal?: string }

const refusals = {
  single: (inner: string) => `{{ ${inner.trim()} }} is inside '…' quotes: remove them, values are passed safely as they are`,
  sub: (inner: string) => `{{ ${inner.trim()} }} is inside $( ) or backticks: move it out, e.g. into a variable first`,
  heredoc: (inner: string) => `{{ ${inner.trim()} }} is in or after a heredoc: pass it another way`,
  param: (inner: string) => `{{ ${inner.trim()} }} can't be used inside \${ }: the shell may evaluate it`,
  evaluated: (inner: string) => `{{ ${inner.trim()} }} can't be used here: the shell would evaluate it`
}
// Evaluate their arguments wherever they appear in a simple command; `.` and `source` only as the command itself
const EVALUATORS = new Set(['let', 'eval', 'declare', 'typeset', 'local', 'export', 'readonly', 'trap'])
const SOURCERS = new Set(['.', 'source'])
// As the command: they take variable (or alias) names, whose array subscripts the shell evaluates
const NAME_TAKERS = new Set(['read', 'unset', 'alias', 'mapfile', 'readarray', 'getopts'])
// As the command, with a `-v` word: `printf -v name`, `test -v name` / `[ -v name ]` name a variable
const V_TAKERS = new Set(['printf', 'test', '['])
// Words before the command word of a simple command
const PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'command', 'builtin', 'exec'])

/**
 * Finds each hole in a shell command with the quoting it sits in, and the places where a hole can't
 * be placed safely (`refusal`). A small tracker, not a shell: sh quoting ('…', "…", $'…', backslashes),
 * $( ), backticks, comments, heredocs and the contexts that evaluate their words are told apart;
 * what it can't place it refuses. `\{{` is a literal `{{` (the backslash is dropped), anywhere.
 */
function shellScan(text: string): { holes: ShellHole[]; escapes: number[] } {
  const holes: ShellHole[] = []
  const escapes: number[] = []
  const mk = (kind: FrameKind): Frame => ({ kind, quote: 'outside', depth: 0, evalCmd: false, cmdDone: false, cmdHoles: [], args: 0, argAt: 0, holeArg: 0 })
  const stack: Frame[] = [mk('top')]
  const wordStart = (at: number): boolean => at === 0 || /[\s;&|()<>`]/.test(text[at - 1])
  /** A word after the command word begins at `at` (outside quotes) */
  const argWord = (f: Frame, at: number): void => {
    if (f.cmdDone && wordStart(at)) { f.args++; f.argAt = at }
  }
  const evaluating = (f: Frame): void => {
    f.evalCmd = true
    for (const h of f.cmdHoles) h.refusal ??= refusals.evaluated(h.inner)
  }
  let heredoc = false
  let i = 0
  while (i < text.length) {
    const f = stack[stack.length - 1]
    const c = text[i]
    if (c === '\\' && text[i + 1] === '{' && text[i + 2] === '{') { escapes.push(i); i += 3; continue }
    if (c === '{' && text[i + 1] === '{') {
      const m = /^\{\{([^}]*)\}\}/.exec(text.slice(i))
      if (m) {
        const inner = m[1]
        if (f.quote === 'outside') argWord(f, i)
        // printf reads options from its first argument: a value starting it could be `-v name`
        const printfOption = f.cmdWord === 'printf' && f.args === 1 && /^"*$/.test(text.slice(f.argAt, i))
        // test / [: holes in two adjacent arguments let one value be the operator (`-v`) and the next its variable name
        if ((f.cmdWord === 'test' || f.cmdWord === '[') && f.args > 0) {
          if (f.holeArg === f.args - 1 && f.holeArg > 0) evaluating(f)
          f.holeArg = f.args
        }
        let refusal: string | undefined
        if (heredoc) refusal = refusals.heredoc(inner)
        else if (stack.some((x) => x.kind === 'sub' || x.kind === 'back')) refusal = refusals.sub(inner)
        else if (stack.some((x) => x.kind === 'param')) refusal = refusals.param(inner)
        else if (stack.some((x) => x.kind === 'arith' || x.kind === 'dbracket' || x.kind === 'subscript') || f.evalCmd || printfOption) refusal = refusals.evaluated(inner)
        else if (f.quote === 'single' || f.quote === 'ansi') refusal = refusals.single(inner)
        const hole: ShellHole = { at: i, end: i + m[0].length, inner, state: f.quote, ...(refusal ? { refusal } : {}) }
        holes.push(hole)
        f.cmdHoles.push(hole)
        f.cmdDone = true
        i += m[0].length
        continue
      }
    }
    if (f.quote === 'single') { if (c === "'") f.quote = 'outside'; i++; continue }
    if (f.quote === 'ansi') {
      if (c === '\\') i++
      else if (c === "'") f.quote = 'outside'
      i++
      continue
    }
    if (c === '\\') { i += 2; continue }
    if (c === '`') {
      if (f.kind === 'back' && f.quote === 'outside') stack.pop()
      else stack.push(mk('back'))
      i++
      continue
    }
    if (f.quote === 'double') {
      if (c === '"') f.quote = 'outside'
      else if (c === '$' && text[i + 1] === '(') { stack.push(mk(text[i + 2] === '(' ? 'arith' : 'sub')); i += text[i + 2] === '(' ? 3 : 2; continue }
      else if (c === '$' && text[i + 1] === '{') { stack.push(mk('param')); i += 2; continue }
      else if (c === '$' && text[i + 1] === '[') { stack.push(mk('subscript')); i += 2; continue }
      i++
      continue
    }
    // Outside quotes
    if (c === "'" || c === '"' || c === '$') { argWord(f, i); if (wordStart(i)) f.cmdDone = true }
    if (c === "'") { f.quote = 'single'; i++; continue }
    if (c === '"') { f.quote = 'double'; i++; continue }
    if (c === '$' && text[i + 1] === "'") { f.quote = 'ansi'; i += 2; continue }
    if (c === '$' && text[i + 1] === '{') { stack.push(mk('param')); i += 2; continue }
    if (c === '$' && text[i + 1] === '[') { stack.push(mk('subscript')); i += 2; continue }
    if (c === '$' && text[i + 1] === '(') {
      const arith = text[i + 2] === '('
      stack.push(mk(arith ? 'arith' : 'sub'))
      i += arith ? 3 : 2
      continue
    }
    if (c === '#' && (i === 0 || /[\s;&|(`)]/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (c === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') i += 3
      else { if (f.kind !== 'arith' && f.kind !== 'dbracket') heredoc = true; i += 2 }
      continue
    }
    if (c === '(') {
      if (f.kind === 'arith') f.depth++
      else {
        const arith = text[i + 1] === '('
        stack.push(mk(arith ? 'arith' : 'group'))
        if (arith) i++
      }
      i++
      continue
    }
    if (c === ')') {
      if (f.kind === 'arith') {
        if (f.depth > 0) f.depth--
        else { stack.pop(); if (text[i + 1] === ')') i++ }
      } else if ((f.kind === 'sub' || f.kind === 'group') && stack.length > 1) stack.pop()
      i++
      continue
    }
    if (c === '[' && text[i + 1] === '[') { stack.push(mk('dbracket')); i += 2; continue }
    if (c === ']' && text[i + 1] === ']' && f.kind === 'dbracket') { stack.pop(); i += 2; continue }
    if (c === '[' && i > 0 && /[A-Za-z0-9_]/.test(text[i - 1])) { stack.push(mk('subscript')); i++; continue }
    if (f.kind === 'subscript') {
      if (c === '[') f.depth++
      else if (c === ']') { if (f.depth > 0) f.depth--; else stack.pop() }
    }
    if (f.kind === 'param') {
      if (c === '{') f.depth++
      else if (c === '}') { if (f.depth > 0) f.depth--; else stack.pop() }
    }
    if (c === ';' || c === '&' || c === '|' || c === '\n') { Object.assign(f, { cmdHoles: [], evalCmd: false, cmdDone: false, cmdWord: undefined, args: 0, argAt: 0, holeArg: 0 }); i++; continue }
    if (wordStart(i)) {
      const w = /^[^\s;&|()<>'"`$\\]+/.exec(text.slice(i))
      if (w) {
        const word = w[0]
        const atCommand = !f.cmdDone && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && !PREFIXES.has(word)
        if (atCommand) { f.cmdDone = true; f.cmdWord = word }
        else argWord(f, i)
        const vWord = word === '-v' || (f.cmdWord === 'printf' && word.startsWith('-v'))
        if (EVALUATORS.has(word) || (atCommand && (SOURCERS.has(word) || NAME_TAKERS.has(word))) || (!atCommand && vWord && V_TAKERS.has(f.cmdWord ?? ''))) evaluating(f)
      }
    }
    i++
  }
  return { holes, escapes }
}

/** A shell command's text with each literal `\{{` blanked (same length), so it is not read as a hole */
function withoutEscapes(text: string, escapes: number[]): string {
  let plain = text
  for (const at of escapes) plain = plain.slice(0, at) + '   ' + plain.slice(at + 3)
  return plain
}

/** templatePaths for a shell command: a literal `\{{` is not a hole (Workflows W5) */
export function shellTemplatePaths(text: string): string[][] {
  return templatePaths(withoutEscapes(text, shellScan(text).escapes))
}

/** checkTemplate, plus the holes a shell command can't place safely (a shell command passes values through its environment) */
export function checkShellTemplate(text: string, scope: PropertyType): ExprProblem[] {
  const { holes: found, escapes } = shellScan(text)
  const problems = checkTemplate(withoutEscapes(text, escapes), scope)
  for (const h of found) if (h.refusal) problems.push({ message: h.refusal, at: h.at })
  return problems.sort((a, b) => a.at - b.at)
}

/**
 * A shell command's template: values never enter the command text. Hole i becomes the environment
 * variable TREK_WF_i, read as "${TREK_WF_i}" (bare) or ${TREK_WF_i} (already inside "…"). A value is
 * only placed where the shell treats it as plain text: a hole in '…' or $'…', inside $( ) or backticks,
 * after a heredoc, or in a context the shell evaluates (arithmetic, [[ ]], let, eval, export…) throws.
 * Holes in a comment are left as they are. `\{{` is a literal `{{` (the backslash is removed).
 */
export function renderShellCommand(text: string, values: Record<string, unknown>): { command: string; env: Record<string, string> } {
  const { holes: found, escapes } = shellScan(text)
  const env: Record<string, string> = {}
  const edits: { at: number; end: number; to: string }[] = escapes.map((at) => ({ at, end: at + 1, to: '' }))
  found.forEach((h, i) => {
    if (h.refusal) throw new Error(h.refusal)
    const name = `TREK_WF_${i + 1}`
    env[name] = holeText(h.inner, values)
    edits.push({ at: h.at, end: h.end, to: h.state === 'double' ? `\${${name}}` : `"\${${name}}"` })
  })
  edits.sort((a, b) => a.at - b.at)
  let command = ''
  let last = 0
  for (const e of edits) { command += text.slice(last, e.at) + e.to; last = e.end }
  return { command: command + text.slice(last), env }
}
