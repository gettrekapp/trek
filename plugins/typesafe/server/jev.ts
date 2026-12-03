// The Jev client (Workflows W2a): one Decide question to TypeSafe's systemone API with plain fetch.
// The key is in a slot the host owns (the server's secrets file); the endpoint can be pointed at a
// test's stub. Each attempt has its own time limit; rate limits, overload, server errors, time-outs
// and network errors are tried again (3 tries in all); a rejected key or question fails at once.
import { MAX_ERROR_BYTES, MAX_JSON_BYTES, readBodyCapped, type KeySlot } from '../../../src/shared/plugins/server.ts'
import type { DecisionReply, DecisionRequest, JevAnswerRaw } from '../../../src/shared/plugins/decisions.ts'

export const JEV_BASE_URL = 'https://api.typesafe.ai'
export const JEV_MODEL = 'jev-latest'
const ATTEMPT_TIMEOUT_MS = 30_000
/** The waits before the second and third tries */
const RETRY_WAITS_MS = [1000, 4000]

export interface JevClientOptions {
  key: KeySlot
  /** The API's base URL (a test's stub); default https://api.typesafe.ai */
  endpoint?: string
  fetch?: typeof fetch
  /** Waits between tries (tests pass one that doesn't); rejects when `signal` aborts */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Each attempt's time limit in ms (default 30 000) */
  timeoutMs?: number
  /** Makes each attempt's time-limit signal; default AbortSignal.timeout(timeoutMs) (tests fire theirs by hand) */
  attemptTimeout?: () => AbortSignal
}

export interface JevClient {
  /** A key is stored; false when the secrets file can't be read */
  hasKey(): boolean
  ask(req: DecisionRequest, signal?: AbortSignal): Promise<DecisionReply>
}

/** A failure worth another try */
class Retryable extends Error {}

const stopped = (): Error => new Error('the request was stopped')
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(stopped())
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(stopped())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** The message in an error reply ({ error: { message } }, { message } or { detail }), else the status */
async function apiMessage(res: Response): Promise<string> {
  try {
    const body = JSON.parse((await readBodyCapped(res, MAX_ERROR_BYTES, "TypeSafe's error")).toString('utf8'))
    const message = body?.error?.message ?? body?.message ?? body?.detail
    if (typeof message === 'string' && message.trim()) return message.trim()
  } catch {
    // not JSON: the status says enough
  }
  return `TypeSafe returned ${res.status}`
}

export function createJevClient(options: JevClientOptions): JevClient {
  const base = (options.endpoint ?? JEV_BASE_URL).replace(/\/+$/, '')
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? abortableSleep
  const timeoutMs = options.timeoutMs ?? ATTEMPT_TIMEOUT_MS
  const attemptTimeout = options.attemptTimeout ?? ((): AbortSignal => AbortSignal.timeout(timeoutMs))

  const hasKey = (): boolean => {
    try {
      return options.key.get() !== null
    } catch {
      return false
    }
  }

  const tooSlow = (): Retryable => new Retryable(`TypeSafe did not answer within ${timeoutMs / 1000} s`)

  async function attempt(apiKey: string, body: string, signal?: AbortSignal): Promise<DecisionReply> {
    const timeout = attemptTimeout()
    let res: Response
    try {
      res = await doFetch(`${base}/v1/systemone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
    } catch (err) {
      if (signal?.aborted) throw stopped()
      if (timeout.aborted) throw tooSlow()
      const code = (err as { cause?: { code?: unknown } }).cause?.code
      throw new Retryable(`could not reach TypeSafe: ${(err as Error).message}${typeof code === 'string' && code ? ` (${code})` : ''}`)
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {})
      throw new Error('TypeSafe rejected the key')
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {})
      throw new Retryable(res.status === 429 ? 'TypeSafe is limiting requests for this key' : res.status === 529 ? 'TypeSafe is overloaded' : `TypeSafe returned ${res.status}`)
    }
    if (!res.ok) {
      const message = await apiMessage(res)
      // a stop while the error body was read is a stop, not the API's answer
      if (signal?.aborted) throw stopped()
      throw new Error(`TypeSafe refused the question: ${message}`)
    }
    let text: string
    try {
      text = (await readBodyCapped(res, MAX_JSON_BYTES, "TypeSafe's reply")).toString('utf8')
    } catch (err) {
      if (signal?.aborted) throw stopped()
      if (timeout.aborted) throw tooSlow()
      throw new Error((err as Error).message)
    }
    let parsed: { answers?: Record<string, unknown>; usage?: { input_tokens?: unknown; output_tokens?: unknown } }
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error("TypeSafe's reply is not JSON")
    }
    const answer = parsed?.answers?.decision
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) throw new Error("TypeSafe's reply has no answer")
    return { answer: answer as JevAnswerRaw, usage: { inputTokens: count(parsed.usage?.input_tokens), outputTokens: count(parsed.usage?.output_tokens) } }
  }

  return {
    hasKey,
    async ask(req, signal) {
      if (signal?.aborted) throw stopped()
      const apiKey = options.key.get()
      if (!apiKey) throw new Error('no TypeSafe key is set')
      const body = JSON.stringify({ model: JEV_MODEL, state: req.state, questions: { decision: req.question } })
      let last = new Error('TypeSafe was not asked')
      for (let i = 0; i <= RETRY_WAITS_MS.length; i++) {
        if (i > 0) await sleep(RETRY_WAITS_MS[i - 1], signal)
        if (signal?.aborted) throw stopped()
        try {
          return await attempt(apiKey, body, signal)
        } catch (err) {
          if (!(err instanceof Retryable)) throw err
          last = err
        }
      }
      throw new Error(`${last.message} (tried ${RETRY_WAITS_MS.length + 1} times)`)
    }
  }
}
