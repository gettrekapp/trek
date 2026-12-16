// Learn passes (learn plugin): one per worktree and mode at a time, in memory. A mode is Learn From ('learn') or
// Suggest improvements ('suggest'); each reads the worktree's sessions it has not read yet. start() digests them and
// starts the pass's session; finish() (finish_learning, finish_suggesting) marks them read for that mode and tells
// the windows (`finished`); the session ending first drops the pass (they stay unread). Digests live only while a pass
// runs: any found at setup are a previous run's and belong to no pass.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pluginError, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { KnowledgeSource, LearnStartResult, PassFinished, PassMode } from '../shared/types.ts'
import { capDigest } from './digests.ts'
import type { PromptInput } from './prompt.ts'

export interface Pass {
  passId: string
  projectId: string
  worktreeId: string
  mode: PassMode
  branch: string
  terminalId: string
  dir: string
  sources: KnowledgeSource[]
  /** What this pass saved, each once, by its latest kind (an entry's kind, a suggestion's target) */
  saved: Map<string, string>
}

/** What differs between the modes */
export interface PassModeConfig {
  /** Named in a refusal: "Learn From" */
  name: string
  /** The pass's session's tab title */
  title(branch: string): string
  isRead(projectId: string, sessionId: string): boolean
  markRead(projectId: string, sessionIds: readonly string[]): void
  prompt(projectId: string, input: PromptInput): string
}

type Host = Pick<ServerPluginHost, 'worktree' | 'worktreeSessions' | 'agentTranscript' | 'startGlobalSession' | 'onActivity' | 'emit' | 'log'>

export interface PassFinish {
  counts: Record<string, number>
  sessions: number
}

export interface Passes {
  start(projectId: string, worktreeId: string, mode: PassMode): Promise<LearnStartResult>
  byTerminal(projectId: string, terminalId: string): Pass | undefined
  /** Something the pass's session saved (counted once per pass, by its latest kind) */
  counted(projectId: string, terminalId: string, id: string, kind: string): void
  finish(projectId: string, terminalId: string, summary: string): PassFinish
  running(projectId: string): { worktreeId: string; terminalId: string; mode: PassMode }[]
  dispose(): void
}

export function createPasses(deps: { host: Host; modes: Record<PassMode, PassModeConfig>; digestDir: string; newId?: () => string }): Passes {
  const { host, modes } = deps
  const newId = deps.newId ?? randomUUID
  rmSync(deps.digestDir, { recursive: true, force: true })
  const passes = new Map<string, Pass>() // key: projectId/worktreeId/mode
  const starting = new Set<string>()
  /** projectId/terminalId of sessions that ended while a start was in flight (one may be its own pass's session) */
  const endedWhileStarting = new Set<string>()
  let disposed = false
  const key = (projectId: string, worktreeId: string, mode: PassMode): string => `${projectId}/${worktreeId}/${mode}`
  const changed = (projectId: string): void => {
    host.emit(projectId, 'changed', { projectId })
  }
  const drop = (pass: Pass): void => {
    passes.delete(key(pass.projectId, pass.worktreeId, pass.mode))
    rmSync(pass.dir, { recursive: true, force: true })
    changed(pass.projectId)
  }
  const byTerminal = (projectId: string, terminalId: string): Pass | undefined =>
    [...passes.values()].find((p) => p.projectId === projectId && p.terminalId === terminalId)

  const off = host.onActivity((e) => {
    if (!('terminalId' in e)) return
    const ended = e.kind === 'session.stopped' || e.kind === 'session.closed' || (e.kind === 'session.status' && e.to === 'exited')
    if (!ended) return
    if (starting.size > 0) endedWhileStarting.add(`${e.projectId}/${e.terminalId}`)
    const pass = byTerminal(e.projectId, e.terminalId)
    if (pass) {
      host.log.info(`[learn] ${modes[pass.mode].name} session ${e.terminalId} ended before it finished; its sessions stay unread`)
      drop(pass)
    }
  })

  return {
    async start(projectId, worktreeId, mode) {
      const m = modes[mode]
      const k = key(projectId, worktreeId, mode)
      if (disposed) throw pluginError('CONFLICT', 'The learn plugin has stopped')
      if (passes.has(k) || starting.has(k)) throw pluginError('CONFLICT', `${m.name} is already running for this worktree`)
      starting.add(k)
      const passId = newId()
      const dir = join(deps.digestDir, projectId, passId)
      try {
        const worktree = host.worktree(projectId, worktreeId)
        const fresh = host.worktreeSessions(projectId, worktreeId).filter((s) => !m.isRead(projectId, s.terminalId))
        if (fresh.length === 0) return { started: false, reason: 'nothing-new', skipped: [] }
        const skipped: { title: string; reason: string }[] = []
        const digests: string[] = []
        const sources: KnowledgeSource[] = []
        /** Digests per provider: the pass's session runs the agent most of them came from */
        const providers = new Map<string, number>()
        for (const s of fresh) {
          const found = await host.agentTranscript(s.provider, worktree.path, s.agentSessionId ?? s.terminalId)
          if (!found) {
            skipped.push({ title: s.title, reason: s.provider && s.provider !== 'claude' ? 'transcripts not supported' : 'no transcript found' })
            continue
          }
          let text: string
          try {
            text = found.digest(await readFile(found.file, 'utf8'))
          } catch (err) {
            skipped.push({ title: s.title, reason: `unreadable: ${(err as Error).message}` })
            continue
          }
          if (!text.trim()) {
            skipped.push({ title: s.title, reason: 'empty transcript' })
            continue
          }
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          const file = join(dir, `${s.terminalId}.md`)
          writeFileSync(file, `# Session: ${s.title}\n\n${capDigest(text)}`, { mode: 0o600 })
          digests.push(file)
          providers.set(found.provider, (providers.get(found.provider) ?? 0) + 1)
          sources.push({ worktreeId, branch: worktree.branch ?? '', sessionId: s.terminalId, at: s.startedAt ?? new Date().toISOString() })
        }
        if (disposed) throw pluginError('CONFLICT', `The learn plugin stopped while ${m.name} was starting`)
        if (digests.length === 0) return { started: false, reason: 'no-transcripts', skipped }
        const branch = worktree.branch ?? worktree.path
        const provider = [...providers.entries()].sort((a, b) => b[1] - a[1])[0][0]
        const { terminalId } = host.startGlobalSession(projectId, {
          title: m.title(branch),
          prompt: m.prompt(projectId, { branch, worktreePath: worktree.path, repoPath: worktree.repoPath, digests, skipped }),
          provider,
          // Only this pass's digests and the worktree: never the plugin's whole data folder
          addDirs: [dir, worktree.path]
        })
        if (endedWhileStarting.has(`${projectId}/${terminalId}`)) {
          // The session ended before it could be tracked: no pass, its sessions stay unread
          host.log.info(`[learn] ${m.name} session ${terminalId} ended as it started; its sessions stay unread`)
          rmSync(dir, { recursive: true, force: true })
          return { started: false, reason: 'ended', skipped }
        }
        passes.set(k, { passId, projectId, worktreeId, mode, branch, terminalId, dir, sources, saved: new Map() })
        changed(projectId)
        return { started: true, terminalId, sessions: digests.length, skipped }
      } catch (err) {
        // No pass was set up (a lookup, a read or the session start failed): leave no digests behind
        rmSync(dir, { recursive: true, force: true })
        throw err
      } finally {
        starting.delete(k)
        if (starting.size === 0) endedWhileStarting.clear()
      }
    },
    byTerminal,
    counted(projectId, terminalId, id, kind) {
      byTerminal(projectId, terminalId)?.saved.set(id, kind)
    },
    finish(projectId, terminalId, summary) {
      const pass = byTerminal(projectId, terminalId)
      if (!pass) throw pluginError('BAD_REQUEST', 'This session is not a running Learn or suggestion session')
      modes[pass.mode].markRead(projectId, pass.sources.map((s) => s.sessionId))
      const counts: Record<string, number> = {}
      for (const kind of pass.saved.values()) counts[kind] = (counts[kind] ?? 0) + 1
      const sessions = pass.sources.length
      host.log.info(`[learn] ${pass.worktreeId} ${pass.mode}: ${JSON.stringify(counts)} — ${summary.slice(0, 200)}`)
      drop(pass)
      const finished: PassFinished = { projectId, worktreeId: pass.worktreeId, branch: pass.branch, mode: pass.mode, counts, sessions }
      host.emit(projectId, 'finished', finished)
      return { counts, sessions }
    },
    running: (projectId) => [...passes.values()].filter((p) => p.projectId === projectId).map((p) => ({ worktreeId: p.worktreeId, terminalId: p.terminalId, mode: p.mode })),
    dispose() {
      disposed = true
      off()
      for (const p of [...passes.values()]) rmSync(p.dir, { recursive: true, force: true })
      passes.clear()
    }
  }
}
