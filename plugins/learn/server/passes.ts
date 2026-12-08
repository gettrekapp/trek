// Learn passes (learn plugin): one per worktree at a time, in memory. start() digests the worktree's
// sessions not learned yet and starts the Learn session; finish() (finish_learning) marks them learned;
// the Learn session ending first drops the pass (they stay unlearned). Digests live only while a pass runs:
// any found at setup are a previous run's and belong to no pass.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pluginError, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { KnowledgeKind, KnowledgeSource, LearnStartResult } from '../shared/types.ts'
import { capDigest } from './digests.ts'
import { learningPrompt } from './prompt.ts'
import type { KnowledgeStore } from './store.ts'

export interface Pass {
  passId: string
  projectId: string
  worktreeId: string
  terminalId: string
  dir: string
  sources: KnowledgeSource[]
  /** Entries saved in this pass, each once, by its latest kind */
  saved: Map<string, KnowledgeKind>
}

type Host = Pick<ServerPluginHost, 'worktree' | 'worktreeSessions' | 'agentTranscript' | 'startGlobalSession' | 'onActivity' | 'emit' | 'log'>

export interface Passes {
  start(projectId: string, worktreeId: string): Promise<LearnStartResult>
  byTerminal(projectId: string, terminalId: string): Pass | undefined
  /** An entry saved by the Learn session (counted once per pass, by its latest kind) */
  counted(projectId: string, terminalId: string, entryId: string, kind: KnowledgeKind): void
  finish(projectId: string, terminalId: string, summary: string): { decisions: number; conventions: number; sessions: number }
  running(projectId: string): { worktreeId: string; terminalId: string }[]
  dispose(): void
}

export function createPasses(deps: { host: Host; store: KnowledgeStore; digestDir: string; newId?: () => string }): Passes {
  const { host, store } = deps
  const newId = deps.newId ?? randomUUID
  rmSync(deps.digestDir, { recursive: true, force: true })
  const passes = new Map<string, Pass>() // key: projectId/worktreeId
  const starting = new Set<string>()
  /** projectId/terminalId of sessions that ended while a start was in flight (one may be its own Learn session) */
  const endedWhileStarting = new Set<string>()
  let disposed = false
  const key = (projectId: string, worktreeId: string): string => `${projectId}/${worktreeId}`
  const changed = (projectId: string): void => {
    host.emit(projectId, 'changed', { projectId })
  }
  const drop = (pass: Pass): void => {
    passes.delete(key(pass.projectId, pass.worktreeId))
    rmSync(pass.dir, { recursive: true, force: true })
    changed(pass.projectId)
  }
  const byTerminal = (projectId: string, terminalId: string): Pass | undefined =>
    [...passes.values()].find((p) => p.projectId === projectId && p.terminalId === terminalId)
  const counts = (pass: Pass): { decisions: number; conventions: number } => {
    const kinds = [...pass.saved.values()]
    return { decisions: kinds.filter((k) => k === 'decision').length, conventions: kinds.filter((k) => k === 'convention').length }
  }

  const off = host.onActivity((e) => {
    if (!('terminalId' in e)) return
    const ended = e.kind === 'session.stopped' || e.kind === 'session.closed' || (e.kind === 'session.status' && e.to === 'exited')
    if (!ended) return
    if (starting.size > 0) endedWhileStarting.add(key(e.projectId, e.terminalId))
    const pass = byTerminal(e.projectId, e.terminalId)
    if (pass) {
      host.log.info(`[learn] Learn session ${e.terminalId} ended without finish_learning; its sessions stay unlearned`)
      drop(pass)
    }
  })

  return {
    async start(projectId, worktreeId) {
      const k = key(projectId, worktreeId)
      if (disposed) throw pluginError('CONFLICT', 'The learn plugin has stopped')
      if (passes.has(k) || starting.has(k)) throw pluginError('CONFLICT', 'Learn From is already running for this worktree')
      starting.add(k)
      const passId = newId()
      const dir = join(deps.digestDir, projectId, passId)
      try {
        const worktree = host.worktree(projectId, worktreeId)
        const fresh = host.worktreeSessions(projectId, worktreeId).filter((s) => !store.isLearned(projectId, s.terminalId))
        if (fresh.length === 0) return { started: false, reason: 'nothing-new', skipped: [] }
        const skipped: { title: string; reason: string }[] = []
        const digests: string[] = []
        const sources: KnowledgeSource[] = []
        /** Digests per provider: the Learn session runs the agent most of them came from */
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
        if (disposed) throw pluginError('CONFLICT', 'The learn plugin stopped while Learn From was starting')
        if (digests.length === 0) return { started: false, reason: 'no-transcripts', skipped }
        const branch = worktree.branch ?? worktree.path
        const provider = [...providers.entries()].sort((a, b) => b[1] - a[1])[0][0]
        const { terminalId } = host.startGlobalSession(projectId, {
          title: `Learn: ${branch}`,
          prompt: learningPrompt({ branch, worktreePath: worktree.path, repoPath: worktree.repoPath, digests, skipped }),
          provider,
          // Only this pass's digests and the learned worktree: never the plugin's whole data folder
          addDirs: [dir, worktree.path]
        })
        if (endedWhileStarting.has(key(projectId, terminalId))) {
          // The Learn session ended before it could be tracked: no pass, its sessions stay unlearned
          host.log.info(`[learn] Learn session ${terminalId} ended as it started; its sessions stay unlearned`)
          rmSync(dir, { recursive: true, force: true })
          return { started: false, reason: 'ended', skipped }
        }
        passes.set(k, { passId, projectId, worktreeId, terminalId, dir, sources, saved: new Map() })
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
    counted(projectId, terminalId, entryId, kind) {
      const pass = byTerminal(projectId, terminalId)
      if (!pass) return
      pass.saved.set(entryId, kind)
    },
    finish(projectId, terminalId, summary) {
      const pass = byTerminal(projectId, terminalId)
      if (!pass) throw pluginError('BAD_REQUEST', 'This session is not a running Learn session')
      store.markLearned(projectId, pass.sources.map((s) => s.sessionId))
      const c = counts(pass)
      host.log.info(`[learn] ${pass.worktreeId}: ${c.decisions} decisions, ${c.conventions} conventions — ${summary.slice(0, 200)}`)
      drop(pass)
      return { ...c, sessions: pass.sources.length }
    },
    running: (projectId) => [...passes.values()].filter((p) => p.projectId === projectId).map((p) => ({ worktreeId: p.worktreeId, terminalId: p.terminalId })),
    dispose() {
      disposed = true
      off()
      for (const p of [...passes.values()]) rmSync(p.dir, { recursive: true, force: true })
      passes.clear()
    }
  }
}
