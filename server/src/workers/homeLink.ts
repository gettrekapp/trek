// Worker servers 2c-2a, worker side: the home server's own link token. `server.mintWorkerToken` marks the token it mints
// (`homeLink: true`); `worktree.exec` and `worktree.create`'s `fromPrRef` take calls from that token only.
import { codedError } from '../errors.ts'
import { listTokens, type TokenEntry } from '../tokens.ts'
import type { V2Context } from '../v2.ts'
import type { Project } from '../../../src/shared/model/types'

/** The name `workerTokenName` mints (`worker-<slug>-<8 hex>`): a home link minted before 2c-2a, which has no mark */
const MINTED_NAME = /^worker-[A-Za-z0-9._-]+-[0-9a-f]{8}$/

/**
 * A home link: marked by the mint, or minted before the mark existed (its name says so). Tokens carry no scope (any one
 * can start a shell through a session), so the name rule widens nothing a token couldn't already do.
 */
export function isHomeLinkToken(entry: TokenEntry): boolean {
  return entry.homeLink === true || MINTED_NAME.test(entry.name)
}

/** Whether the calling connection signed in with a home link (a call from no connection, an MCP tool's, never is) */
export function callerIsHomeLink(ctx: Pick<V2Context, 'store' | 'tokenName'>): boolean {
  if (!ctx.tokenName) return false
  const entry = listTokens(ctx.store.config).find((t) => t.name === ctx.tokenName)
  return entry !== undefined && isHomeLinkToken(entry)
}

/**
 * A hidden worker project (`worker.bind`'s): the only kind home's link acts in through its own methods (worktree.exec,
 * 2c-2b's stack.usageInternal and worktree.primaryFree). NOT_FOUND for this server's own projects
 */
export function workerProject(ctx: Pick<V2Context, 'projects'>, projectId: unknown): Project {
  const project = ctx.projects.require(projectId)
  if (!project.workerOf) throw codedError('NOT_FOUND', `No worker project with id "${String(projectId)}"`)
  return project
}

/** UNAUTHORIZED unless the caller is the home server this worker is attached to: "… can <what> here" */
export function requireHomeLink(ctx: Pick<V2Context, 'store' | 'tokenName'>, what: string): void {
  if (!callerIsHomeLink(ctx)) throw codedError('UNAUTHORIZED', `only the home server this worker is attached to can ${what} here`)
}
