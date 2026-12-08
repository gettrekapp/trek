// What plugins may know and do about sessions (learn plugin): a worktree's agent sessions (live from the
// project, ended from the history), a session's transcript through the agent providers, and starting a
// Global session. The SessionManager and agents are made after the plugin registry, so they are getters.
import type { AgentProvider } from '../../../src/shared/plugins/agents.ts'
import { pluginError, type PluginTranscript, type PluginWorktreeSession } from '../../../src/shared/plugins/server.ts'
import { HISTORY_PAGE_SIZE } from '../../../src/shared/model/history.ts'
import type { Project } from '../../../src/shared/model/types'
import { findWorktree } from '../sessions/locate.ts'
import type { HistoryStore } from '../history/store.ts'

export interface SessionAccessDeps {
  projects: { require(projectId: string): Project }
  history: Pick<HistoryStore, 'feed'> | undefined
  sessions: () =>
    | {
        start(p: Record<string, unknown>, options?: { addDirs?: string[] }): { sessionId: string }
        /** The agent a new Global session would run (SessionManager.agentFor) */
        agentFor(projectId: string, global: boolean): { provider: string }
      }
    | undefined
  providers: () => readonly Pick<AgentProvider, 'id' | 'transcript' | 'capabilities'>[]
  /** Whether the agent is on in the project (AgentRegistry.isOn); absent: none is */
  agentOn?: (projectId: string, id: string) => boolean
  /** recordSessionStarted for the history, as Trek (server.ts binds it); left out in tests */
  recordStarted?: (terminalId: string, projectId: string) => void
}

export interface SessionAccess {
  worktreeSessions(projectId: string, worktreeId: string): PluginWorktreeSession[]
  agentTranscript(provider: string | null, cwd: string, agentSessionId: string): Promise<PluginTranscript | null>
  startGlobalSession(projectId: string, p: GlobalSessionStart): { terminalId: string }
}

export interface GlobalSessionStart {
  title: string
  prompt: string
  /** The agent to run, when it has MCP and is on; else the default Global agent if it has MCP */
  provider?: string
  /** More folders the agent may read (server-given, never a client's) */
  addDirs?: string[]
}

/** How many history pages of a branch's sessions are read at most (HISTORY_PAGE_SIZE events each) */
const MAX_PAGES = 20

export function createSessionAccess(deps: SessionAccessDeps): SessionAccess {
  return {
    worktreeSessions(projectId, worktreeId) {
      const { repo, worktree } = findWorktree(deps.projects.require(projectId), worktreeId)
      // Per id: `at` from its oldest session.started, `name` from its newest (a restart records another)
      const started = new Map<string, { at: string; name: string }>()
      if (deps.history && worktree.branch) {
        let before: string | undefined
        for (let i = 0; i < MAX_PAGES; i++) {
          const page = deps.history.feed(projectId, { types: ['session'], repoId: repo.id, branch: worktree.branch, before, limit: HISTORY_PAGE_SIZE })
          for (const e of page.events) {
            if (e.kind !== 'session.started' || !e.subject) continue
            // Newest first: the first seen gives the name, each later (older) one moves `at` back
            const seen = started.get(e.subject.id)
            const iso = new Date(e.at).toISOString()
            if (seen) seen.at = iso
            else started.set(e.subject.id, { at: iso, name: e.subject.name })
          }
          if (!page.more || page.events.length === 0) break
          before = page.events[page.events.length - 1].id
        }
      }
      const out: PluginWorktreeSession[] = worktree.sessions.map((s) => ({
        terminalId: s.id,
        agentSessionId: s.agentSessionId ?? null,
        provider: s.llm.provider,
        title: s.title || s.id,
        startedAt: started.get(s.id)?.at ?? null,
        live: true
      }))
      // Newest first; a live session without a recorded start goes last (stable among those)
      out.sort((a, b) => (a.startedAt === null ? (b.startedAt === null ? 0 : 1) : b.startedAt === null ? -1 : b.startedAt.localeCompare(a.startedAt)))
      const live = new Set(out.map((s) => s.terminalId))
      const ended = [...started.entries()]
        .filter(([id]) => !live.has(id))
        .map(([id, v]) => ({ terminalId: id, agentSessionId: null, provider: null, title: v.name, startedAt: v.at, live: false }))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      return [...out, ...ended]
    },

    async agentTranscript(provider, cwd, agentSessionId) {
      const all = deps.providers()
      const order = provider ? all.filter((p) => p.id === provider) : all
      for (const p of order) {
        if (!p.transcript) continue
        let file: string | null = null
        try {
          file = await p.transcript.file(cwd, agentSessionId)
        } catch {
          file = null
        }
        if (file) return { provider: p.id, file, digest: p.transcript.digest }
      }
      return null
    },

    startGlobalSession(projectId, p) {
      const sessions = deps.sessions()
      if (!sessions) throw pluginError('NOT_CONFIGURED', 'This server runs no sessions')
      const withMcp = (id: string | undefined): boolean => {
        const agent = id === undefined ? undefined : deps.providers().find((a) => a.id === id)
        return !!agent?.capabilities.mcp && (deps.agentOn?.(projectId, agent.id) ?? false)
      }
      // The session needs Trek's MCP tools: the asked agent, else the default Global agent, only with them
      const fallback = sessions.agentFor(projectId, true).provider
      let llm: { provider: string } | undefined
      if (p.provider !== undefined && p.provider !== fallback && withMcp(p.provider)) llm = { provider: p.provider }
      else if (!withMcp(fallback)) {
        throw pluginError('TOOL_ERROR', `No agent with Trek's MCP tools is on in this project${p.provider ? ` (${p.provider} is not usable)` : ''}: turn one on, or set a Global agent that has them`)
      }
      const { sessionId } = sessions.start(
        { projectId, worktreeId: null, title: p.title, initialMessage: p.prompt, cols: 120, rows: 32, ...(llm ? { llm } : {}) },
        { addDirs: [...(p.addDirs ?? [])] }
      )
      deps.recordStarted?.(sessionId, projectId)
      return { terminalId: sessionId }
    }
  }
}
