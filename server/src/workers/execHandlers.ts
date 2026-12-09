// Worker servers 2c-2a, worker side: `worktree.exec` and `worktree.execCancel`, from the home server's link token only.
import { codedError } from '../errors.ts'
import { isRecord, requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import { locate } from '../worktreeHandlers.ts'
import { EXEC_MAX_MS } from './forward.ts'
import { requireHomeLink } from './homeLink.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)

const MAX_COMMAND = 64 * 1024
const MAX_ENV_ENTRIES = 256
const MAX_ENV_BYTES = 4 * 1024 * 1024
const MAX_STDIN = 1024 * 1024
const MAX_CALL_ID = 200
/** The only names renderShellCommand makes */
const VALUE_NAME = /^TREK_WF_[1-9][0-9]{0,3}$/

function checkEnv(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw bad('env must be an object of strings')
  const entries = Object.entries(value)
  if (entries.length > MAX_ENV_ENTRIES) throw bad(`env must have at most ${MAX_ENV_ENTRIES} entries`)
  const out: Record<string, string> = {}
  let size = 0
  for (const [name, v] of entries) {
    if (!VALUE_NAME.test(name)) throw bad(`env may only hold TREK_WF_<n> values: ${name.slice(0, 80)} is not one`)
    if (typeof v !== 'string') throw bad(`env.${name} must be a string`)
    size += name.length + v.length
    out[name] = v
  }
  if (size > MAX_ENV_BYTES) throw bad('env is too large')
  return out
}

function callIdOf(value: unknown): string {
  const id = requireString(value, 'callId')
  if (id === '' || id.length > MAX_CALL_ID) throw bad(`callId must be 1 to ${MAX_CALL_ID} characters`)
  return id
}

/** A hidden worker project (`worker.bind`'s): home's link runs commands in those only */
function workerProject(ctx: V2Context, projectId: unknown) {
  const project = ctx.projects.require(projectId)
  if (!project.workerOf) throw codedError('NOT_FOUND', `No worker project with id "${String(projectId)}"`)
  return project
}

export const execHandlers = {
  'worktree.exec': async (p: any, ctx: V2Context) => {
    requireHomeLink(ctx, 'run commands')
    const project = workerProject(ctx, p.projectId)
    const { worktree } = locate(project, p.worktreeId)
    if (worktree.missing) throw bad(`the worktree ${worktree.path} is missing on this server`)
    const command = requireString(p.command, 'command')
    if (command === '' || command.length > MAX_COMMAND) throw bad(`command must be 1 to ${MAX_COMMAND} characters`)
    const env = checkEnv(p.env)
    if (!Number.isInteger(p.timeoutMs) || p.timeoutMs < 1 || p.timeoutMs > EXEC_MAX_MS) throw bad(`timeoutMs must be a whole number from 1 to ${EXEC_MAX_MS}`)
    const stdin = p.stdin === undefined ? undefined : requireString(p.stdin, 'stdin')
    if (stdin !== undefined && stdin.length > MAX_STDIN) throw bad('stdin is too large')
    const callId = callIdOf(p.callId)
    if (!ctx.execs) throw codedError('NOT_FOUND', 'this server runs no commands for a home server')
    return ctx.execs.run(ctx.caller ?? '', project.id, callId, { command, cwd: worktree.path, timeoutMs: p.timeoutMs, env, ...(stdin !== undefined ? { stdin } : {}) })
  },

  'worktree.execCancel': (p: any, ctx: V2Context) => {
    requireHomeLink(ctx, 'run commands')
    const project = workerProject(ctx, p.projectId)
    // worktreeId only routes the call on home; an unknown or finished call is ignored
    ctx.execs?.cancel(ctx.caller ?? '', project.id, callIdOf(p.callId))
    return null
  }
}
