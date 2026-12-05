// src/shared/workflows/quickButton.ts — Workflows W6a: a quick button's text as a Run quick button step sends it.
// The server fills it with the desktop's own parser and builtin resolver (quickButtonTemplate.ts); a
// builtin with no value here is empty, as when a click's modal is left blank. Pure: the phone and the
// server both import src/shared.
import { fillTemplate, parseTemplate, resolveBuiltins, type TerminalContext } from '../quickButtonTemplate.ts'
import type { TerminalQuickButton } from '../types.ts'
import type { BranchData, Project } from '../model/types.ts'
import type { QuickButtonWhere, RunSubject } from '../model/workflows.ts'

type ButtonLists = { terminalButtons?: TerminalQuickButton[]; globalTerminalButtons?: TerminalQuickButton[] }

/** The project's button for a step: a Global step's from the Global buttons, the others' from the worktree buttons */
export function quickButtonOf(settings: ButtonLists, where: QuickButtonWhere, id: string): TerminalQuickButton | undefined {
  const list = where === 'global' ? settings.globalTerminalButtons : settings.terminalButtons
  return list?.find((b) => b.id === id)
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
            path: repo.path,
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
