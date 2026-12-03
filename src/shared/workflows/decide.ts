// A Decide step's pure parts (Workflows W2a): the state it sends, its question as Jev reads it, Jev's
// answer as the step's answer, and the one-shot agent's prompt and reply. The server's handler
// (server/src/workflows/nodes.ts) does the asking; everything here is testable without it.
import type { JevAnswerRaw, JevQuestion } from '../plugins/decisions.ts'
import { valueAt } from './properties.ts'
import { decideKeys, decideOptions } from './registry.ts'

export type { JevAnswerRaw, JevQuestion } from '../plugins/decisions.ts'

/** A Decide step's answer, whichever provider gave it */
export interface DecideAnswer {
  /** One of the step's keys */
  answer: string
  /** The probability of `answer`, 0–1 */
  confidence: number
  /** The agent's one sentence; empty for Jev */
  reason: string
  /** Jev only: key → probability */
  probabilities?: Record<string, number>
}

/** The most characters of an agent's reply that are read */
const MAX_REPLY = 20_000
const MAX_REASON = 500

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const unit = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0)

/** The state sent with the question: each path (dotted) with its value in this run, null when missing; then `context` when it has text */
export function decideStateOf(paths: readonly string[], values: unknown, renderedContext: string): Record<string, unknown> {
  const state: Record<string, unknown> = {}
  for (const path of paths) state[path] = valueAt(values, path.split('.'))
  if (renderedContext.trim() !== '') state.context = renderedContext
  return state
}

/** The step's question as TypeSafe's systemone API takes it; `instructions` is the rendered question */
export function jevQuestion(config: Record<string, unknown>, instructions: string): JevQuestion {
  if (config.mode === 'yesno') {
    const yes = text(config.yesMeans)
    const no = text(config.noMeans)
    return yes || no ? { type: 'noul', instructions, criteria: { true: yes || 'yes', false: no || 'no' } } : { type: 'noul', instructions }
  }
  const options = decideOptions(config)
  if (config.mode === 'score') return { type: 'score', instructions, criteria: options.map((o) => o.description.trim() || o.key) }
  return { type: 'choice', instructions, criteria: Object.fromEntries(options.map((o) => [o.key, o.description.trim() || null])) }
}

/**
 * Jev's answer as the step's: the most likely key (the first on a tie) and its probability. Score's
 * probabilities come by level index and are mapped to the level keys; its fractional expected value
 * is not used. Yes/no: `yes` when the probability of yes is at least 0.5, confidence the larger side.
 * Throws when the answer lacks what the mode needs.
 */
export function fromJev(config: Record<string, unknown>, raw: JevAnswerRaw): DecideAnswer {
  if (config.mode === 'yesno') {
    if (typeof raw.noul !== 'number' || !Number.isFinite(raw.noul)) throw new Error("TypeSafe's answer has no yes/no probability")
    const p = unit(raw.noul)
    return { answer: p >= 0.5 ? 'yes' : 'no', confidence: Math.max(p, 1 - p), reason: '', probabilities: { yes: p, no: 1 - p } }
  }
  const keys = decideKeys(config)
  if (keys.length === 0) throw new Error('this Decide step has no options')
  const probs = raw.probabilities
  if (!isObject(probs)) {
    if (config.mode !== 'score' && typeof raw.choice === 'string' && keys.includes(raw.choice) && typeof raw.confidence === 'number') {
      return { answer: raw.choice, confidence: unit(raw.confidence), reason: '' }
    }
    throw new Error("TypeSafe's answer has no probabilities")
  }
  const probabilities = Object.fromEntries(keys.map((k, i) => [k, unit(probs[config.mode === 'score' ? String(i) : k])]))
  let best = keys[0]
  for (const k of keys) if (probabilities[k] > probabilities[best]) best = k
  return { answer: best, confidence: probabilities[best], reason: '', probabilities }
}

/** The one-shot agent's prompt: the question, the keys with their meanings, the state as JSON, and the reply shape */
export function agentPrompt(config: Record<string, unknown>, question: string, state: Record<string, unknown>): string {
  const keys = decideKeys(config)
  const lines = [
    'You are making one decision for an automated workflow. Read the question and the information, then answer with JSON only.',
    '',
    'Question:',
    question.trim(),
    ''
  ]
  if (config.mode === 'yesno') {
    lines.push('Answer yes or no.')
    const yes = text(config.yesMeans)
    const no = text(config.noMeans)
    if (yes) lines.push(`yes means: ${yes}`)
    if (no) lines.push(`no means: ${no}`)
  } else {
    lines.push(config.mode === 'score' ? 'Levels, from lowest to highest (answer with one key):' : 'Options (answer with one key):')
    for (const o of decideOptions(config)) lines.push(o.description.trim() ? `- ${o.key}: ${o.description.trim()}` : `- ${o.key}`)
  }
  lines.push(
    '',
    'Information (JSON):',
    JSON.stringify(state, null, 2),
    '',
    'Reply with only this JSON object and nothing else:',
    `{"answer": "<one of: ${keys.join(', ')}>", "confidence": <a number from 0 to 1: how likely your answer is right>, "reason": "<one sentence>"}`
  )
  return lines.join('\n')
}

/** Each balanced {…} in `text` that parses as JSON, in the order they start (braces inside strings ignored) */
function jsonObjects(text: string): unknown[] {
  const found: unknown[] = []
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) {
        try {
          found.push(JSON.parse(text.slice(start, i + 1)))
        } catch {
          // not JSON: try the next brace
        }
        break
      }
    }
  }
  return found
}

/** The agent's reply as the step's answer: the first JSON object with an `answer`, checked against `keys`; else what is wrong */
export function parseAgentReply(reply: string, keys: readonly string[]): { ok: true; answer: DecideAnswer } | { ok: false; problem: string } {
  const found = jsonObjects(reply.slice(0, MAX_REPLY)).find((v) => isObject(v) && Object.hasOwn(v, 'answer'))
  if (!isObject(found)) return { ok: false, problem: 'the reply has no JSON object with an "answer"' }
  const { answer, confidence, reason } = found
  if (typeof answer !== 'string' || !keys.includes(answer)) {
    return { ok: false, problem: `"answer" must be one of ${keys.join(', ')}${typeof answer === 'string' ? ` (it was "${answer.slice(0, 40)}")` : ''}` }
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return { ok: false, problem: '"confidence" must be a number from 0 to 1' }
  if (reason !== undefined && typeof reason !== 'string') return { ok: false, problem: '"reason" must be text' }
  return { ok: true, answer: { answer, confidence, reason: typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON) : '' } }
}

/** The prompt for the one retry: the first prompt, then what was wrong with the reply */
export function agentRetryPrompt(prompt: string, problem: string): string {
  return `${prompt}\n\nYour last reply could not be used: ${problem}. Reply again with only the JSON object.`
}
