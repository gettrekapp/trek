// The preview plugin's trek-cloud client (hosted previews P2): the Trek-facing /v1 calls, each with a
// timeout (30 s; create and deploy 3 min, as the cloud runs several Fly calls with settle waits and
// retries; the snapshot upload 10 min). The upload streams a file with its Content-Length, so
// the cloud refuses an oversize body at once. Errors are CloudError: the cloud's own code, OFFLINE
// for a network failure or timeout, or INTERNAL for a 2xx answer that isn't JSON (a snapshot file
// that can't be read is a plain Error). The key goes only in the Authorization header: never in a message.
import { createReadStream, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { PreviewDeploySummary } from '../shared/types.ts'

export type CloudErrorCode = 'UNAUTHORIZED' | 'NOT_FOUND' | 'TOO_LARGE' | 'BUSY' | 'FLY' | 'STORAGE' | 'BAD_REQUEST' | 'INTERNAL' | 'OFFLINE'

export class CloudError extends Error {
  readonly code: CloudErrorCode
  readonly status: number
  constructor(code: CloudErrorCode, message: string, status = 0) {
    super(message)
    this.name = 'CloudError'
    this.code = code
    this.status = status
  }
}

export interface CloudEnvironment {
  id: string
  url: string
  label?: string
  size?: string
  state: 'creating' | 'building' | 'live' | 'sleeping' | 'failed'
  latestDeploy: PreviewDeploySummary | null
}

export interface DeployRequest {
  snapshotId: string
  composeFiles: string[]
  service: string
  port: number
  env: Record<string, string>
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const KNOWN: ReadonlySet<string> = new Set(['UNAUTHORIZED', 'NOT_FOUND', 'TOO_LARGE', 'BUSY', 'FLY', 'STORAGE', 'BAD_REQUEST', 'INTERNAL'])

/** The cloud URL, checked: https, or http on loopback; no trailing slash */
export function checkCloudUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('the preview service URL must be an https URL')
  }
  const ok = u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname))
  if (!ok || u.username || u.password || u.search || u.hash) throw new Error('the preview service URL must be an https URL')
  return u.toString().replace(/\/+$/, '')
}

/** Per-call timeouts in ms (tests make them short) */
export interface CloudTimeouts {
  timeoutMs?: number
  createTimeoutMs?: number
  deployTimeoutMs?: number
  uploadTimeoutMs?: number
}

export class CloudClient {
  readonly base: string
  readonly #key: string
  readonly #timeoutMs: number
  readonly #createTimeoutMs: number
  readonly #deployTimeoutMs: number
  readonly #uploadTimeoutMs: number

  constructor(opts: { url: string; key: string } & CloudTimeouts) {
    this.base = checkCloudUrl(opts.url)
    this.#key = opts.key
    this.#timeoutMs = opts.timeoutMs ?? 30_000
    this.#createTimeoutMs = opts.createTimeoutMs ?? 3 * 60_000
    this.#deployTimeoutMs = opts.deployTimeoutMs ?? 3 * 60_000
    this.#uploadTimeoutMs = opts.uploadTimeoutMs ?? 10 * 60_000
  }

  create(body: { label: string; size: string }): Promise<{ id: string; url: string }> {
    return this.#json('POST', '/v1/environments', body, this.#createTimeoutMs)
  }
  list(): Promise<{ id: string; url: string; state: string; label: string; lastDeployAt: number | null }[]> {
    return this.#json('GET', '/v1/environments')
  }
  status(id: string): Promise<CloudEnvironment> {
    return this.#json('GET', `/v1/environments/${encodeURIComponent(id)}`)
  }
  deploy(id: string, body: DeployRequest): Promise<{ deployId: string }> {
    return this.#json('POST', `/v1/environments/${encodeURIComponent(id)}/deploys`, body, this.#deployTimeoutMs)
  }
  log(id: string, deployId: string, after: number): Promise<{ lines: { seq: number; text: string }[]; done: boolean }> {
    return this.#json('GET', `/v1/environments/${encodeURIComponent(id)}/deploys/${encodeURIComponent(deployId)}/log?after=${Math.max(0, Math.floor(after))}`)
  }
  async delete(id: string): Promise<void> {
    await this.#json('DELETE', `/v1/environments/${encodeURIComponent(id)}`)
  }

  /** PUT the file as the environment's snapshot, streamed with its Content-Length. A file that can't
   *  be read rejects with a plain Error (not OFFLINE: the cloud isn't at fault). */
  uploadSnapshot(id: string, file: string): Promise<{ snapshotId: string; bytes: number }> {
    let size: number
    try {
      size = statSync(file).size
    } catch (err) {
      return Promise.reject(snapshotFileError(err))
    }
    return this.#request('PUT', `/v1/environments/${encodeURIComponent(id)}/snapshot`, {
      headers: { 'content-type': 'application/gzip', 'content-length': String(size) },
      body: (req, localFail) => {
        const rs = createReadStream(file).on('error', (e) => localFail(snapshotFileError(e)))
        rs.pipe(req)
        // A request destroyed (timeout) or answered early (413) leaves the file half read: closed on settle
        return () => rs.destroy()
      },
      timeoutMs: this.#uploadTimeoutMs
    }) as Promise<{ snapshotId: string; bytes: number }>
  }

  #json(method: string, path: string, body?: unknown, timeoutMs = this.#timeoutMs): Promise<any> {
    const text = body === undefined ? undefined : JSON.stringify(body)
    return this.#request(method, path, {
      headers: text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) },
      body: (req) => {
        req.end(text)
      },
      timeoutMs
    })
  }

  #request(
    method: string,
    path: string,
    opts: { headers: Record<string, string>; body: (req: http.ClientRequest, localFail: (err: Error) => void) => (() => void) | void; timeoutMs: number }
  ): Promise<unknown> {
    const url = new URL(this.base + path)
    const lib = url.protocol === 'https:' ? https : http
    const where = url.host
    return new Promise((resolve, reject) => {
      let settled = false
      let cleanup: (() => void) | void = undefined
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        // An answer before the whole body went (an early 413): stop sending
        if (!req.writableFinished) req.destroy()
        if (cleanup) cleanup()
        fn()
      }
      let local: Error | null = null
      const req = lib.request(url, { method, headers: { ...opts.headers, authorization: `Bearer ${this.#key}`, accept: 'application/json' } }, (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size <= 4 * 1024 * 1024) chunks.push(c)
        })
        res.on('error', () => settle(() => reject(new CloudError('OFFLINE', `the preview service at ${where} closed the connection`))))
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf8')
          if (status === 204) return settle(() => resolve(null))
          let parsed: any = undefined
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = undefined
          }
          if (status >= 200 && status < 300) {
            if (parsed === undefined || size > 4 * 1024 * 1024) {
              return settle(() => reject(new CloudError('INTERNAL', "the preview service sent an answer Trek couldn't read", status)))
            }
            return settle(() => resolve(parsed))
          }
          const code = typeof parsed?.code === 'string' && KNOWN.has(parsed.code) ? (parsed.code as CloudErrorCode) : status === 401 ? 'UNAUTHORIZED' : status === 404 ? 'NOT_FOUND' : 'INTERNAL'
          const message = typeof parsed?.message === 'string' ? parsed.message.slice(0, 500) : `the preview service answered ${status}`
          settle(() => reject(new CloudError(code, message, status)))
        })
      })
      const timer = setTimeout(() => {
        settle(() => reject(new CloudError('OFFLINE', `the preview service at ${where} timed out after ${Math.round(opts.timeoutMs / 1000)} s`)))
        req.destroy()
      }, opts.timeoutMs)
      req.on('error', (e: NodeJS.ErrnoException) => {
        if (local) return settle(() => reject(local))
        settle(() => reject(new CloudError('OFFLINE', `the preview service at ${where} could not be reached (${e.code ?? 'network error'})`)))
      })
      cleanup = opts.body(req, (err) => {
        local = err
        req.destroy(err)
      })
    })
  }
}

function snapshotFileError(err: unknown): Error {
  const code = (err as NodeJS.ErrnoException)?.code
  return new Error(`the snapshot file could not be read (${code ?? (err instanceof Error ? err.message : String(err))})`)
}
