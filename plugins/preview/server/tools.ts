// The preview plugin's MCP tools (hosted previews P2): an agent deploys its worktree's branch to Trek
// Cloud and gets the URL (deploy_preview, optionally waiting for the build), reads its state and log
// tail (get_preview), or deletes it (delete_preview). `worktree` names one (id, path, or a branch or
// folder name only one worktree has); without it, the calling session's worktree (its $TREK_TERMINAL_ID), as the sim tools do.
import { basename, isAbsolute } from 'node:path'
import { pluginError, type PluginMcpTool, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { PreviewService } from './service.ts'

export const PREVIEW_INSTRUCTIONS =
  "Preview environments: deploy_preview sends this worktree's branch (as it is on disk, uncommitted changes included) " +
  'to Trek Cloud and answers its public URL (wait: true waits for the build, up to 15 minutes, and adds the final state ' +
  "and the build log's last lines); get_preview reads its state, URL and log tail; delete_preview deletes it. Pass your " +
  '$TREK_TERMINAL_ID, or worktree (an id, path, branch or folder name).'

const WAIT_STEP_MS = 5000
const WAIT_MAX_MS = 15 * 60_000
/** Polls in a row the cloud may be unreachable before the wait ends */
const WAIT_OFFLINE_POLLS = 3

/** Resolves after `ms`, or at once when `signal` aborts */
const sleepFor = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })

const schema = (extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: {
    terminalId: { type: 'string', description: 'Your $TREK_TERMINAL_ID (the worktree is yours)' },
    worktree: { type: 'string', description: 'A worktree id, path, branch or folder name, instead of your own' },
    ...extra
  },
  additionalProperties: false
})

export function previewTools(deps: {
  host: Pick<ServerPluginHost, 'session' | 'worktrees'>
  svc: Pick<PreviewService, 'deploy' | 'status' | 'logTail' | 'delete'>
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}): PluginMcpTool[] {
  const { host, svc } = deps
  const sleep = deps.sleep ?? sleepFor

  const worktreeOf = (projectId: string, args: Record<string, unknown>): string => {
    if (typeof args.worktree === 'string' && args.worktree.trim()) {
      const want = args.worktree.trim()
      const all = host.worktrees(projectId)
      const byId = all.find((w) => w.id === want)
      if (byId) return byId.id
      // A branch or folder name (or an absolute path) several repositories share is ambiguous
      const matches = all.filter((w) => w.branch === want || basename(w.path) === want || (isAbsolute(want) && w.path === want))
      if (matches.length === 1) return matches[0].id
      if (matches.length > 1) {
        const list = matches.map((w) => `${basename(w.repoPath)}/${w.branch ?? '(detached)'} at ${w.path}`).join(', ')
        throw pluginError('BAD_REQUEST', `${JSON.stringify(want)} matches several worktrees (${list}); pass a worktree id or path`)
      }
      throw pluginError('NOT_FOUND', `no worktree ${JSON.stringify(want)} in this project`)
    }
    const { worktreeId } = host.session(projectId, args.terminalId)
    if (!worktreeId) throw pluginError('BAD_REQUEST', 'The Global session has no worktree; pass worktree (an id, branch or folder name)')
    return worktreeId
  }

  const view = async (projectId: string, worktreeId: string, known?: Awaited<ReturnType<PreviewService['status']>>) => {
    const s = known ?? (await svc.status(projectId, worktreeId))
    const logTail = s.state === 'none' ? [] : await svc.logTail(projectId, worktreeId).catch(() => [])
    return { state: s.state, ...(s.url ? { url: s.url } : {}), ...(s.error ? { error: s.error } : {}), logTail }
  }

  return [
    {
      definition: {
        name: 'deploy_preview',
        description:
          "Deploys your worktree's branch to Trek Cloud (a snapshot of the worktree as it is on disk) and answers {deployId, url}. " +
          'wait: true waits for the build (up to 15 minutes) and adds {state, logTail}. Pass your $TREK_TERMINAL_ID.',
        inputSchema: schema({ wait: { type: 'boolean', description: 'Wait for the build to finish' } })
      },
      call: async (args, ctx) => {
        const worktreeId = worktreeOf(ctx.projectId, args)
        const { deployId, url } = await svc.deploy(ctx.projectId, worktreeId)
        if (args.wait !== true) return { deployId, url }
        const started = Date.now()
        let state: string = 'building'
        let offline = 0
        for (;;) {
          await sleep(WAIT_STEP_MS, ctx.signal)
          if (ctx.signal?.aborted) return { deployId, url, state, note: 'stopped waiting' }
          let s: Awaited<ReturnType<PreviewService['status']>>
          try {
            s = await svc.status(ctx.projectId, worktreeId)
          } catch (err) {
            return { deployId, url, error: err instanceof Error ? err.message : String(err) }
          }
          state = s.state
          offline = s.state === 'offline' ? offline + 1 : 0
          const ended = s.state === 'offline' ? offline >= WAIT_OFFLINE_POLLS : s.state !== 'building' && s.state !== 'creating'
          if (ended) return { deployId, ...(await view(ctx.projectId, worktreeId, s)), url: s.url ?? url }
          if (Date.now() - started > WAIT_MAX_MS) return { deployId, url, state: s.state, note: 'still building after 15 minutes; follow it with get_preview' }
        }
      }
    },
    {
      definition: {
        name: 'get_preview',
        description: "Your worktree's preview environment: {state, url, error?, logTail} (state none when it has none). Pass your $TREK_TERMINAL_ID.",
        inputSchema: schema()
      },
      call: async (args, ctx) => view(ctx.projectId, worktreeOf(ctx.projectId, args))
    },
    {
      definition: {
        name: 'delete_preview',
        description: "Deletes your worktree's preview environment in Trek Cloud. Pass your $TREK_TERMINAL_ID.",
        inputSchema: schema()
      },
      call: async (args, ctx) => {
        await svc.delete(ctx.projectId, worktreeOf(ctx.projectId, args))
        return { deleted: true }
      }
    }
  ]
}
