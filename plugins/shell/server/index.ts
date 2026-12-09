// The shell plugin's server half: its terminals (terminals.json), each running in a plugin pty (host.terminals)
// that clients attach to through pty.attach. No MCP tools, no session prompt: agents never learn of them.
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { defineServerPlugin, pluginError, PTY_UNLOADED, type PluginCallContext, type PluginPtyEnd, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SHELL_MANIFEST } from '../manifest.ts'
import { DEFAULT_COLS, DEFAULT_ROWS, MAX_TERMINALS, MAX_TITLE, nextTitle, type ShellStartResult, type ShellTerminal } from '../shared/terminals.ts'
import { shellCommand } from './command.ts'
import { openShellStore } from './store.ts'

export interface ShellServerDeps {
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  isFile: (path: string) => boolean
  now: () => number
  newId: () => string
}

type HostPart = Pick<ServerPluginHost, 'dataFile' | 'isEnabled' | 'emit' | 'onActivity' | 'projectSettings' | 'worktree' | 'worktrees' | 'log' | 'terminals'>

const bad = (message: string): Error => pluginError('BAD_REQUEST', message)

function projectOf(params: Record<string, unknown>, ctx: PluginCallContext): string {
  const id = params.projectId ?? ctx.projectId
  if (typeof id !== 'string' || !id) throw bad('projectId is required')
  return id
}

/** A pty size, or the default when absent (the client's resize follows the attach) */
function size(value: unknown, fallback: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < 1) throw bad(`${field} must be a positive integer`)
  return value as number
}

export function createShellServer(host: HostPart, deps: ShellServerDeps) {
  const store = openShellStore(host.dataFile('terminals.json'), (m) => host.log.warn(m))
  const changed = (projectId: string): void => {
    host.emit(projectId, 'changed', { projectId })
  }
  const terminals = (): NonNullable<HostPart['terminals']> => {
    if (!host.terminals) throw bad('this server runs no terminals')
    return host.terminals
  }
  const requireOn = (projectId: string): void => {
    if (!host.isEnabled(projectId)) throw bad('Terminals are turned off in this project')
  }
  const requireTerminal = (projectId: string, id: unknown): ShellTerminal => {
    const t = typeof id === 'string' ? store.get(id) : undefined
    if (!t || t.projectId !== projectId) throw pluginError('NOT_FOUND', `No terminal with id ${JSON.stringify(id)}`)
    return t
  }

  /** Records how its pty `ptyId` ended: by itself (exited, with its code) or killed (stopped). False, changing nothing, for a pty the record no longer names. */
  const settle = (id: string, ptyId: string, end: PluginPtyEnd): ShellTerminal | undefined => {
    const t = store.get(id)
    if (!t || t.ptyId !== ptyId) return undefined
    const { ptyId: _gone, exitCode: _old, ...rest } = t
    const after: ShellTerminal = 'exitCode' in end ? { ...rest, status: 'exited', exitCode: end.exitCode } : { ...rest, status: 'stopped' }
    store.put(after)
    return after
  }
  /** A pty ended after its launch: recorded, and the project's windows told */
  const ended = (id: string, ptyId: string, end: PluginPtyEnd): void => {
    const after = settle(id, ptyId, end)
    if (after) changed(after.projectId)
  }

  /**
   * A fresh shell for the terminal; the record says running with the new ptyId, or how it ended if it ended at once.
   * The caller says `changed` (once, whichever it is).
   */
  const launch = (t: ShellTerminal, cols: number, rows: number, load = true): ShellTerminal => {
    const { shellPath } = host.projectSettings(t.projectId)
    const command = shellCommand(deps.platform, deps.env, typeof shellPath === 'string' ? shellPath : undefined, deps.isFile)
    // An end that comes before the record names the pty waits here, so it is neither lost nor put on another pty;
    // later ends go to `ended`, which checks the pty is still the record's. After a failed save, ends are ignored.
    let ptyId: string | undefined
    let early: PluginPtyEnd | undefined
    let abandoned = false
    const spawned = terminals().spawn(t.projectId, { worktreeId: t.worktreeId, file: command.file, args: command.args, cols, rows, load }, (end) => {
      if (abandoned) return
      if (ptyId === undefined) early = end
      else ended(t.id, ptyId, end)
    })
    const { exitCode: _old, ...rest } = t
    const running: ShellTerminal = { ...rest, status: 'running', ptyId: spawned }
    try {
      store.put(running)
    } catch (err) {
      // No record names it: don't leave it running
      abandoned = true
      terminals().kill(spawned)
      throw err
    }
    ptyId = spawned
    if (!early) return running
    return settle(t.id, spawned, early) ?? running
  }

  /**
   * Drops the records whose project or worktree is gone: a deleted project's, and a worktree's removed while the
   * plugin was off in its project, or outside Trek (no worktree.removed reached it). Run on list and open, so a
   * stale record never counts toward MAX_TERMINALS. Says changed for each project, still there, that lost one.
   */
  const prune = (): void => {
    const byProject = new Map<string, ShellTerminal[]>()
    for (const t of store.all()) byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t])
    for (const [projectId, list] of byProject) {
      let ids: Set<string> | null
      try {
        ids = new Set(host.worktrees(projectId).map((w) => w.id))
      } catch (err) {
        // Only a project that is not there; anything else leaves its records alone
        if ((err as { code?: unknown } | null)?.code !== 'NOT_FOUND') continue
        ids = null
      }
      const stale = list.filter((t) => ids === null || (t.worktreeId !== null && !ids.has(t.worktreeId)))
      if (stale.length === 0) continue
      try {
        for (const t of stale) {
          store.remove(t.id)
          if (t.ptyId) host.terminals?.kill(t.ptyId)
        }
      } catch (err) {
        host.log.warn(`[shell] could not drop stale terminals: ${(err as Error).message}`)
        continue
      }
      if (ids !== null) changed(projectId)
    }
  }

  const handlers = {
    list: (params: Record<string, unknown>, ctx: PluginCallContext) => {
      const projectId = projectOf(params, ctx)
      requireOn(projectId)
      prune()
      return { terminals: store.list(projectId) }
    },
    open: (params: Record<string, unknown>, ctx: PluginCallContext) => {
      const projectId = projectOf(params, ctx)
      requireOn(projectId)
      prune()
      const worktreeId = params.worktreeId ?? null
      if (worktreeId !== null && typeof worktreeId !== 'string') throw bad('worktreeId must be a string or null')
      if (worktreeId !== null) host.worktree(projectId, worktreeId)
      const all = store.list(projectId)
      if (all.length >= MAX_TERMINALS) throw bad(`A project has at most ${MAX_TERMINALS} terminals; close some first`)
      const taken = all.filter((t) => t.worktreeId === worktreeId).map((t) => t.title)
      const created: ShellTerminal = { id: deps.newId(), projectId, worktreeId, title: nextTitle(taken), status: 'stopped', createdAt: deps.now() }
      const cols = size(params.cols, DEFAULT_COLS, 'cols')
      const rows = size(params.rows, DEFAULT_ROWS, 'rows')
      store.put(created)
      try {
        const running = launch(created, cols, rows)
        changed(projectId)
        return running
      } catch (err) {
        try {
          store.remove(created.id)
        } catch (removeErr) {
          host.log.warn(`[shell] could not drop terminal ${created.id} after a failed open: ${(removeErr as Error).message}`)
        }
        throw err
      }
    },
    // `auto`: the client starts it on its own (its tab shown while stopped). That never loads an unloaded worktree,
    // which would resume the worktree's agent sessions right after the user unloaded it: the terminal stays stopped,
    // with reason 'unloaded'. A start by hand (no `auto`) loads it, as open does.
    start: (params: Record<string, unknown>, ctx: PluginCallContext): ShellStartResult => {
      const projectId = projectOf(params, ctx)
      requireOn(projectId)
      const t = requireTerminal(projectId, params.id)
      if (params.auto !== undefined && typeof params.auto !== 'boolean') throw bad('auto must be a boolean')
      const auto = params.auto === true
      if (t.status === 'running' && t.ptyId && terminals().has(t.ptyId)) return t
      const cols = size(params.cols, DEFAULT_COLS, 'cols')
      const rows = size(params.rows, DEFAULT_ROWS, 'rows')
      let running: ShellTerminal
      try {
        running = launch(t, cols, rows, !auto)
      } catch (err) {
        if (auto && (err as { details?: { reason?: unknown } } | null)?.details?.reason === PTY_UNLOADED) return { ...t, reason: 'unloaded' }
        throw err
      }
      changed(projectId)
      return running
    },
    close: (params: Record<string, unknown>, ctx: PluginCallContext) => {
      const projectId = projectOf(params, ctx)
      requireOn(projectId)
      const t = requireTerminal(projectId, params.id)
      store.remove(t.id)
      if (t.ptyId) terminals().kill(t.ptyId)
      changed(projectId)
      return null
    },
    rename: (params: Record<string, unknown>, ctx: PluginCallContext) => {
      const projectId = projectOf(params, ctx)
      requireOn(projectId)
      const t = requireTerminal(projectId, params.id)
      if (typeof params.title !== 'string') throw bad('title must be a string')
      const title = params.title.trim()
      if (!title) throw bad('title is required')
      if (title.length > MAX_TITLE) throw bad(`title must be at most ${MAX_TITLE} characters`)
      const renamed = { ...t, title }
      store.put(renamed)
      changed(projectId)
      return renamed
    }
  }

  // A worktree removed through Trek takes its terminals with it.
  host.onActivity((e) => {
    if (e.kind !== 'worktree.removed') return
    let any = false
    for (const t of store.list(e.projectId)) {
      if (t.worktreeId !== e.worktreeId) continue
      store.remove(t.id)
      if (t.ptyId) host.terminals?.kill(t.ptyId)
      any = true
    }
    if (any) changed(e.projectId)
  })

  return { handlers }
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export const shellServerPlugin = defineServerPlugin({
  manifest: SHELL_MANIFEST,
  setup: (host) => createShellServer(host, { platform: process.platform, env: process.env, isFile, now: Date.now, newId: randomUUID })
})
