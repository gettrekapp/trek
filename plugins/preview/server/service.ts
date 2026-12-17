// The preview plugin's service (hosted previews P2): deploy, status, log and delete for a worktree's
// branch against trek-cloud. One deploy at a time per branch on this server (CONFLICT busy), settings
// and account checked before anything reaches the cloud, the snapshot written to a temp file and
// removed after. Cloud errors become plugin errors (Decisions 2); a NOT_FOUND for a recorded
// environment (confirmed with its status when a deploy meets one) means the cloud deleted it (its
// TTL): the record is forgotten. A delete and a deploy never run at once on a branch.
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { pluginError, type PluginWorktree, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { DEFAULT_CLOUD_URL, MAX_SNAPSHOT_BYTES, type PreviewAccount, type PreviewLogLine, type PreviewRecordView, type PreviewStatus } from '../shared/types.ts'
import { CloudClient, CloudError, checkCloudUrl, type CloudTimeouts } from './cloud.ts'
import { RecordStore, type PreviewRecord, type RecordKey } from './records.ts'
import { resolveDeploySettings } from './settings.ts'
import { listSnapshotFiles, writeSnapshot } from './snapshot.ts'

export const OFF_MESSAGE = 'Preview environments are turned off for this project'
export const SECRET = 'preview'
/** The cloud's log page size: a shorter page is the log's end for now */
const LOG_PAGE = 1000

type Host = Pick<ServerPluginHost, 'secret' | 'dataFile' | 'run' | 'isEnabled' | 'repoSettings' | 'branchSettings' | 'checkedWorktree' | 'worktree' | 'busyWorktrees' | 'log'>

interface Account {
  url: string
  key: string
}

/** The cloud's error as the plugin answers it */
export function mapCloudError(err: unknown): Error {
  if (!(err instanceof CloudError)) return err instanceof Error ? err : new Error(String(err))
  switch (err.code) {
    case 'UNAUTHORIZED':
      return pluginError('NOT_SIGNED_IN', 'the preview service rejected the API key; set it again in Settings → Plugins → Preview environments')
    case 'BUSY':
      return pluginError('CONFLICT', 'a deploy is already running', { reason: 'busy' })
    case 'TOO_LARGE':
      return pluginError('BAD_REQUEST', `the snapshot is too large for the preview service (${err.message}); add big folders to .gitignore`, { reason: 'too-large' })
    case 'BAD_REQUEST':
      return pluginError('BAD_REQUEST', err.message)
    case 'NOT_FOUND':
      return pluginError('NOT_FOUND', err.message)
    default:
      return pluginError('UPSTREAM', `preview service: ${err.message}`)
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A URL the window may open and show: https, or http on a loopback host (the fake cloud in tests) */
export function usableUrl(u: unknown): boolean {
  if (typeof u !== 'string') return false
  try {
    const url = new URL(u)
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))
  } catch {
    return false
  }
}

const unusableUrl = (): Error => pluginError('UPSTREAM', 'the preview service answered an unusable URL')

export class PreviewService {
  readonly records: RecordStore
  /** What holds each branch now: one deploy or one delete at a time */
  readonly #busy = new Map<string, 'deploy' | 'delete'>()

  private readonly host: Host
  private readonly timeouts: CloudTimeouts

  constructor(host: Host, opts: { timeouts?: CloudTimeouts } = {}) {
    this.host = host
    this.timeouts = opts.timeouts ?? {}
    this.records = new RecordStore(host.dataFile('records.json'))
  }

  // ---- account ----------------------------------------------------------------------------------

  #account(): Account | null {
    const raw = this.host.secret(SECRET).get()
    if (!raw) return null
    try {
      const a = JSON.parse(raw) as Partial<Account>
      if (typeof a.key === 'string' && a.key) return { url: typeof a.url === 'string' && a.url ? a.url : DEFAULT_CLOUD_URL, key: a.key }
    } catch {
      // a slot that doesn't parse is no account
    }
    return null
  }

  account(): PreviewAccount {
    const a = this.#account()
    return { configured: a !== null, url: a?.url ?? DEFAULT_CLOUD_URL }
  }

  setAccount(url: string, key: string): void {
    this.host.secret(SECRET).set(JSON.stringify({ url: checkCloudUrl(url), key }))
  }

  clearAccount(): void {
    this.host.secret(SECRET).set(null)
  }

  #client(): CloudClient {
    const a = this.#account()
    if (!a) throw pluginError('NOT_SIGNED_IN', 'no preview service account: set the API key in Settings → Plugins → Preview environments')
    return new CloudClient({ ...this.timeouts, url: a.url, key: a.key })
  }

  async test(): Promise<{ ok: true; environments: number } | { ok: false; code: string; message: string }> {
    try {
      return { ok: true, environments: (await this.#client().list()).length }
    } catch (err) {
      const e = mapCloudError(err) as Error & { code?: string }
      return { ok: false, code: e.code ?? 'UPSTREAM', message: e.message }
    }
  }

  // ---- branch keys --------------------------------------------------------------------------------

  #keyOf(projectId: string, w: Pick<PluginWorktree, 'repoId' | 'branch'>): RecordKey {
    if (!w.branch) throw pluginError('BAD_REQUEST', 'the worktree has no branch checked out (detached HEAD)')
    return { projectId, repoId: w.repoId, branch: w.branch }
  }

  hasRecord(projectId: string, w: Pick<PluginWorktree, 'repoId' | 'branch'>): boolean {
    return w.branch ? this.records.get({ projectId, repoId: w.repoId, branch: w.branch }) !== null : false
  }

  recordOf(projectId: string, w: Pick<PluginWorktree, 'repoId' | 'branch'>): PreviewRecord | null {
    return w.branch ? this.records.get({ projectId, repoId: w.repoId, branch: w.branch }) : null
  }

  // ---- deploy -----------------------------------------------------------------------------------------

  /** This project's records for the window (no cloud call) */
  list(projectId: string): PreviewRecordView[] {
    return this.records.listFor(projectId).map((r) => ({
      repoId: r.repoId,
      branch: r.branch,
      url: r.url,
      size: r.size,
      ...(r.lastDeployAt ? { lastDeployAt: r.lastDeployAt } : {}),
      ...(r.lastSnapshotBytes ? { lastSnapshotBytes: r.lastSnapshotBytes } : {})
    }))
  }

  async deploy(projectId: string, worktreeId: unknown, overrides: { service?: unknown; port?: unknown } = {}): Promise<{ deployId: string; url: string }> {
    const w = await this.host.checkedWorktree(projectId, worktreeId, { refresh: true })
    if (!this.host.isEnabled(projectId)) throw pluginError('BAD_REQUEST', OFF_MESSAGE)
    const key = this.#keyOf(projectId, w)
    // Core is removing or moving the worktree: its files may be going away under the snapshot
    if (this.host.busyWorktrees().some((b) => b.projectId === projectId && b.worktree.path === w.path)) {
      throw pluginError('CONFLICT', "the worktree is being changed; try again when it's done", { reason: 'busy' })
    }
    const lock = JSON.stringify(key)
    const holder = this.#busy.get(lock)
    if (holder === 'deploy') throw pluginError('CONFLICT', 'a deploy is already running', { reason: 'busy' })
    if (holder === 'delete') throw pluginError('CONFLICT', 'the preview environment is being deleted', { reason: 'busy' })
    this.#busy.set(lock, 'deploy')
    try {
      const settings = resolveDeploySettings(this.host.repoSettings(projectId, w.repoId), this.host.branchSettings(projectId, w.repoId, w.branch as string), w.path, overrides)
      const client = this.#client()
      const files = await listSnapshotFiles(this.host.run, w.path)
      const tmp = this.host.dataFile(`upload-${randomBytes(8).toString('hex')}.tar.gz`)
      try {
        const snap = await writeSnapshot(w.path, files, tmp, { maxBytes: MAX_SNAPSHOT_BYTES })
        const label = (w.branch as string).split('/').pop() || 'preview'
        const attempt = async (record: PreviewRecord) => {
          const up = await client.uploadSnapshot(record.environmentId, tmp)
          let deployId: string
          try {
            ;({ deployId } = await client.deploy(record.environmentId, { snapshotId: up.snapshotId, composeFiles: settings.composeFiles, service: settings.service, port: settings.port, env: settings.env }))
          } catch (err) {
            // A timeout or a dropped connection: the cloud may have started the deploy anyway
            if (!(err instanceof CloudError && err.code === 'OFFLINE')) throw err
            const started = await this.#deployStartedAnyway(client, record)
            if (!started) throw err
            deployId = started
          }
          this.records.update(key, { lastDeployId: deployId, lastDeployAt: Date.now(), lastSnapshotBytes: snap.bytes }, record.environmentId)
          return { deployId, url: record.url }
        }
        const create = async (): Promise<PreviewRecord> => {
          let env: { id: string; url: string }
          try {
            env = await client.create({ label, size: settings.size })
          } catch (err) {
            if (err instanceof CloudError && err.code === 'OFFLINE') {
              throw pluginError('UPSTREAM', `preview service: ${err.message}; the environment may have been made anyway: the preview service deletes it after 7 days unused`)
            }
            throw err
          }
          if (!usableUrl(env.url)) throw unusableUrl()
          const record: PreviewRecord = { environmentId: env.id, url: env.url, size: settings.size }
          this.records.set(key, record)
          return record
        }
        try {
          const existing = this.records.get(key)
          try {
            return await attempt(existing ?? (await create()))
          } catch (err) {
            if (!(existing && err instanceof CloudError && err.code === 'NOT_FOUND')) throw err
            if (!(await this.#environmentGone(client, existing.environmentId))) throw err // a snapshot or deploy NOT_FOUND
            this.records.forget(key, existing.environmentId) // the cloud deleted it (TTL): start over once
            return await attempt(await create())
          }
        } catch (err) {
          throw mapCloudError(err)
        }
      } finally {
        rmSync(tmp, { force: true })
      }
    } finally {
      this.#busy.delete(lock)
    }
  }

  /** True only when the cloud says the environment itself is gone */
  async #environmentGone(client: CloudClient, environmentId: string): Promise<boolean> {
    try {
      await client.status(environmentId)
      return false
    } catch (err) {
      return err instanceof CloudError && err.code === 'NOT_FOUND'
    }
  }

  /** After a deploy request failed OFFLINE: the deploy the cloud started for it, if any: a latest
   *  deploy that isn't the recorded one (no clock test: the cloud's clock needn't match this server's;
   *  the branch lock means no other deploy from here ran meanwhile) */
  async #deployStartedAnyway(client: CloudClient, record: PreviewRecord): Promise<string | null> {
    try {
      const d = (await client.status(record.environmentId)).latestDeploy
      if (!d || d.id === record.lastDeployId) return null
      return d.state === 'building' || d.state === 'live' || d.state === 'failed' ? d.id : null
    } catch {
      return null
    }
  }

  // ---- status, log, delete ---------------------------------------------------------------------------

  async status(projectId: string, worktreeId: unknown): Promise<PreviewStatus> {
    const w = await this.host.checkedWorktree(projectId, worktreeId)
    const key = this.#keyOf(projectId, w)
    const record = this.records.get(key)
    if (!record) return { state: 'none' }
    const base = { url: record.url, size: record.size, ...(record.lastDeployAt ? { lastDeployAt: record.lastDeployAt } : {}), ...(record.lastSnapshotBytes ? { lastSnapshotBytes: record.lastSnapshotBytes } : {}) }
    if (!this.#account()) return { state: 'signed-out', ...base }
    try {
      const env = await this.#client().status(record.environmentId)
      if (!usableUrl(env.url)) throw unusableUrl()
      const error = env.latestDeploy?.error
      return { state: env.state, ...base, url: env.url, latestDeploy: env.latestDeploy, ...(error ? { error } : {}) }
    } catch (err) {
      if (err instanceof CloudError) {
        if (err.code === 'NOT_FOUND') {
          this.records.forget(key, record.environmentId)
          return { state: 'none' }
        }
        if (err.code === 'UNAUTHORIZED') return { state: 'signed-out', ...base }
        return { state: 'offline', ...base, error: err.message }
      }
      throw err
    }
  }

  async log(projectId: string, worktreeId: unknown, p: { deployId?: unknown; after?: unknown }): Promise<{ deployId: string | null; lines: PreviewLogLine[]; done: boolean }> {
    const w = await this.host.checkedWorktree(projectId, worktreeId)
    const record = this.records.get(this.#keyOf(projectId, w))
    const deployId = typeof p.deployId === 'string' && p.deployId ? p.deployId : record?.lastDeployId
    if (!record || !deployId) return { deployId: null, lines: [], done: true }
    const after = typeof p.after === 'number' && Number.isFinite(p.after) ? p.after : 0
    try {
      const r = await this.#client().log(record.environmentId, deployId, after)
      return { deployId, lines: r.lines, done: r.done }
    } catch (err) {
      throw mapCloudError(err)
    }
  }

  /** The last `n` lines of the record's last deploy (MCP tools): pages through to the log's end
   *  (a short or `done` page; at most 200 pages), keeping only the last `n` lines */
  async logTail(projectId: string, worktreeId: unknown, n = 40): Promise<string[]> {
    const w = await this.host.checkedWorktree(projectId, worktreeId)
    const record = this.records.get(this.#keyOf(projectId, w))
    if (!record?.lastDeployId) return []
    const client = this.#client()
    const keep = Math.max(0, Math.floor(n))
    let tail: PreviewLogLine[] = []
    let after = 0
    for (let page = 0; page < 200; page++) {
      let r: { lines: PreviewLogLine[]; done: boolean }
      try {
        r = await client.log(record.environmentId, record.lastDeployId, after)
      } catch (err) {
        throw mapCloudError(err)
      }
      if (r.lines.length > 0) {
        tail = tail.concat(r.lines)
        if (tail.length > keep) tail = tail.slice(tail.length - keep)
        after = r.lines[r.lines.length - 1].seq
      }
      if (r.done || r.lines.length < LOG_PAGE) break
    }
    return tail.map((l) => l.text)
  }

  async delete(projectId: string, worktreeId: unknown): Promise<void> {
    const w = await this.host.checkedWorktree(projectId, worktreeId, { refresh: true }) // destructive: the branch as it is now
    await this.deleteFor(projectId, w)
  }

  /** The branch's environment deleted in the cloud and forgotten here (the lifecycle's teardown too).
   *  Refused (CONFLICT busy) while a deploy or another delete holds the branch. */
  async deleteFor(projectId: string, w: Pick<PluginWorktree, 'repoId' | 'branch'>): Promise<void> {
    const key = this.#keyOf(projectId, w)
    const lock = JSON.stringify(key)
    const holder = this.#busy.get(lock)
    if (holder === 'deploy') throw pluginError('CONFLICT', "a deploy is running; delete it when it's done", { reason: 'busy' })
    if (holder === 'delete') throw pluginError('CONFLICT', 'the preview environment is already being deleted', { reason: 'busy' })
    const record = this.records.get(key)
    if (!record) return
    this.#busy.set(lock, 'delete')
    try {
      try {
        await this.#client().delete(record.environmentId)
      } catch (err) {
        if (!(err instanceof CloudError && err.code === 'NOT_FOUND')) throw mapCloudError(err)
      }
      this.records.forget(key, record.environmentId)
    } finally {
      this.#busy.delete(lock)
    }
  }
}
