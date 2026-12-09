// Worker servers, worker side: a hidden project per home project (`worker.bind`), the token a
// home server signs in with (`server.mintWorkerToken`) and this server's load (`server.load`).
import * as gitService from '../../../src/host/gitService.ts'
import { normalizeOrigin } from '../../../src/shared/move.ts'
import type { RemoteRepo } from '../../../src/shared/protocolV2'
import { randomBytes } from 'node:crypto'
import { codedError } from '../errors.ts'
import { newRepository } from '../projects/model.ts'
import { realOrResolved } from '../repos.ts'
import { addToken } from '../tokens.ts'
import { isRecord, requireName, requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import { serverLoad } from './load.ts'
import { applyWorkerSettings, checkWorkerSettings } from './settings.ts'
import { checkHomeTools } from './toolBridge.ts'
import type { AgentRegistry } from '../agents/registry.ts'

const NAME_UNSAFE = /[^A-Za-z0-9._-]+/g

/** `worker-<homeName>-<8 hex>`, a valid token name (1–64 of [A-Za-z0-9._-], starting alphanumeric); unique per mint. */
export function workerTokenName(homeName: string): string {
  const slug = homeName.replace(NAME_UNSAFE, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 44)
  return `worker-${slug || 'home'}-${randomBytes(4).toString('hex')}`
}

const MAX_ID = 200
const MAX_INSTRUCTIONS = 64 * 1024
const MAX_ERROR_CODE = 64
const MAX_ERROR_MESSAGE = 4 * 1024
function requireId(value: unknown, field: string): string {
  const id = requireString(value, field)
  if (id.length > MAX_ID) throw codedError('BAD_REQUEST', `${field} must be at most ${MAX_ID} characters`)
  return id
}

/** A repository's normalized origin; null when it has none or git fails. */
export async function readOrigin(path: string): Promise<string | null> {
  try {
    return normalizeOrigin(await gitService.originUrl(path))
  } catch {
    return null
  }
}

interface Match {
  homeRepoId: string
  registered: RemoteRepo | undefined
}

function addMissingRepos(ctx: V2Context, projectId: string, matches: Match[]): void {
  ctx.projects.apply(projectId, (d) => {
    for (const m of matches) {
      if (!m.registered) continue
      const target = realOrResolved(m.registered.path)
      if (d.repositories.some((r) => realOrResolved(r.path) === target)) continue
      d.repositories.push(newRepository(m.registered, undefined, ctx.projects.newId))
    }
  })
}

/** The plugins that offer this server's agents: their `plugins` entries (on or off) come from home */
function agentPluginIds(ctx: V2Context): Set<string> {
  const agents = (ctx.sessions as { agentRegistry?: AgentRegistry } | undefined)?.agentRegistry
  const ids = new Set<string>()
  for (const agent of agents?.all() ?? []) {
    const plugin = agents!.pluginOf(agent.id)
    if (plugin) ids.add(plugin)
  }
  return ids
}

export const bindHandlers = {
  'server.mintWorkerToken': (p: any, ctx: V2Context) => {
    requireId(p.homeServerId, 'homeServerId')
    const name = workerTokenName(requireName(p.homeName, 'homeName'))
    let token = ''
    ctx.store.update((c) => {
      // 2c-2a: the home link (worktree.exec and fromPrRef take calls from it only)
      token = addToken(c, name, new Date(), { homeLink: true })
    })
    console.log(`[auth] minted worker token "${name}" by token "${ctx.tokenName ?? ''}"`)
    return { token, name }
  },

  'server.load': (_p: any, ctx: V2Context) => serverLoad(ctx.projects.all()),

  'worker.bind': async (p: any, ctx: V2Context) => {
    const homeServerId = requireId(p.homeServerId, 'homeServerId')
    const homeProjectId = requireId(p.homeProjectId, 'homeProjectId')
    const homeProjectName = requireName(p.homeProjectName, 'homeProjectName')
    if (!Array.isArray(p.repos) || p.repos.length === 0 || p.repos.length > 50) throw codedError('BAD_REQUEST', 'repos must be 1 to 50 entries')
    if (p.settings !== undefined && !isRecord(p.settings)) throw codedError('BAD_REQUEST', 'settings must be an object')
    // Checked before the project is touched: a refused bind changes nothing.
    const homeTools = p.homeTools === undefined ? undefined : checkHomeTools(p.homeTools)
    const wanted = p.repos.map((r: unknown, i: number) => {
      if (!isRecord(r)) throw codedError('BAD_REQUEST', `repos[${i}] must be an object`)
      const origin = r.origin === null ? null : normalizeOrigin(requireString(r.origin, `repos[${i}].origin`))
      return { homeRepoId: requireId(r.repoId, `repos[${i}].repoId`), origin }
    })
    const registered = await Promise.all(ctx.store.config.repos.map(async (r) => ({ r, origin: await readOrigin(r.path) })))
    // A registered repo goes to the first home repo with its origin only (the overlay's rule).
    // An existing project's own repo with that origin is preferred over another registered match.
    // No await from the `existing` lookup to create(): two concurrent binds can't both create.
    const existing = [...ctx.projects.all()].find((pr) => pr.workerOf?.serverId === homeServerId && pr.workerOf.projectId === homeProjectId)
    const ownRepos = new Set((existing?.repositories ?? []).map((r) => realOrResolved(r.path)))
    const taken = new Set<string>()
    const matches: Match[] = wanted.map((w: { homeRepoId: string; origin: string | null }) => {
      const fits = w.origin === null ? [] : registered.filter((x) => x.origin === w.origin && !taken.has(x.r.path))
      const hit = (fits.find((x) => ownRepos.has(realOrResolved(x.r.path))) ?? fits[0])?.r
      if (hit) taken.add(hit.path)
      return { homeRepoId: w.homeRepoId, registered: hit }
    })
    // A reused bind with no matches succeeds with every repoId null; a first bind with none is BAD_REQUEST.
    let projectId: string
    if (existing) {
      projectId = existing.id
      addMissingRepos(ctx, projectId, matches)
    } else {
      const repos = matches.flatMap((m) => (m.registered ? [{ registered: m.registered, name: undefined }] : []))
      if (repos.length === 0) throw codedError('BAD_REQUEST', 'this server has no registered repository with the same origin as the home project’s')
      projectId = ctx.projects.create(`${homeProjectName} · worker`, repos, { workerOf: { serverId: homeServerId, projectId: homeProjectId } })
    }
    if (p.settings !== undefined) {
      const agentPlugins = agentPluginIds(ctx)
      ctx.projects.apply(projectId, (d) => {
        d.settings = applyWorkerSettings(d.settings, checkWorkerSettings(p.settings, d.settings, ctx.plugins?.settingRules, agentPlugins), agentPlugins)
      })
    }
    // Worker servers 2a: this project's agents use home's tools, over the connection that bound it.
    // An older home sends no tool list: the agents keep this server's own MCP.
    // Saved, so after this server restarts its agents wait for home's tools instead of using this server's.
    ctx.projects.apply(projectId, (d) => {
      if (!d.workerOf) return
      const { bridged: _was, ...rest } = d.workerOf
      d.workerOf = homeTools ? { ...rest, bridged: true } : rest
    })
    const { toolBridges, caller, sendEvent } = ctx
    if (homeTools && toolBridges && caller && sendEvent) {
      const instructions = typeof p.homeInstructions === 'string' ? p.homeInstructions.slice(0, MAX_INSTRUCTIONS) : ''
      toolBridges.bind(projectId, { caller, send: sendEvent }, homeTools, instructions)
    } else if (homeTools === undefined && toolBridges) {
      // A re-bind without home's tools (home went back to an older version): the agents use this server's MCP.
      toolBridges.forget(projectId)
    }
    const project = ctx.projects.require(projectId)
    const idOf = (path: string): string | null => project.repositories.find((r) => realOrResolved(r.path) === realOrResolved(path))?.id ?? null
    return {
      projectId,
      repos: matches.map((m) => ({ homeRepoId: m.homeRepoId, repoId: m.registered ? idOf(m.registered.path) : null }))
    }
  },

  'worker.toolResult': (p: any, ctx: V2Context) => {
    const projectId = requireId(p.projectId, 'projectId')
    const callId = requireId(p.callId, 'callId')
    if (!ctx.projects.require(projectId).workerOf) throw codedError('NOT_FOUND', `No worker project with id "${projectId}"`)
    // Neither is a null result: JSON drops `result: undefined`.
    const hasError = p.error !== undefined
    if ('result' in p && hasError) throw codedError('BAD_REQUEST', 'exactly one of result and error')
    let error: { code: string; message: string } | undefined
    if (hasError) {
      if (!isRecord(p.error)) throw codedError('BAD_REQUEST', 'error must be an object')
      const { code, message } = p.error
      if (typeof code !== 'string' || code === '') throw codedError('BAD_REQUEST', 'error.code is required')
      if (typeof message !== 'string') throw codedError('BAD_REQUEST', 'error.message must be a string')
      if (code.length > MAX_ERROR_CODE) throw codedError('BAD_REQUEST', `error.code must be at most ${MAX_ERROR_CODE} characters`)
      if (message.length > MAX_ERROR_MESSAGE) throw codedError('BAD_REQUEST', `error.message must be at most ${MAX_ERROR_MESSAGE} characters`)
      error = { code, message }
    }
    const answered = ctx.toolBridges?.result(ctx.caller ?? '', error ? { projectId, callId, error } : { projectId, callId, result: p.result ?? null })
    if (!answered) throw codedError('BAD_REQUEST', 'no such call on this connection')
    return null
  }
}
