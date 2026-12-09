// Worker servers 2a, the worker's side: an agent in a hidden worker project uses home's MCP. The
// connection that bound the project (home's link) and the tool list home sent are kept per project;
// each tool call goes to home as a `worker.toolCall` event and waits for its `worker.toolResult`.
import { randomUUID } from 'node:crypto'
import { codedError } from '../errors.ts'
import type { WireErrorCode } from '../../../src/shared/protocolV2'
import type { BridgedToolWire } from '../../../src/shared/protocolV2.ts'
import { PROMOTE_ANSWER_TIMEOUT_MS } from '../../../src/shared/promote.ts'

/**
 * The longest tool wait (promote_to_primary waits up to 15 min for a window's answer;
 * wait_for_sessions up to 600 s) plus a minute: the answer then still has to cross the link.
 */
export const BRIDGE_CALL_MS = Math.max(600_000, PROMOTE_ANSWER_TIMEOUT_MS) + 60_000
/** The agent's own abort (not a wire code: it never crosses the link) */
function aborted(): Error {
  const err = new Error('the agent went away')
  ;(err as NodeJS.ErrnoException).code = 'ABORTED'
  return err
}

const MAX_TOOLS = 300
const MAX_TOOLS_JSON = 1024 * 1024
/** Closed connections remembered, so a bind that finishes after its connection closed stores none */
const MAX_DROPPED = 10_000

function notConnected(): Error {
  return codedError('NOT_CONNECTED', 'the home server is not connected: its tools are not available now')
}

/** A bridged project's MCP before home has bound it since this server started */
const WAITING_FOR_HOME: BridgedContext = {
  instructions: "This project's tools come from its home Trek server, and the home server is not connected: its tools are not available now. Try again later.",
  tools: [],
  // An agent that listed home's tools before this server restarted still calls them: "not connected", not "unknown tool".
  call: () => Promise.reject(notConnected()),
  callsUnlisted: true
}

export interface BridgeConnection {
  /** The connection's id (`V2Context.caller`) */
  caller: string
  /** False when the frame did not go out (the connection is closed). */
  send(event: string, payload: unknown): boolean
}

interface Binding {
  connection: BridgeConnection | null
  tools: BridgedToolWire[]
  instructions: string
}

interface Pending {
  projectId: string
  caller: string
  resolve(value: unknown): void
  reject(err: Error): void
  timer: NodeJS.Timeout
  onAbort?: () => void
  signal?: AbortSignal
}

export interface BridgedContext {
  instructions: string
  tools: readonly BridgedToolWire[]
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  /** Calls for tools it does not list still go to `call` (only while waiting for home) */
  callsUnlisted?: boolean
}

/** worker.bind's `homeTools`, checked; throws BAD_REQUEST. */
export function checkHomeTools(value: unknown): BridgedToolWire[] {
  if (!Array.isArray(value)) throw codedError('BAD_REQUEST', 'homeTools must be a list')
  if (value.length > MAX_TOOLS) throw codedError('BAD_REQUEST', `homeTools holds at most ${MAX_TOOLS} tools`)
  const tools = value.map((t, i): BridgedToolWire => {
    const r = t !== null && typeof t === 'object' ? (t as Record<string, unknown>) : {}
    if (typeof r.name !== 'string' || r.name === '' || r.name.length > 128) throw codedError('BAD_REQUEST', `homeTools[${i}].name must be a tool name`)
    if (typeof r.description !== 'string') throw codedError('BAD_REQUEST', `homeTools[${i}].description must be a string`)
    if (!r.inputSchema || typeof r.inputSchema !== 'object' || Array.isArray(r.inputSchema)) throw codedError('BAD_REQUEST', `homeTools[${i}].inputSchema must be an object`)
    return { name: r.name, description: r.description, inputSchema: r.inputSchema as Record<string, unknown> }
  })
  if (JSON.stringify(tools).length > MAX_TOOLS_JSON) throw codedError('BAD_REQUEST', 'homeTools is over 1 MiB')
  return tools
}

export class ToolBridges {
  private readonly bindings = new Map<string, Binding>()
  private readonly pending = new Map<string, Pending>()
  /** Callers already dropped, oldest first (a Set keeps insertion order) */
  private readonly dropped = new Set<string>()
  private readonly callMs: number
  private readonly newId: () => string

  constructor(options: { callMs?: number; newId?: () => string } = {}) {
    this.callMs = options.callMs ?? BRIDGE_CALL_MS
    this.newId = options.newId ?? (() => randomUUID())
  }

  /** worker.bind from `connection` with home's tools: later calls in `projectId` go to it. */
  bind(projectId: string, connection: BridgeConnection, tools: BridgedToolWire[], instructions: string): void {
    // The bind awaited git: its connection may have closed meanwhile. Keep the tools, so agents get "not connected".
    this.bindings.set(projectId, { connection: this.dropped.has(connection.caller) ? null : connection, tools, instructions })
  }

  /** A connection closed: its open calls fail; its projects keep home's tool list but have no one to answer. */
  drop(caller: string): void {
    this.dropped.add(caller)
    if (this.dropped.size > MAX_DROPPED) this.dropped.delete(this.dropped.values().next().value as string)
    for (const [callId, p] of this.pending) {
      if (p.caller !== caller) continue
      this.settle(callId)
      p.reject(codedError('NOT_CONNECTED', 'the home server disconnected before answering'))
    }
    for (const b of this.bindings.values()) if (b.connection?.caller === caller) b.connection = null
  }

  /** The project was deleted on this worker, or re-bound without home's tools: its open calls fail. */
  forget(projectId: string): void {
    this.bindings.delete(projectId)
    for (const [callId, p] of this.pending) {
      if (p.projectId !== projectId) continue
      this.settle(callId)
      p.reject(codedError('NOT_FOUND', 'the project was removed'))
    }
  }

  has(projectId: string): boolean {
    return this.bindings.has(projectId)
  }

  /**
   * The project's bridged MCP; undefined: the agents use this server's own. `bridged` (the saved
   * `workerOf.bridged`): its last bind carried home's tools. With no binding in memory (this server
   * restarted and home has not bound again) it lists no tools and every call is NOT_CONNECTED, so
   * the agents never fall back to this server's tools (create_worktree here, not through home).
   */
  context(projectId: string, options: { bridged?: boolean } = {}): BridgedContext | undefined {
    const b = this.bindings.get(projectId)
    if (!b) return options.bridged ? WAITING_FOR_HOME : undefined
    return { instructions: b.instructions, tools: b.tools, call: (name, args, signal) => this.call(projectId, name, args, signal) }
  }

  /** worker.toolResult from `caller`: true when it answered an open call of that connection. */
  result(caller: string, p: { projectId: string; callId: string; result?: unknown; error?: { code: string; message: string } }): boolean {
    const open = this.pending.get(p.callId)
    if (!open || open.caller !== caller || open.projectId !== p.projectId) return false
    this.settle(p.callId)
    if (p.error) open.reject(codedError(p.error.code as WireErrorCode, p.error.message))
    else open.resolve(p.result)
    return true
  }

  private call(projectId: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const b = this.bindings.get(projectId)
    const connection = b?.connection
    if (!b || !connection) return Promise.reject(notConnected())
    if (signal?.aborted) return Promise.reject(aborted())
    const callId = this.newId()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(callId)
        reject(codedError('TIMEOUT', 'the home server did not answer in time'))
      }, this.callMs)
      const entry: Pending = { projectId, caller: connection.caller, resolve, reject, timer, signal }
      if (signal) {
        entry.onAbort = () => {
          this.settle(callId)
          reject(aborted())
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      this.pending.set(callId, entry)
      if (connection.send('worker.toolCall', { projectId, callId, tool, args }) === false) {
        // The connection closed without drop() reaching this binding yet: fail now, and later calls too.
        this.settle(callId)
        if (b.connection === connection) b.connection = null
        reject(notConnected())
      }
    })
  }

  private settle(callId: string): void {
    const p = this.pending.get(callId)
    if (!p) return
    this.pending.delete(callId)
    clearTimeout(p.timer)
    if (p.onAbort) p.signal?.removeEventListener('abort', p.onAbort)
  }
}
