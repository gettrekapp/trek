// Worker servers 2c-2a, worker side: the commands home's Run command steps run here (`worktree.exec`), by connection,
// project and call id, so `worktree.execCancel` and a closed connection stop them. The runner is the one home's own
// Run command uses (env.ts shellRunner): its output caps, process-group kill, timeout and exit codes.
import { codedError } from '../errors.ts'
import { shellRunner, type ShellRunner } from '../workflows/env.ts'

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  stopped: boolean
}

interface Running {
  caller: string
  controller: AbortController
}

export class WorktreeExecs {
  private readonly shell: ShellRunner
  /** JSON [caller, projectId, callId] → the call */
  private readonly calls = new Map<string, Running>()

  constructor(shell: ShellRunner = shellRunner()) {
    this.shell = shell
  }

  /** Runs one call to its end (never rejects for the command; CONFLICT for a callId of this connection still running) */
  async run(caller: string, projectId: string, callId: string, cmd: { command: string; cwd: string; timeoutMs: number; env: Record<string, string>; stdin?: string }): Promise<ExecResult> {
    const key = JSON.stringify([caller, projectId, callId])
    if (this.calls.has(key)) throw codedError('CONFLICT', `call ${callId} is running already`)
    const controller = new AbortController()
    this.calls.set(key, { caller, controller })
    try {
      const r = await this.shell(cmd.command, cmd.cwd, cmd.timeoutMs, cmd.env, controller.signal, cmd.stdin)
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, stopped: r.stopped === true }
    } finally {
      this.calls.delete(key)
    }
  }

  /** Stops one call of `caller`'s; false when there is none (finished, or never started) */
  cancel(caller: string, projectId: string, callId: string): boolean {
    const running = this.calls.get(JSON.stringify([caller, projectId, callId]))
    if (!running) return false
    running.controller.abort()
    return true
  }

  /** A connection closed: its calls stop */
  drop(caller: string): void {
    for (const running of this.calls.values()) if (running.caller === caller) running.controller.abort()
  }

  /** Server shutdown: every call stops, and what is left of their process trees is killed now */
  stopAll(): void {
    for (const running of this.calls.values()) running.controller.abort()
    this.shell.stopAll()
  }

  /** Tests: the calls running now */
  size(): number {
    return this.calls.size
  }
}
