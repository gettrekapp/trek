// Worker servers, worker side: a hidden project per home project (`worker.bind`), the token a
// home server signs in with (`server.mintWorkerToken`) and this server's load (`server.load`).
import * as gitService from '../../../src/host/gitService.ts'
import { normalizeOrigin } from '../../../src/shared/move.ts'
import type { RemoteRepo } from '../../../src/shared/protocolV2'
import { codedError } from '../errors.ts'
import { newRepository } from '../projects/model.ts'
import { realOrResolved } from '../repos.ts'
import { addToken } from '../tokens.ts'
import { isRecord, requireName, requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import { serverLoad } from './load.ts'

const NAME_UNSAFE = /[^A-Za-z0-9._-]+/g

/** `worker-<homeName>`, made a valid token name (1–64 of [A-Za-z0-9._-], starting alphanumeric). */
export function workerTokenName(homeName: string): string {
  const slug = homeName.replace(NAME_UNSAFE, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 57)
  return `worker-${slug || 'home'}`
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

export const bindHandlers = {
  'server.mintWorkerToken': (p: any, ctx: V2Context) => {
    requireString(p.homeServerId, 'homeServerId')
    const name = workerTokenName(requireName(p.homeName, 'homeName'))
    let token = ''
    ctx.store.update((c) => {
      token = addToken(c, name)
    })
    return { token, name }
  },

  'server.load': (_p: any, ctx: V2Context) => serverLoad(ctx.projects.all()),

  'worker.bind': async (p: any, ctx: V2Context) => {
    const homeServerId = requireString(p.homeServerId, 'homeServerId')
    const homeProjectId = requireString(p.homeProjectId, 'homeProjectId')
    const homeProjectName = requireName(p.homeProjectName, 'homeProjectName')
    if (!Array.isArray(p.repos) || p.repos.length === 0 || p.repos.length > 50) throw codedError('BAD_REQUEST', 'repos must be 1 to 50 entries')
    const wanted = p.repos.map((r: unknown, i: number) => {
      if (!isRecord(r)) throw codedError('BAD_REQUEST', `repos[${i}] must be an object`)
      const origin = r.origin === null ? null : normalizeOrigin(requireString(r.origin, `repos[${i}].origin`))
      return { homeRepoId: requireString(r.repoId, `repos[${i}].repoId`), origin }
    })
    const registered = await Promise.all(ctx.store.config.repos.map(async (r) => ({ r, origin: await readOrigin(r.path) })))
    // A registered repo goes to the first home repo with its origin only (the overlay's rule).
    const taken = new Set<string>()
    const matches: Match[] = wanted.map((w: { homeRepoId: string; origin: string | null }) => {
      const hit = w.origin === null ? undefined : registered.find((x) => x.origin === w.origin && !taken.has(x.r.path))?.r
      if (hit) taken.add(hit.path)
      return { homeRepoId: w.homeRepoId, registered: hit }
    })
    const existing = [...ctx.projects.all()].find((pr) => pr.workerOf?.serverId === homeServerId && pr.workerOf.projectId === homeProjectId)
    let projectId: string
    if (existing) {
      projectId = existing.id
      addMissingRepos(ctx, projectId, matches)
    } else {
      const repos = matches.flatMap((m) => (m.registered ? [{ registered: m.registered, name: undefined }] : []))
      if (repos.length === 0) throw codedError('BAD_REQUEST', 'this server has no registered repository with the same origin as the home project’s')
      projectId = ctx.projects.create(`${homeProjectName} · worker`, repos, { workerOf: { serverId: homeServerId, projectId: homeProjectId } })
    }
    const project = ctx.projects.require(projectId)
    const idOf = (path: string): string | null => project.repositories.find((r) => realOrResolved(r.path) === realOrResolved(path))?.id ?? null
    return {
      projectId,
      repos: matches.map((m) => ({ homeRepoId: m.homeRepoId, repoId: m.registered ? idOf(m.registered.path) : null }))
    }
  }
}
