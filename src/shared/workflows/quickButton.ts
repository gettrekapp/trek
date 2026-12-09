// src/shared/workflows/quickButton.ts — Workflows W6a: a quick button's text as a Run quick button step sends it.
// The server fills it with the desktop's own parser and builtin resolver (quickButtonTemplate.ts); a
// builtin with no value here is empty, as when a click's modal is left blank. Pure: the phone and the
// server both import src/shared.
import { fillTemplate, parseTemplate, resolveBuiltins, type TerminalContext } from '../quickButtonTemplate.ts'
import type { TerminalQuickButton } from '../types.ts'
import type { BranchData, Project } from '../model/types.ts'
import type { RunSubject, WorkflowNode } from '../model/workflows.ts'

type ButtonLists = { terminalButtons?: TerminalQuickButton[]; globalTerminalButtons?: TerminalQuickButton[] }

/** Which of the project's quick button lists a Run quick button step names its button from: the Global panel's or the worktree terminals' */
export type QuickButtonList = 'global' | 'worktree'

/**
 * The list a Run quick button step picks from, by the graph (a save, the editor): the buttons under the tab it runs
 * in. `global`: a Global tab; W7c: an open Global tab (`globalTab`) too; `step`: the tab of its `from` step, a Start agent with `where: global`, a Start agents step likewise (W7a), or a Run quick
 * button that runs in Global (following a chain of `step`s); anything else (a new worktree tab, a Start agent in the
 * run's worktree, a missing or looping `from`) is the worktree list. A run decides by the target tab itself.
 */
export function quickButtonListOf(nodes: ReadonlyArray<Pick<WorkflowNode, 'id' | 'kind' | 'config'>>, node: Pick<WorkflowNode, 'id' | 'kind' | 'config'>): QuickButtonList {
  const seen = new Set<string>()
  let n: Pick<WorkflowNode, 'id' | 'kind' | 'config'> | undefined = node
  while (n && !seen.has(n.id)) {
    seen.add(n.id)
    const c: Record<string, unknown> = n.config ?? {}
    // W7a: every agent of a Start agents step runs where the step says
    if (n.kind === 'action.startAgent' || n.kind === 'action.startAgents') return c.where === 'global' ? 'global' : 'worktree'
    if (n.kind !== 'action.quickButton' || c.where !== 'step') return n.kind === 'action.quickButton' && (c.where === 'global' || c.where === 'globalTab') ? 'global' : 'worktree'
    const from = c.from
    n = typeof from === 'string' ? nodes.find((x) => x.id === from) : undefined
  }
  return 'worktree'
}

/** The project's button `id` in the list `list` */
export function quickButtonOf(settings: ButtonLists, list: QuickButtonList, id: string): TerminalQuickButton | undefined {
  return (list === 'global' ? settings.globalTerminalButtons : settings.terminalButtons)?.find((b) => b.id === id)
}

export interface QuickButtonFill {
  project: Pick<Project, 'name' | 'settings' | 'repositories'>
  text: string
  /** {INPUT} name → its rendered template */
  inputs: Record<string, string>
  subject: RunSubject | null
  /**
   * The tab the text goes to, when it exists already (where: 'step'): its Trek terminal id, title, and agent session id.
   * `inWorktree`: it is a tab of the subject's worktree, so the [worktree_*] tab builtins describe it too (a Global tab's leave them empty)
   */
  session: { id: string; title: string; agentSessionId?: string; inWorktree?: boolean } | null
  /** Agent label, e.g. "Claude" */
  agent: string
  /** A ticket's link through the project's trackers, or null */
  ticketUrl(ticketId: string): string | null
  now: Date
}

/** One field of every branch's data, by branch: the renderer's `branchTags`/`branchTickets`/… shape */
function byBranch<K extends 'tag' | 'customTags' | 'ticket' | 'pr' | 'note'>(
  data: Record<string, BranchData>,
  key: K
): Record<string, NonNullable<BranchData[K]>> {
  const out: Record<string, NonNullable<BranchData[K]>> = {}
  for (const [branch, d] of Object.entries(data)) {
    const value = d[key]
    if (value !== undefined && value !== null) out[branch] = value as NonNullable<BranchData[K]>
  }
  return out
}

/** 2c-2a: [repo_path] for a worktree: a worker row's clone path on that worker, else the repository's own */
export function repoPathFor(repo: { path: string }, worktree: { server?: unknown; serverRepoPath?: string } | undefined): string {
  return worktree?.server && worktree.serverRepoPath ? worktree.serverRepoPath : repo.path
}

/** 2c-2a: text a step sends into a Global tab (on home) about a worker's worktree says whose paths it has */
export function globalTabText(text: string, worktree: { server?: { name: string } } | undefined): string {
  return worktree?.server ? `(paths are on ${worktree.server.name})\n${text}` : text
}

export function quickButtonText(f: QuickButtonFill): string {
  const subject = f.subject
  const repo = subject ? f.project.repositories.find((r) => r.id === subject.repositoryId) : undefined
  const worktree = subject ? repo?.worktrees.find((w) => w.id === subject.worktreeId) : undefined
  const branch = worktree?.branch
  const data = repo?.branchData ?? {}
  const terminal: TerminalContext = f.session
    ? { id: f.session.id, title: f.session.title, sessionId: f.session.agentSessionId ?? '' }
    : { id: '', title: '', sessionId: '' }
  const builtins = resolveBuiltins({
    project: { name: f.project.name, worktreeTags: f.project.settings.worktreeTags, customTags: f.project.settings.customTags },
    ticketUrl: f.ticketUrl,
    ...(repo
      ? {
          repo: {
            name: repo.name,
            path: repoPathFor(repo, worktree),
            branchTags: byBranch(data, 'tag'),
            branchCustomTags: byBranch(data, 'customTags'),
            branchTickets: byBranch(data, 'ticket'),
            branchPullRequests: byBranch(data, 'pr'),
            branchNotes: byBranch(data, 'note')
          }
        }
      : {}),
    ...(worktree ? { worktree: { id: worktree.id, name: worktree.name, path: worktree.path } } : {}),
    ...(branch ? { branch } : {}),
    terminal,
    ...(f.session?.inWorktree ? { worktreeTerminal: terminal } : {}),
    agent: f.agent,
    now: f.now
  })
  return fillTemplate(parseTemplate(f.text), f.inputs, builtins)
}
