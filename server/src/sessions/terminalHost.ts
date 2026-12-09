// v2 ptys. Each keeps a ring buffer of recent output (replayed on attach), a
// headless xterm that tracks the screen and terminal modes, and any number of
// attached clients. The pty pauses while any attached client, or the headless
// screen's parser, is congested.
import { loadNodePty } from './nativePty.ts'
// @xterm/headless is a webpack CommonJS bundle that sets __esModule. Node ESM
// (tests, tsx) exposes it only as `default`; esbuild's CJS output honours
// __esModule and has no `default`. Take whichever holds the exports.
import * as xtermNamespace from '@xterm/headless'
import type { Terminal as HeadlessTerminal } from '@xterm/headless'
import { release } from 'node:os'
import type { PtyInfo, WindowsPtyInfo } from '../../../src/shared/protocolV2'
import type { EventPayloadsV2 } from '../../../src/shared/protocolV2'
import { codedError } from '../errors.ts'
import { MAX_COLS, MAX_ROWS } from './limits.ts'
import { isQueryReply } from './status.ts'
import { killTree, killTreeSync } from '../../../src/host/processTree.ts'

const { Terminal } = (xtermNamespace as { default?: typeof xtermNamespace }).default ?? xtermNamespace

const RING_BUFFER_LIMIT = 2 * 1024 * 1024
const DRAIN_POLL_MS = 100
const SCROLLBACK = 2000
/** Pause when any attached client has more than this unsent (decision 10, as the retired v1 pty registry did). */
export const SINK_HIGH_WATER = 4 * 1024 * 1024
/** Resume when every attached client is below this. */
export const SINK_LOW_WATER = 2 * 1024 * 1024
/**
 * Output written to the headless screen but not parsed yet. @xterm/headless throws
 * ("write data discarded") past ~50 MB, so the pty pauses well before that.
 */
const PARSER_HIGH_WATER = 8 * 1024 * 1024
const PARSER_LOW_WATER = 2 * 1024 * 1024
const KILL_TIMEOUT_MS = 3000
const MAX_SCREEN_LINES = 10_000

/** The text on the screen as shown, and which buffer shows it: no colours, cursor or title. */
function visibleText(screen: HeadlessTerminal): string {
  const buffer = screen.buffer.active
  const lines: string[] = [buffer.type]
  for (let y = buffer.baseY; y < buffer.baseY + screen.rows; y++) {
    lines.push(buffer.getLine(y)?.translateToString(true) ?? '')
  }
  return lines.join('\n')
}

/** The build number in os.release() on Windows (10.0.22631 → 22631); undefined if it has none. */
export function windowsBuildNumber(osRelease: string): number | undefined {
  const build = Number(osRelease.split('.')[2])
  return Number.isInteger(build) && build > 0 ? build : undefined
}

/** xterm's `windowsPty` for ptys on this machine: ConPTY on Windows, nothing elsewhere. */
export function windowsPtyFor(platform: NodeJS.Platform, osRelease: string): WindowsPtyInfo | undefined {
  if (platform !== 'win32') return undefined
  return { backend: 'conpty', buildNumber: windowsBuildNumber(osRelease) ?? 0 }
}

export interface PtyProcess {
  onData(cb: (data: string) => void): void
  onExit(cb: (exitCode: number) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  /** Without a signal, node-pty sends SIGHUP */
  kill(signal?: string): void
  /**
   * Frees what the pty still holds once its process has exited by itself (kill() frees it
   * otherwise). Never signals: the pid may be another process's by now.
   */
  release?(): void
  /**
   * POSIX: closes the pty's descriptor now, instead of when its process's exit is seen. For the
   * server's last moment only (forceKillAll): nothing is read from the pty afterwards.
   */
  close?(): void
  pause(): void
  resume(): void
  /**
   * The process id, when known. node-pty makes it the leader of its own session and process group
   * (macOS: posix_spawn with POSIX_SPAWN_SETSID; Linux: forkpty, which calls setsid), so
   * `-pid` names everything it started that did not leave the group.
   */
  readonly pid?: number
}

/**
 * Ends the process tree `pid` heads (none for a fake pty without a pid). POSIX: SIGKILL to its
 * process group. Windows: taskkill /T /F, `sync` when the server is about to exit.
 */
export type TreeKiller = (pid: number | undefined, sync: boolean) => void

const defaultTreeKiller =
  (platform: NodeJS.Platform): TreeKiller =>
  (pid, sync) => {
    if (sync) killTreeSync(pid, { platform })
    else void killTree(pid, { platform })
  }

export interface SpawnOptions {
  file: string
  /** An argv, or on Windows the raw command line after `file` (node-pty passes a string as is) */
  args: string[] | string
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
  /** `env` is the whole environment, not added to the server's (a plugin pty's scrubbed env) */
  replaceEnv?: boolean
}

export type PtySpawner = (opts: SpawnOptions) => PtyProcess

/** One client connection, as a receiver of pty events. */
export interface TerminalSink {
  send<E extends 'pty.data' | 'pty.exit' | 'pty.resized'>(event: E, payload: EventPayloadsV2[E]): void
  /** Bytes queued on the connection but not yet sent (a WebSocket's bufferedAmount) */
  bufferedAmount(): number
}

export interface TerminalHostDeps {
  spawner?: PtySpawner
  /** The process ended by itself (not through kill/disposeAll) */
  onExit: (ptyId: string, exitCode: number) => void
  /** How long after kill() a process that is still running gets SIGKILL (default 3000) */
  killTimeoutMs?: number
  /**
   * Live output (never replay), once the headless screen has parsed the chunk. `changed`: whether it
   * changed the text on screen (a repaint of the same text, a cursor move or a title does not); true
   * when the screen could not take it.
   */
  onOutput?: (ptyId: string, data: string, changed: boolean) => void
  /** The program rang the terminal bell (from the headless screen) */
  onBell?: (ptyId: string) => void
  /** Default process.platform; win32 changes how a pty is force-killed */
  platform?: NodeJS.Platform
  /** Default killTree/killTreeSync for `platform` */
  treeKiller?: TreeKiller
  /** Default os.release(); with win32, the build number given to xterm */
  osRelease?: string
}

interface PtyRecord {
  ptyId: string
  cwd: string
  cols: number
  rows: number
  proc: PtyProcess
  screen: HeadlessTerminal
  /** Resolves once everything written to `screen` has been parsed */
  parsed: Promise<void>
  /** Characters written to `screen` whose parse callback has not run yet */
  parserPending: number
  /** A screen write failed; logged once, the raw stream carries on */
  screenFailed: boolean
  /** The screen's text after the last parsed chunk, to tell a change from a repaint */
  screenText: string
  seq: number
  buffer: string[]
  bufferedLength: number
  bufferStartSeq: number
  sinks: Set<TerminalSink>
  /** Set while the pty is paused; polls until everything drains */
  drainTimer?: NodeJS.Timeout
  /** kill() was called: the pty counts as gone and its exit is not reported to the owner */
  killed: boolean
  /** SIGKILL for a process that outlives kill() */
  killTimer?: NodeJS.Timeout
}

export const nodePtySpawner: PtySpawner = (opts) => {
  const proc = loadNodePty().spawn(opts.file, opts.args, {
    name: 'xterm-256color',
    cwd: opts.cwd,
    cols: opts.cols,
    rows: opts.rows,
    env: (opts.replaceEnv ? opts.env : { ...process.env, ...opts.env }) as Record<string, string>
  })
  return {
    onData: (cb) => void proc.onData(cb),
    onExit: (cb) => void proc.onExit(({ exitCode }) => cb(exitCode)),
    write: (data) => proc.write(data),
    resize: (cols, rows) => proc.resize(cols, rows),
    kill: (signal) => proc.kill(signal),
    // Windows: node-pty frees a ConPTY's output worker (a thread, which keeps this process alive)
    // only in kill(), and its kill() after the exit signals the old pid, which Windows may have
    // given to another process. The worker's own dispose is all a finished pty needs; there is no
    // such worker on POSIX.
    release: () => (proc as unknown as { _agent?: { _conoutSocketWorker?: { dispose?: () => void } } })._agent?._conoutSocketWorker?.dispose?.(),
    // node-pty's destroy() closes the pty's stream, and with it the master descriptor, at once
    // (it is not in node-pty's typings; the Windows one does something else, and is not used).
    close: () => (proc as unknown as { destroy?: () => void }).destroy?.(),
    pause: () => proc.pause(),
    resume: () => proc.resume(),
    pid: proc.pid
  }
}

function validateSize(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > MAX_COLS || rows > MAX_ROWS) {
    throw codedError('BAD_REQUEST', 'cols must be 1–500 and rows 1–200')
  }
}

export class TerminalHost {
  private readonly records = new Map<string, PtyRecord>()
  private readonly spawner: PtySpawner
  private readonly onExit: TerminalHostDeps['onExit']
  private readonly killTimeoutMs: number
  private readonly onOutputHook?: TerminalHostDeps['onOutput']
  private readonly onBellHook?: TerminalHostDeps['onBell']
  private readonly platform: NodeJS.Platform
  private readonly treeKiller: TreeKiller
  private readonly windowsPty: WindowsPtyInfo | undefined

  constructor(deps: TerminalHostDeps) {
    this.spawner = deps.spawner ?? nodePtySpawner
    this.onExit = deps.onExit
    this.killTimeoutMs = deps.killTimeoutMs ?? KILL_TIMEOUT_MS
    this.onOutputHook = deps.onOutput
    this.onBellHook = deps.onBell
    this.platform = deps.platform ?? process.platform
    this.treeKiller = deps.treeKiller ?? defaultTreeKiller(this.platform)
    this.windowsPty = windowsPtyFor(this.platform, deps.osRelease ?? release())
  }

  /**
   * The last resort for a pty's process. POSIX: SIGKILL to it. Windows: node-pty's kill() takes no
   * signal there (it throws "Signals not supported on windows"), so the whole tree goes through
   * taskkill instead.
   */
  private forceKill(record: PtyRecord, sync = false): void {
    if (this.platform === 'win32') {
      this.treeKiller(record.proc.pid, sync)
      return
    }
    record.proc.kill('SIGKILL')
  }

  /** The process group (POSIX) or tree (Windows) `pid` heads. */
  private killGroup(pid: number | undefined): void {
    this.treeKiller(pid, false)
  }

  spawn(ptyId: string, opts: SpawnOptions): void {
    if (this.records.has(ptyId)) throw codedError('BAD_REQUEST', `pty already exists: ${ptyId}`)
    validateSize(opts.cols, opts.rows)
    // The screen first: if its constructor throws, no process is left running.
    // allowProposedApi is required for the buffer API that screen() reads.
    const screen = new Terminal({
      cols: opts.cols,
      rows: opts.rows,
      scrollback: SCROLLBACK,
      allowProposedApi: true,
      ...(this.windowsPty ? { windowsPty: this.windowsPty } : {})
    })
    let proc: PtyProcess
    try {
      proc = this.spawner(opts)
    } catch (err) {
      screen.dispose()
      throw err
    }
    const record: PtyRecord = {
      ptyId,
      cwd: opts.cwd,
      cols: opts.cols,
      rows: opts.rows,
      proc,
      screen,
      parsed: Promise.resolve(),
      parserPending: 0,
      screenFailed: false,
      screenText: '',
      seq: 0,
      buffer: [],
      bufferedLength: 0,
      bufferStartSeq: 0,
      sinks: new Set(),
      killed: false
    }
    this.records.set(ptyId, record)
    screen.onBell(() => this.safely(() => this.onBellHook?.(ptyId)))
    proc.onData((data) => this.onData(record, data))
    proc.onExit((exitCode) => this.onProcessExit(record, exitCode))
  }

  /** False once the pty has exited or kill() was called. */
  has(ptyId: string): boolean {
    const record = this.records.get(ptyId)
    return record !== undefined && !record.killed
  }

  /**
   * How many ptys the host holds, killed ones included: a killed pty's process may
   * run on until the kill timeout, so it still counts against a pty cap.
   */
  count(): number {
    return this.records.size
  }

  /** Whether `sink` is attached to the pty. */
  isAttached(ptyId: string, sink: TerminalSink): boolean {
    return this.records.get(ptyId)?.sinks.has(sink) ?? false
  }

  /**
   * Last resort at process exit: SIGKILL every pty that is still alive. POSIX: and close its
   * descriptor now. An exit would close it anyway, but a server that becomes its next version
   * (update/relaunch.ts: execve, the same process) keeps what is open, and node-pty does not open
   * a pty close-on-exec: each terminal's descriptor would live on in the new server.
   */
  forceKillAll(): void {
    for (const record of this.records.values()) {
      try {
        this.forceKill(record, true)
      } catch {
        // already gone
      }
      if (this.platform === 'win32') continue
      try {
        record.proc.close?.()
      } catch {
        // already closed
      }
    }
  }

  info(ptyId: string): PtyInfo {
    const r = this.require(ptyId)
    const info: PtyInfo = { ptyId: r.ptyId, cwd: r.cwd, cols: r.cols, rows: r.rows, seq: r.seq }
    return this.windowsPty ? { ...info, windowsPty: this.windowsPty } : info
  }

  /**
   * Replays the scrollback to `sink`, then streams live output to it. A throw leaves it
   * unattached. A connection already above high water gets no replay: it is refused.
   */
  attach(ptyId: string, sink: TerminalSink): PtyInfo {
    const record = this.require(ptyId)
    if (sink.bufferedAmount() > SINK_HIGH_WATER) throw codedError('CONGESTED', 'the connection is congested; try again')
    let seq = record.bufferStartSeq
    for (const data of record.buffer) {
      sink.send('pty.data', { ptyId, seq, data, replay: true })
      seq += data.length
    }
    record.sinks.add(sink)
    this.checkCongested(record)
    return this.info(ptyId)
  }

  detach(ptyId: string, sink: TerminalSink): void {
    const record = this.records.get(ptyId)
    if (record?.sinks.delete(sink)) this.checkDrained(record)
  }

  detachAll(sink: TerminalSink): void {
    for (const record of this.records.values()) {
      if (record.sinks.delete(sink)) this.checkDrained(record)
    }
  }

  write(ptyId: string, data: string): void {
    this.requireLive(ptyId).proc.write(data)
  }

  /**
   * A client's pty.write. Every attached terminal answers the program's queries (a cursor
   * position report, device attributes, colours) and reports focus; the program must get one
   * answer, so input that is only such replies goes through from the pty's reply owner alone:
   * the earliest attached connection still attached (the sinks keep attach order; a re-attach
   * keeps its place), and the next one once it detaches. Anything else, typing included, always
   * goes through. Answers whether it was written.
   */
  writeFrom(ptyId: string, sink: TerminalSink, data: string): boolean {
    const record = this.requireLive(ptyId)
    if (isQueryReply(data) && record.sinks.values().next().value !== sink) return false
    record.proc.write(data)
    return true
  }

  resize(ptyId: string, cols: number, rows: number): void {
    validateSize(cols, rows)
    const record = this.requireLive(ptyId)
    const changed = record.cols !== cols || record.rows !== rows
    record.cols = cols
    record.rows = rows
    record.proc.resize(cols, rows)
    record.screen.resize(cols, rows)
    if (!changed) return
    // Every attached connection learns the new size (6a: the phone never resizes, it follows).
    for (const sink of [...record.sinks]) {
      try {
        sink.send('pty.resized', { ptyId, cols, rows })
      } catch (err) {
        console.warn(`pty ${ptyId}: dropping a client after send failed`, err)
        record.sinks.delete(sink)
      }
    }
  }

  /**
   * Ends the pty (SIGHUP, then SIGKILL if it is still running after the kill
   * timeout); attached clients get pty.exit, the owner does not. A pty already
   * being killed is left alone.
   */
  kill(ptyId: string): void {
    const record = this.require(ptyId)
    if (record.killed) return
    record.killed = true
    record.killTimer = setTimeout(() => {
      if (this.records.get(ptyId) !== record) return
      try {
        this.forceKill(record)
      } catch (err) {
        console.warn(`pty ${ptyId}: SIGKILL failed`, err)
      }
    }, this.killTimeoutMs)
    record.killTimer.unref()
    record.proc.kill()
  }

  /**
   * Resolves once every one of these ptys' processes has exited (killed ones included), or after
   * `timeoutMs` with SIGKILL sent to those still running and a further `graceMs` for them to go.
   * True when all are gone. Each pty's process group gets SIGKILL too once its leader is gone (or
   * with it): a background child that ignores SIGHUP must not write on. 5e: a promote's agents
   * must have stopped writing before their work is packed.
   */
  async whenGone(ptyIds: readonly string[], timeoutMs = 5000, graceMs = 1000): Promise<boolean> {
    const alive = (): PtyRecord[] => ptyIds.map((id) => this.records.get(id)).filter((r): r is PtyRecord => r !== undefined)
    // Read while they run: a record is forgotten on exit. A group outlives its leader while any
    // member runs, so its id is not reused meanwhile.
    const groups = alive().map((r) => r.proc.pid)
    const killGroups = (): void => {
      // Windows: these pids' processes have exited, and Windows reuses pids quickly, so a
      // taskkill /T now could end some unrelated process's tree. Only live ones are killed there.
      if (this.platform === 'win32') return
      for (const pid of groups) this.killGroup(pid)
    }
    const wait = async (ms: number): Promise<boolean> => {
      const until = Date.now() + ms
      while (alive().length > 0) {
        if (Date.now() >= until) return false
        await new Promise((r) => setTimeout(r, 20))
      }
      return true
    }
    if (await wait(timeoutMs)) {
      killGroups()
      return true
    }
    for (const record of alive()) {
      // The group, and the process itself (in case it is not a group leader).
      this.killGroup(record.proc.pid)
      if (this.platform === 'win32') continue
      try {
        record.proc.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
    const gone = await wait(graceMs)
    killGroups()
    return gone
  }

  disposeAll(): void {
    for (const record of [...this.records.values()]) {
      if (!record.killed) this.kill(record.ptyId)
    }
  }

  /** Whether the program turned on bracketed paste (as of the output parsed so far). */
  bracketedPaste(ptyId: string): boolean {
    return this.require(ptyId).screen.modes.bracketedPasteMode
  }

  /** The text on the visible screen now (as of the output parsed so far): visibleText's, the buffer's type then its rows. */
  visible(ptyId: string): string {
    return visibleText(this.require(ptyId).screen)
  }

  /** The last `lines` lines of the screen and scrollback; wrapped lines joined, trailing blanks dropped. */
  screen(ptyId: string, lines: number): string[] {
    if (!Number.isInteger(lines) || lines < 1 || lines > MAX_SCREEN_LINES) {
      throw codedError('BAD_REQUEST', `lines must be an integer from 1 to ${MAX_SCREEN_LINES}`)
    }
    const buffer = this.require(ptyId).screen.buffer.active
    const out: string[] = []
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i)
      if (!line) continue
      // A row that continues on the next one keeps its trailing spaces: they are part of the text.
      const continues = buffer.getLine(i + 1)?.isWrapped === true
      const text = line.translateToString(!continues)
      if (line.isWrapped && out.length > 0) out[out.length - 1] += text
      else out.push(text)
    }
    while (out.length > 0 && out[out.length - 1] === '') out.pop()
    return out.slice(-lines)
  }

  /** Resolves when the headless screen has parsed all output so far (for tests and screen reads). */
  settled(ptyId: string): Promise<void> {
    return this.require(ptyId).parsed
  }

  /** Resolves once every live pty's screen has parsed what it was given. */
  async settledAll(): Promise<void> {
    await Promise.all([...this.records.values()].map((r) => r.parsed))
  }

  /** Runs an owner hook; a throwing owner must never break streaming. */
  private safely(fn: () => void): void {
    try {
      fn()
    } catch (err) {
      console.error('terminal host hook failed', err)
    }
  }

  private onData(record: PtyRecord, data: string): void {
    // node-pty can deliver data after the exit event.
    if (this.records.get(record.ptyId) !== record) return
    const seq = record.seq
    record.seq += data.length
    record.buffer.push(data)
    record.bufferedLength += data.length
    while (record.bufferedLength > RING_BUFFER_LIMIT && record.buffer.length > 1) {
      const dropped = record.buffer.shift()!
      record.bufferedLength -= dropped.length
      record.bufferStartSeq += dropped.length
    }
    this.writeScreen(record, data)
    for (const sink of [...record.sinks]) {
      try {
        sink.send('pty.data', { ptyId: record.ptyId, seq, data })
      } catch (err) {
        console.warn(`pty ${record.ptyId}: dropping a client after send failed`, err)
        record.sinks.delete(sink)
      }
    }
    this.checkCongested(record)
  }

  /** Feeds the headless screen. A failure there never stops the raw stream. */
  private writeScreen(record: PtyRecord, data: string): void {
    let resolve!: () => void
    const parsed = new Promise<void>((r) => (resolve = r))
    record.parserPending += data.length
    try {
      record.screen.write(data, () => {
        record.parserPending -= data.length
        this.parsedOutput(record, data)
        resolve()
      })
      record.parsed = parsed
    } catch (err) {
      record.parserPending -= data.length
      if (!record.screenFailed) {
        record.screenFailed = true
        console.warn(`pty ${record.ptyId}: the headless screen dropped output`, err)
      }
      this.output(record, data, true)
    }
  }

  /** A chunk the screen has parsed: tells the owner, with whether the text on screen changed. */
  private parsedOutput(record: PtyRecord, data: string): void {
    if (!this.onOutputHook) return
    const text = visibleText(record.screen)
    const changed = text !== record.screenText
    record.screenText = text
    this.output(record, data, changed)
  }

  private output(record: PtyRecord, data: string, changed: boolean): void {
    if (this.records.get(record.ptyId) !== record) return
    this.safely(() => this.onOutputHook?.(record.ptyId, data, changed))
  }

  /** A sink's unsent bytes; a sink that throws is dropped and counts as 0. */
  private sinkBuffered(record: PtyRecord, sink: TerminalSink): number {
    try {
      return sink.bufferedAmount()
    } catch (err) {
      console.warn(`pty ${record.ptyId}: dropping a client whose buffer could not be read`, err)
      record.sinks.delete(sink)
      return 0
    }
  }

  /** Pauses the pty when the parser or any sink is above high water. */
  private checkCongested(record: PtyRecord): void {
    if (record.drainTimer) return
    let congested = record.parserPending > PARSER_HIGH_WATER
    for (const sink of [...record.sinks]) {
      if (congested) break
      congested = this.sinkBuffered(record, sink) > SINK_HIGH_WATER
    }
    if (!congested) return
    record.proc.pause()
    record.drainTimer = setInterval(() => this.checkDrained(record), DRAIN_POLL_MS)
  }

  /** Resumes a paused pty once the parser and every sink are below low water. */
  private checkDrained(record: PtyRecord): void {
    if (!record.drainTimer) return
    if (record.parserPending >= PARSER_LOW_WATER) return
    for (const sink of [...record.sinks]) {
      if (this.sinkBuffered(record, sink) >= SINK_LOW_WATER) return
    }
    clearInterval(record.drainTimer)
    record.drainTimer = undefined
    record.proc.resume()
  }

  private onProcessExit(record: PtyRecord, exitCode: number): void {
    if (this.records.get(record.ptyId) !== record) return
    clearInterval(record.drainTimer)
    clearTimeout(record.killTimer)
    this.records.delete(record.ptyId)
    // kill() frees what the pty holds; a process that exited by itself is released here.
    if (!record.killed) {
      try {
        record.proc.release?.()
      } catch (err) {
        console.warn(`pty ${record.ptyId}: release failed`, err)
      }
    }
    for (const sink of record.sinks) {
      try {
        sink.send('pty.exit', { ptyId: record.ptyId, exitCode })
      } catch {
        // the connection is gone
      }
    }
    record.screen.dispose()
    if (record.killed) return
    try {
      this.onExit(record.ptyId, exitCode)
    } catch (err) {
      console.error(`pty ${record.ptyId}: the exit handler failed`, err)
    }
  }

  private require(ptyId: string): PtyRecord {
    const record = this.records.get(ptyId)
    if (!record) throw codedError('PTY_NOT_FOUND', `No such pty: ${ptyId}`)
    return record
  }

  /** As require(), but a pty being killed counts as gone. */
  private requireLive(ptyId: string): PtyRecord {
    const record = this.require(ptyId)
    if (record.killed) throw codedError('PTY_NOT_FOUND', `No such pty: ${ptyId}`)
    return record
  }
}
