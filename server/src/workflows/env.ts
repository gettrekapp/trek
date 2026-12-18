// The real WorkflowEnv (nodes.ts): v2 methods as Trek with the run as the reason, sessions through
// the session manager with the server-only workflow context, tickets and pull request links (and,
// W3b, a ticket's status and PR comments) through the project's plugins, and commands through a POSIX `sh -c` in the worktree.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { Project, Session, Worktree } from '../../../src/shared/model/types.ts'
import type { PromoteResult } from '../../../src/shared/promote.ts'
import { MAX_SHELL_OUTPUT } from '../../../src/shared/model/workflows.ts'
import { isPrimaryBlock } from '../../../src/shared/workflows/runs.ts'
import { shellQuote } from '../../../src/shared/providers/shell.ts'
import { JEV_NEEDS_KEY } from '../../../src/shared/workflows/decide.ts'
import { commandPath } from '../../../src/host/commandPath.ts'
import { hidden } from '../../../src/host/childOptions.ts'
import { killTree, killTreeSync } from '../../../src/host/processTree.ts'
import { parseTicketInput, pullRequestUrl } from '../branchLinks.ts'
import { codedError, type Outcome } from '../errors.ts'
import type { AgentRegistry } from '../agents/registry.ts'
import { change, recordHistory } from '../history/record.ts'
import { recordSessionStarted } from '../history/sessionRecorder.ts'
import { demoteFromPrimary, mainCheckoutBlock, mainCheckoutFree, promoteToPrimary } from '../promote/promoteHandlers.ts'
import { repoIn } from '../projects/model.ts'
import { shellLaunch } from '../sessions/launch.ts'
import { dispatchV2, type V2Context } from '../v2.ts'
import { decideAvailability } from './decideStatus.ts'
import { commentOnPr, readPr, readTicket, setTicketAssignee, setTicketStatus, ticketLinkOf, ticketStatuses } from './ticketWrites.ts'
import { realSleep, type WorkflowEnv } from './nodes.ts'
import { branchState } from '../worktreeHandlers.ts'
import { homeCreateAnswer } from '../workers/forward.ts'

type Shell = WorkflowEnv['shell']
type ShellResult = Awaited<ReturnType<Shell>>

/** The size of a session a workflow starts, until a client attaches and resizes it (an automation's run tab's) */
const SESSION_COLS = 120
const SESSION_ROWS = 32
/** After the shell exits, how long its pipes may stay open (a background job holding them) before they are cut */
const DRAIN_MS = 500

/** Collects a stream's first MAX_SHELL_OUTPUT bytes (bytes, not characters: a multi-byte character cut at the cap decodes as U+FFFD); the rest is read and dropped, so the pipe never fills */
function capped(): { add(chunk: Buffer): void; text(): string } {
  const parts: Buffer[] = []
  let size = 0
  return {
    add(chunk) {
      if (size >= MAX_SHELL_OUTPUT) return
      const part = chunk.length > MAX_SHELL_OUTPUT - size ? chunk.subarray(0, MAX_SHELL_OUTPUT - size) : chunk
      parts.push(part)
      size += part.length
    },
    text: () => Buffer.concat(parts, size).toString('utf8')
  }
}

/** The server's own variables for its sessions: a command run by a workflow is not one of them */
const DROPPED_ENV = /^(TREK_TERMINAL_ID|TREK_SESSION_ID|TREK_WORKTREE_.*)$/

function commandEnv(added: Record<string, string>): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!DROPPED_ENV.test(k.toUpperCase())) base[k] = v
  return { ...base, ...added }
}

export type ShellRunner = Shell & {
  /** Kills every command still running, at once (the server is shutting down) */
  stopAll(): void
}

/**
 * Runs `sh -c command` in `cwd`, with `env` added to the server's environment (less the server's own
 * session variables) and `stdin` written to it then closed. A command's syntax is POSIX sh's (its
 * values arrive as "${TREK_WF_i}"), so Windows runs it with the `sh` on PATH (Git for Windows'), not cmd.exe; without one the step fails
 * with exit code 127. The step owns the command's process group (POSIX): when `sh` exits, at the
 * timeout, or when `signal` aborts (`stopped`), the whole group is SIGKILLed, so nothing it started
 * outlives the step (Windows: taskkill /T /F of its tree at the timeout or abort). Never throws.
 */
export function shellRunner(platform: NodeJS.Platform = process.platform): ShellRunner {
  const posix = platform !== 'win32'
  /** The commands running now: their pids, for stopAll */
  const live = new Set<number>()
  const run: Shell = (command, cwd, timeoutMs, env, signal, stdin) =>
    new Promise<ShellResult>((resolve) => {
      const stdout = capped()
      const stderr = capped()
      let timedOut = false
      let stopped = false
      let done = false
      let timer: NodeJS.Timeout | undefined
      let drain: NodeJS.Timeout | undefined
      let pid: number | undefined
      let exited = false
      const onAbort = (): void => {
        if (done || exited) return
        stopped = true
        void killTree(pid, { platform })
      }
      const finish = (exitCode: number, extra = ''): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearTimeout(drain)
        signal?.removeEventListener('abort', onAbort)
        if (pid !== undefined) live.delete(pid)
        const err = stderr.text()
        resolve({ exitCode, stdout: stdout.text(), stderr: extra ? (err ? `${err}\n${extra}` : extra) : err, timedOut, ...(stopped ? { stopped: true } : {}) })
      }
      if (signal?.aborted) {
        stopped = true
        finish(130, 'stopped before it started')
        return
      }
      if (!existsSync(cwd)) {
        finish(127, `the folder ${cwd} doesn't exist`)
        return
      }
      const childEnv = commandEnv(env)
      let child: ReturnType<typeof spawn>
      try {
        // POSIX: /bin/sh as it is (commandPath leaves it); Windows: the sh on PATH
        child = spawn(commandPath(posix ? '/bin/sh' : 'sh', { env: childEnv, platform }), ['-c', command], hidden({ cwd, env: childEnv, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] as ['ignore' | 'pipe', 'pipe', 'pipe'], detached: posix }))
      } catch (err) {
        finish(127, posix ? (err as Error).message : `${(err as Error).message}; workflow commands need a POSIX sh on PATH (Git for Windows')`)
        return
      }
      pid = child.pid
      if (pid !== undefined) live.add(pid)
      signal?.addEventListener('abort', onAbort, { once: true })
      child.stdout!.on('data', (c: Buffer) => stdout.add(c))
      child.stderr!.on('data', (c: Buffer) => stderr.add(c))
      if (stdin !== undefined && child.stdin) {
        // A command that exits without reading it all closes the pipe: EPIPE is not the step's failure
        child.stdin.on('error', () => {})
        child.stdin.end(stdin)
      }
      timer = setTimeout(() => {
        if (exited) return
        timedOut = true
        // Only the tree this command started: its own process group, never a pattern
        void killTree(pid, { platform })
      }, Math.max(0, timeoutMs))
      child.once('error', (err) => finish(127, err.message))
      child.once('exit', (code, signalName) => {
        exited = true
        clearTimeout(timer)
        // What sh left in the background ends with the step (the group outlives sh while a member does)
        if (posix) void killTree(pid, { platform })
        const exitCode = code ?? (signalName ? 128 + signalNumber(signalName) : 1)
        drain = setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish(exitCode)
        }, DRAIN_MS)
        child.once('close', () => finish(exitCode))
      })
    })
  return Object.assign(run, {
    stopAll() {
      for (const pid of [...live]) killTreeSync(pid, { platform })
    }
  })
}

const SIGNALS: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 }
const signalNumber = (signal: NodeJS.Signals): number => SIGNALS[signal] ?? 0

/** Login shells that take POSIX `set +m` (job control off) */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh'])

/** How long a Decide step's agent may take to answer */
export const DECIDE_AGENT_MS = 2 * 60_000
/** The most of an agent's stderr a failed decide call's message carries */
const DECIDE_STDERR_CHARS = 300

/**
 * The line `sh -c` runs for an agent's decide command: POSIX, the user's login shell (`$SHELL -ilc`,
 * as a session's pty runs it: the agent's program is on that PATH); Windows, the line as it is
 * (workflow commands run in the `sh` on PATH there).
 */
export function loginCommand(command: string, platform: string = process.platform, env: Record<string, string | undefined> = process.env): string {
  if (platform === 'win32') return command
  // An interactive POSIX-family shell turns job control on even without a tty (macOS's /bin/sh is
  // bash in POSIX mode): each command of a compound line (`source x && claude`) would get its own
  // process group, which a stop or timeout (killing the step's group) misses. `set +m` keeps them in
  // the step's group. Other shells (fish, csh, nu, …) don't take `set +m`: the line runs as it is.
  const shell = basename(env.SHELL || '/bin/sh')
  const line = POSIX_SHELLS.has(shell) ? `set +m; ${command}` : command
  const { file, args } = shellLaunch(line, platform, env)
  return `exec ${[file, ...args].map(shellQuote).join(' ')}`
}

/** The last non-empty line of an agent's stderr (a login shell's rc noise comes first), capped: what a failed call's message quotes */
function stderrLine(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).filter((l) => l !== '').at(-1) ?? ''
  return line.length > DECIDE_STDERR_CHARS ? `${line.slice(0, DECIDE_STDERR_CHARS)}…` : line
}

export interface WorkflowEnvOptions {
  now?: () => number
  /** Tests: stands in for dispatchV2 */
  dispatch?: typeof dispatchV2
  shell?: ShellRunner
  /** The server's agents; absent: the session manager's (`ctx.sessions.agentRegistry`) */
  agents?: AgentRegistry
  /** Tests: how a decide command is wrapped before `sh -c` (default loginCommand) */
  agentCommand?: (command: string) => string
  /**
   * W3c: a Set ticket status step is about to set a ticket to `status` (the ticket watch's noteWrite: the change it
   * sees next reads byWorkflow). Called before the write, since the provider may apply it before answering; the
   * handle's done gets the status the provider set (the one asked for when the write failed: it may have landed), or
   * null when it changed nothing.
   */
  onTicketWrite?: (projectId: string, ticketId: string, status: string) => { done(status: string | null): void } | void
  /** 2c-1: WorkerHub.routeInternal (or createWithoutHub's checks): a call for a worker is answered there; undefined is home's */
  route?: (method: string, params: unknown) => Promise<Outcome> | Outcome | undefined
  /** 2c-1: the combined view (home + worker rows); absent: the saved project */
  view?: (projectId: string) => Project
  /** 2c-1: WorkerHub.workerState */
  workerState?: (projectId: string, workerId: string) => 'online' | 'offline' | 'gone'
}

/** 2c-1: a worktree of the combined view that a worker owns (it carries `server`) */
function workerRowOf(project: Project, worktreeId: string): Worktree | undefined {
  for (const repo of project.repositories) {
    const w = repo.worktrees.find((x) => x.id === worktreeId)
    if (w) return w.server ? w : undefined
  }
  return undefined
}

/** `ctx`: the server's tool-call context (mcp/tools.ts toolContext): no subscriber, no terminal */
export function createWorkflowEnv(ctx: V2Context, options: WorkflowEnvOptions = {}): WorkflowEnv & { stopAll(): void } {
  const dispatch = options.dispatch ?? dispatchV2
  const shell = options.shell ?? shellRunner()
  const agents = (): AgentRegistry | undefined => options.agents ?? (ctx.sessions as { agentRegistry?: AgentRegistry } | undefined)?.agentRegistry
  const agentCommand = options.agentCommand ?? ((command: string) => loginCommand(command))
  const view = (projectId: string): Project => (options.view ? options.view(projectId) : ctx.projects.require(projectId))
  /** A call for a worker goes through the hub (`route`); home's is dispatched here. A refusal throws its code */
  const outcomeOf = async (method: string, params: Record<string, unknown>, reason: string): Promise<unknown> => {
    const routed = options.route?.(method, params)
    const outcome = homeCreateAnswer(method, params, routed !== undefined,
      await (routed ?? dispatch(method, params, { ...ctx, attribution: { actor: { kind: 'trek' }, reason } })))
    if (!outcome.ok) throw codedError(outcome.error.code, outcome.error.message, outcome.error.details)
    return outcome.result
  }
  return {
    now: options.now ?? Date.now,

    // Stack slots: Start stack's looks while it waits for its stack to run
    sleep: realSleep,

    async call(projectId, method, params, reason) {
      return outcomeOf(method, { ...params, projectId }, reason)
    },

    ...(options.workerState ? { workerState: options.workerState } : {}),

    async branchState(projectId, repositoryId, branch) {
      return branchState(repoIn(ctx.projects.require(projectId), repositoryId).path, branch)
    },

    startSession(p) {
      const row = p.worktreeId === null ? undefined : workerRowOf(view(p.projectId), p.worktreeId)
      const fields = {
        projectId: p.projectId, worktreeId: p.worktreeId,
        ...(p.title !== undefined ? { title: p.title } : {}), ...(p.prompt !== undefined ? { initialMessage: p.prompt } : {}),
        ...(p.llm !== undefined ? { llm: p.llm } : {}), ...(p.sessionTypeId !== undefined ? { sessionTypeId: p.sessionTypeId } : {}),
        cols: SESSION_COLS, rows: SESSION_ROWS
      }
      // 2c-1: a worker's worktree: a forwarded session.start, with no context (the worker refuses one; home's run keeps
      // the session in run.workerSessions). The worker records the start in its own history
      if (row?.server) {
        const server = { id: row.server.id, name: row.server.name }
        return outcomeOf('session.start', fields, p.reason).then((r) => {
          const sessionId = (r as { sessionId?: unknown } | null)?.sessionId
          if (typeof sessionId !== 'string') throw codedError('INTERNAL', 'the worker did not answer with a session id')
          return { sessionId, server }
        })
      }
      // The server's own path: a client's session.start can't set a context. An absent title or first message is the
      // session type's name or initialMessage (W6a), as the manager falls back
      const { sessionId } = ctx.sessions.start(fields, { context: p.context })
      recordSessionStarted({ history: ctx.history, attribution: { actor: { kind: 'trek' }, reason: p.reason } }, () => ctx.projects.require(p.projectId), sessionId)
      return sessionId
    },

    sessionStatus(projectId, sessionId) {
      const statusOf = (s: { status: string; ptyId?: string; decision?: unknown }) => ({ status: s.status, running: s.ptyId !== undefined, decision: s.decision !== undefined })
      let project
      try {
        project = view(projectId)
      } catch {
        return undefined
      }
      const global = project.globalSessions.find((s) => s.id === sessionId)
      if (global) return statusOf(global)
      for (const repo of project.repositories) {
        for (const w of repo.worktrees) {
          const s = w.sessions.find((x) => x.id === sessionId)
          if (s) return statusOf(s)
        }
      }
      return undefined
    },

    ticketUrl(projectId, ticketId) {
      // As set_worktree_ticket shows a link: the owning tracker's, from the project's settings
      return ticketLinkOf(ctx, projectId, ticketId)
    },

    speak(projectId, text, source, signal) {
      // W6a: the first plugin on in the project with a speaker (the voice plugin); none: the step says so
      const speaker = ctx.plugins?.speaker(projectId)
      return speaker ? speaker.speak(projectId, text, source, signal) : undefined
    },

    // 2c-2b: a worker's main checkout is the worker's to say (through home's link); a look that can't be made is "not free"
    primaryFree: async (projectId, repositoryId, server) => {
      if (server === undefined) return mainCheckoutFree(ctx, projectId, repositoryId)
      let routed
      try {
        routed = options.route?.('worktree.primaryFree', { projectId, repoId: repositoryId, server })
      } catch {
        return false
      }
      if (routed === undefined) return false
      const out = await Promise.resolve(routed).catch(() => null)
      return out?.ok === true && (out.result as { free?: unknown } | null)?.free === true
    },

    primaryBlock: async (projectId, repositoryId, server) => {
      if (server === undefined) return mainCheckoutBlock(ctx, projectId, repositoryId)
      let routed
      try {
        routed = options.route?.('worktree.primaryFree', { projectId, repoId: repositoryId, server })
      } catch {
        return { reason: 'busy' }
      }
      if (routed === undefined) return { reason: 'busy' }
      const out = await Promise.resolve(routed).catch(() => null)
      const result = out?.ok === true ? (out.result as { free?: unknown; blocked?: unknown } | null) : null
      if (result?.free === true) return null
      return isPrimaryBlock(result?.blocked) ? result.blocked : { reason: 'busy' }
    },

    async promote(projectId, worktreeId, reason, signal) {
      // The promote itself can't be stopped once it has started (it puts everything back or goes through)
      signal?.throwIfAborted()
      // 2c-2b: a worker's row promotes into the worker's own main checkout, with the same unattended rules
      const row = workerRowOf(view(projectId), worktreeId)
      if (row) {
        const r = (await outcomeOf('worktree.promote', { projectId, worktreeId, strict: true, teardown: 'default' }, reason)) as PromoteResult
        return { mainWorktreeId: r.worktreeId, branch: row.branch ?? '', moved: r.moved, notes: r.notes, ignoredCount: r.ignoredCount ?? 0 }
      }
      const r = await promoteToPrimary(ctx, { projectId, worktreeId }, { teardown: 'default', strict: true, attribution: { actor: { kind: 'trek' }, reason } })
      return { mainWorktreeId: r.result.worktreeId, branch: r.branch, moved: r.result.moved, notes: r.result.notes, ignoredCount: r.plan.ignoredCount }
    },

    async demote(projectId, repositoryId, branch, reason, signal, run, server) {
      signal?.throwIfAborted()
      if (server) {
        // 2c-2b: the worker demotes; only the run's sessions follow (those its Promote moved, those it started there)
        const carry = run ? [...run.moved, ...(run.started ?? [])] : undefined
        const r = (await outcomeOf('worktree.demote', {
          projectId, repoId: repositoryId, server: server.id, expectBranch: branch, ...(carry ? { carry } : {})
        }, reason)) as PromoteResult
        // The hub's forward waits for the worker's rev, so the new row is in the combined view by now
        const at = view(projectId).repositories.flatMap((x) => x.worktrees).find((w) => w.id === r.worktreeId)
        return { worktreeId: r.worktreeId, path: at?.path ?? '', moved: r.moved, notes: r.notes }
      }
      // Only the run's own sessions follow the branch: those its Promote moved, and those it started; the user's other
      // sessions in the main checkout stay there
      const carry = run
        ? (s: Session): boolean => run.moved.includes(s.id) || (s.context?.kind === 'workflow' && s.context.runId === run.runId)
        : undefined
      const r = await demoteFromPrimary(ctx, { projectId, repoId: repositoryId }, {
        expectBranch: branch, attribution: { actor: { kind: 'trek' }, reason }, ...(carry ? { carry } : {})
      })
      return { worktreeId: r.result.worktreeId, path: r.path, moved: r.result.moved, notes: r.result.notes }
    },

    agentLabel(projectId, p) {
      const registry = agents()
      if (!registry) return ''
      try {
        const provider = 'provider' in p ? p.provider : ctx.sessions.agentFor(projectId, p.global, p.llm).provider
        // all(), not get(): get() reads an unknown id as the default agent
        return registry.all().find((a) => a.id === provider)?.label ?? ''
      } catch {
        // The start refuses the same pick and fails the step
        return ''
      }
    },

    parseTicket(projectId, text) {
      // A link's tracker settings (a Linear workspace) are not written here, unlike set_worktree_ticket
      return parseTicketInput(ctx.plugins?.ticketProviders(projectId) ?? [], text).ticketId
    },

    pullRequestUrl(projectId, repoId, text) {
      const repo = repoIn(ctx.projects.require(projectId), repoId)
      return pullRequestUrl(text.trim(), repo, ctx.plugins?.prProviders(projectId) ?? [])
    },

    decide: {
      status: (projectId) => decideAvailability(ctx, projectId),

      async jev(projectId, req, signal) {
        const provider = ctx.plugins?.decisionProvider(projectId) ?? null
        if (!provider || !provider.available()) throw new Error(JEV_NEEDS_KEY)
        return provider.ask(req, signal)
      },

      async agent(projectId, agentId, prompt, cwd, signal) {
        const registry = agents()
        // all(), not get(): get() reads an unknown id as the default agent
        const agent = registry?.all().find((a) => a.id === agentId)
        if (!registry || !agent?.decide) throw new Error(`${agentId} can't answer decisions`)
        if (!registry.isOn(projectId, agent.id)) throw new Error(`${agent.label} is turned off for this project`)
        // The command line relies on POSIX quoting (an empty argument such as Claude's `--tools ''`
        // survives `sh -c` and the login shell). Windows' .cmd shims are not handled in W2a.
        const spec = agent.decide.launch(registry.config(agent.id, ctx.projects.require(projectId).settings))
        const dir = cwd ?? mkdtempSync(join(tmpdir(), 'trek-decide-'))
        try {
          const r = await shell(agentCommand(spec.command), dir, DECIDE_AGENT_MS, spec.env ?? {}, signal, prompt)
          if (r.stopped) throw new Error(`${agent.label} was stopped`)
          if (r.timedOut) throw new Error(`${agent.label} did not answer within 2 minutes`)
          // A non-zero exit fails the call even when stdout looks like an answer
          if (r.exitCode !== 0) {
            const why = stderrLine(r.stderr)
            throw new Error(`${agent.label} exited with ${r.exitCode}${why ? `: ${why}` : ''}`)
          }
          return agent.decide.reply(r.stdout)
        } finally {
          if (cwd === null) rmSync(dir, { recursive: true, force: true })
        }
      }
    },

    tickets: {
      statuses: (projectId, signal) => ticketStatuses(ctx, projectId, signal),
      async setStatus(projectId, ticketId, status, signal) {
        // The watch's bookkeeping never fails the step: at worst the change reads byWorkflow false
        let note: { done(status: string | null): void } | void = undefined
        try {
          note = options.onTicketWrite?.(projectId, ticketId, status)
        } catch {
          note = undefined
        }
        const settle = (set: string | null): void => {
          try {
            note?.done(set)
          } catch {
            // as above
          }
        }
        let r: Awaited<ReturnType<typeof setTicketStatus>>
        try {
          r = await setTicketStatus(ctx, projectId, ticketId, status, signal)
        } catch (err) {
          // The provider may have applied it though its answer failed (or was cancelled): keep the note as written;
          // if the ticket isn't there at the next read, the stale-note rule drops it
          settle(status)
          throw err
        }
        settle(r.changed ? r.status : null)
        return r
      },
      setAssignee: (projectId, ticketId, to, signal) => setTicketAssignee(ctx, projectId, ticketId, to, signal)
    },

    prs: {
      comment: (projectId, url, body, signal) => commentOnPr(ctx, projectId, url, body, signal)
    },

    reads: {
      ticket: (projectId, ticketId, signal) => readTicket(ctx, projectId, ticketId, signal),
      pr: (projectId, url, signal) => readPr(ctx, projectId, url, signal)
    },

    recordWorktree(projectId, entry, reason) {
      recordHistory(ctx, projectId, entry.repoId, entry.branch, [change(entry.kind, entry.from, entry.to)], { actor: { kind: 'trek' }, reason }, (options.now ?? Date.now)())
    },

    shell,
    async workerShell(p) {
      const route = options.route
      if (!route) throw codedError('NOT_FOUND', 'this server has no worker servers')
      // As shellRunner does for a stop that came first: nothing runs
      if (p.signal?.aborted) return { exitCode: 130, stdout: '', stderr: 'stopped before it started', timedOut: false, stopped: true }
      const callId = randomUUID()
      const ids = { projectId: p.projectId, worktreeId: p.worktreeId }
      const routed = route('worktree.exec', { ...ids, command: p.command, env: p.env, timeoutMs: p.timeoutMs, callId, ...(p.stdin !== undefined ? { stdin: p.stdin } : {}) })
      if (routed === undefined) throw codedError('NOT_FOUND', 'this worktree is not on a worker server')
      // Fire and forget: the call's own answer says it stopped; a worker gone meanwhile ends the call with its link
      const cancel = (): void => {
        void Promise.resolve(route('worktree.execCancel', { ...ids, callId })).catch(() => {})
      }
      p.signal?.addEventListener('abort', cancel, { once: true })
      try {
        const out = await routed
        if (!out.ok) {
          if (out.error.code === 'NOT_CONNECTED') throw codedError('NOT_CONNECTED', `${p.workerName} went offline while the command ran`)
          // Home stopped waiting (timeoutMs + grace): the command may still run there, so stop it too
          if (out.error.code === 'TIMEOUT') cancel()
          throw codedError(out.error.code, out.error.message, out.error.details)
        }
        const r = out.result as ShellResult
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, ...(r.stopped ? { stopped: true } : {}) }
      } finally {
        p.signal?.removeEventListener('abort', cancel)
      }
    },
    /** Kills the shell steps' commands still running (server shutdown) */
    stopAll: () => shell.stopAll()
  }
}
