import { useEffect, useRef, useState } from 'react'
import {
  branchCustomTags,
  branchTag,
  dormantSessions,
  GLOBAL_WORKTREE_ID,
  instanceForInfo,
  repoOfInfo,
  repoWorktrees,
  useAppStore,
  worktreeStatus
} from '../store'
import { useTicketViews } from '../plugins/useTickets'
import { usePrProviders } from '../plugins/usePrProviders'
import { prLabel } from '../../../shared/plugins/pullRequests.ts'
import { isMainOn, mainTagText } from '../../../shared/workerRows.ts'
import { NotificationsMenu } from './NotificationsMenu'
import { toggleSidebar } from '../sidebarToggle'
import { PluginSlot } from '../plugins/PluginHost'
import { PluginWorktreeSlot, usePluginMenuItems, useSlotEntries } from '../plugins/WorktreeSlots'
import type { PluginWorktree } from '../../../shared/plugins/client.ts'
import { pluginWorktreeOf } from '../plugins/projectView'
import { usePluginTabsOf } from '../plugins/pluginTabs'
import { menuItems } from '../plugins/slots'
import { removalBlock } from '../repoRemoval'
import { getBackend } from '../backend'
import { useFeatures } from '../useFeatures'
import { openTaskCount } from '../tasks'
import { missedRows } from '../automations'
import { runFlags } from '../automationConsole'
import {
  ATTENTION_GROUP_LABELS,
  attentionGroup,
  cardAnchor,
  gitWords,
  compareLabels,
  groupByAttention,
  isUnloaded,
  parseSidebarView,
  rowGit,
  rowMatchesQuery,
  rowReason,
  rowWorkflowDecisions,
  rowWorkflowRuns,
  sessionLine,
  sidebarViewChanged,
  type DotKind,
  type SidebarView
} from '../sidebarRow'
import { WorktreeHoverCard, type HoverCardProps } from './WorktreeHoverCard'
import { useWorktreeWorkflowRun } from './useWorktreeWorkflowRun'
import { canRunWorkflowsOn, workflowsForWorktree } from '../workflows'
import { offlineWorkerIds, rowServer, sessionReachable, shownStatus } from '../v2/workers'
import { sameWorktree, worktreeKey } from '../../../shared/types'
import {
  UNTAGGED,
  cleanTagFilter,
  cycledTagFilter,
  matchesTagFilter,
  tagFilterLabel,
  tagFilterMode,
  type TagFilter
} from '../../../shared/tagFilter.ts'
import type { GitWorktreeInfo, Repository, TerminalStatus } from '../../../shared/types'

interface Props {
  worktrees: GitWorktreeInfo[]
  /** Opens the Add Worktree dialog for a repository */
  onAdd: (repoId: string) => void
}

/** "feature/dispatch/foo" → dim "feature/dispatch/" + bold "foo". */
export function splitBranch(label: string): { prefix: string; name: string } {
  const segments = label.split('/')
  const name = segments.pop() ?? label
  return { prefix: segments.length ? segments.join('/') + '/' : '', name }
}

export function branchLabel(info: GitWorktreeInfo): string {
  return info.branch ?? (info.head ? `${info.head.slice(0, 8)} (detached)` : info.path)
}

/** The Sort menu's choices, kept per window (as the Global panel's height is). */
const VIEW_KEY = 'trek.sidebar.view'

function storedView(): SidebarView {
  try {
    return parseSidebarView(localStorage.getItem(VIEW_KEY))
  } catch {
    return parseSidebarView(null)
  }
}

const DOT_TITLES: Record<DotKind, string> = {
  none: 'No session',
  dormant: 'Saved sessions — this worktree is unloaded',
  idle: 'Session idle',
  running: 'Agent is working',
  attention: 'Agent needs your attention',
  done: 'Agent finished',
  exited: 'Session exited'
}

function dotKind(
  aggregate: TerminalStatus | null,
  hasTerminals: boolean,
  hasDormant: boolean
): DotKind {
  if (!hasTerminals) return hasDormant ? 'dormant' : 'none'
  switch (aggregate) {
    case 'attention':
      return 'attention'
    case 'working':
      return 'running'
    case 'done':
      return 'done'
    case 'exited':
      return 'exited'
    default:
      return 'idle'
  }
}

/** A watched pull request's notice (5c-1), beside the row's status dot (which still shows its sessions). */
function PrNoticeFlag({ title }: { title: string }): React.JSX.Element {
  return (
    <span className="wt-pr-flag" title={title}>
      PR
    </span>
  )
}

/** The footer rows' icons: one line weight and one column, in the row's own colour. */
function NavIcon({ name }: { name: 'add' | 'notes' | 'tasks' | 'history' | 'workflows' | 'automations' | 'settings' }): React.JSX.Element {
  return (
    <svg className="sidebar-nav-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === 'add' && <path d="M8 3v10M3 8h10" />}
      {name === 'notes' && <path d="M4 2.5h8v11H4zM6.2 5.8h3.6M6.2 8h3.6M6.2 10.2h2" />}
      {name === 'tasks' && (
        <>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
          <path d="M5.2 8.2l2 2 3.8-4.2" />
        </>
      )}
      {name === 'history' && (
        <>
          {/* A clock turned back: the Automations clock's face with a rewind arrow */}
          <path d="M2.7 8a5.3 5.3 0 1 0 1.6-3.8" />
          <path d="M2.4 2.6v2.6H5" />
          <path d="M8 5.2v3l1.9 1.2" />
        </>
      )}
      {name === 'workflows' && (
        <>
          {/* A trail that forks at a junction, a marker at each end */}
          <path d="M8 14.2V9.6" />
          <path d="M8 9.6C8 7.4 4.6 7 4.6 4.2" />
          <path d="M8 9.6C8 7.4 11.4 7 11.4 4.2" />
          <circle cx="4.6" cy="2.9" r="1.2" />
          <circle cx="11.4" cy="2.9" r="1.2" />
        </>
      )}
      {name === 'automations' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3.2l2 1.3" />
        </>
      )}
      {name === 'settings' && (
        <>
          <circle cx="8" cy="8" r="2" />
          <path d="M8 1.8v1.9M8 12.3v1.9M1.8 8h1.9M12.3 8h1.9M3.6 3.6l1.35 1.35M11.05 11.05l1.35 1.35M3.6 12.4l1.35-1.35M11.05 4.95l1.35-1.35" />
        </>
      )}
    </svg>
  )
}

export function Sidebar({ worktrees, onAdd }: Props): React.JSX.Element {
  const project = useAppStore((s) => s.project)!
  const ticketViewOf = useTicketViews()
  const prProviders = usePrProviders()
  /** A PR chip's label: its provider's ('#12'), else the generic one. */
  const pullRequestLabel = (url: string): string => prLabel(prProviders, url)
  const selected = useAppStore((s) => s.selected)
  const selectWorktree = useAppStore((s) => s.selectWorktree)
  const terminals = useAppStore((s) => s.terminals)
  const terminalOrder = useAppStore((s) => s.terminalOrder)
  const decisions = useAppStore((s) => s.decisions)
  const loadedWorktrees = useAppStore((s) => s.loadedWorktrees)
  const features = useFeatures()
  // The plugins' badges and hover rows (plugins E3): a row's second line and its card make room for them.
  const badgeSlots = useSlotEntries('sidebarBadge').length > 0
  const hoverSlots = useSlotEntries('hoverRow').length > 0
  // The plugins that add entries to a row's right-click menu (learn plugin): the menu opens for them without workflows too.
  const menuPlugins = useSlotEntries('worktreeMenu')
  const asPluginWorktree = (info: GitWorktreeInfo) => pluginWorktreeOf(info, (path) => getBackend().plugins.worktreeId(path))
  // A row's plugin tabs (shell terminals): a worktree whose only ptys are shells can be unloaded too
  const pluginTabsOf = usePluginTabsOf()
  const hasPluginTabs = (info: GitWorktreeInfo): boolean => !info.worker && pluginTabsOf(getBackend().plugins.worktreeId(info.path)).length > 0
  const projectPage = useAppStore((s) => s.projectPage)
  const toggleProjectPage = useAppStore((s) => s.toggleProjectPage)
  const automationCount = project.automations?.length ?? 0
  const workflowCount = project.workflows?.length ?? 0
  // Project.workflowRuns lists only the runs queued, running or waiting
  const workflowRunGoing = (project.workflowRuns?.length ?? 0) > 0
  // Runs waiting on the user's answer (W2b): a count on the Workflows row, a flag on each subject
  // worktree's row. An older server sends no pendingDecisions, so neither shows.
  const pendingDecisions = project.pendingDecisions
  const pendingCount = pendingDecisions?.length ?? 0
  // The Tasks page: the server has it, and the project has not switched it off.
  const tasksOn = features.tasks && project.tasksEnabled !== false
  const openTasks = openTaskCount(project.tasks)
  const noteCount = project.repositories.reduce((n, r) => n + Object.keys(r.branchNotes ?? {}).length, 0)
  const missedCount = missedRows(project.automations).length
  // A run console waiting on the user: the Automations row says so (the Global drawer no longer shows run tabs).
  const runDecisions = useAppStore((s) => runFlags(s.terminals, s.decisions).decisions)
  const runAttention = useAppStore((s) => runFlags(s.terminals, s.decisions).attention)
  // The window's connection is down: its commands are disabled until it is back.
  const offline = useAppStore((s) => s.serverOffline)
  const [filter, setFilter] = useState('')
  // Included and excluded tag ids (or 'untagged'), shared/tagFilter.ts. Empty = all.
  const [tagFilterValue, setTagFilter] = useState<TagFilter>([])
  const [tagFilterOpen, setTagFilterOpen] = useState(false)
  // How the list is ordered and how dense its rows are (the Sort menu).
  const [view, setViewState] = useState<SidebarView>(storedView)
  const [sortOpen, setSortOpen] = useState(false)
  const setView = (patch: Partial<SidebarView>): void => {
    const next = { ...view, ...patch }
    setViewState(next)
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(next))
    } catch {
      // No storage (a locked-down browser): the choice lasts for this window only.
    }
  }
  const setWorktreeOrder = useAppStore((s) => s.setWorktreeOrder)
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null)
  // Collapsed repository sections. Runtime only, so a reopened project starts expanded.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [repoMenuId, setRepoMenuId] = useState<string | null>(null)
  // A worktree row's right-click menu, at the cursor; `open`: its "Run workflow ▸" folded open.
  const [rowMenu, setRowMenu] = useState<{ info: GitWorktreeInfo; x: number; y: number; open: boolean } | null>(null)
  const { pick: pickWorkflow, dialog: runDialog } = useWorktreeWorkflowRun()
  // A server window lost its link: a repository's or row's menu could only fail now.
  useEffect(() => {
    if (!offline) return
    setRepoMenuId(null)
    setRowMenu(null)
  }, [offline])
  const rowMenuShown = rowMenu !== null
  useEffect(() => {
    if (!rowMenuShown) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setRowMenu(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [rowMenuShown])
  // Rows only reorder within their own repository's section.
  const [dragRepoId, setDragRepoId] = useState<string | undefined>(undefined)

  const query = filter.trim().toLowerCase()
  const tags = project.worktreeTags ?? []
  const customTags = project.customTags ?? []
  // Filters on since-deleted tags are dropped.
  const tagFilter = cleanTagFilter(tagFilterValue, [...tags, ...customTags])
  const filterLabel = tagFilterLabel(tagFilter, [...tags, ...customTags])
  const tagOf = (w: GitWorktreeInfo): string | undefined =>
    branchTag(project, repoOfInfo(project, w), w.branch)?.id
  const rank = new Map((project.worktreeOrder ?? []).map((key, i) => [key, i]))
  const ordered = [...worktrees].sort(
    (a, b) =>
      (rank.get(worktreeKey(a)) ?? Infinity) - (rank.get(worktreeKey(b)) ?? Infinity)
  )
  // The order rows are shown in; drags always work on the manual order above.
  const shown =
    view.sort === 'alphabetical'
      ? [...ordered].sort((a, b) => compareLabels(branchLabel(a), branchLabel(b)))
      : ordered
  // Rows a search matched that the tag filter would hide (shown greyed out).
  const tagHidden = new Set<string>()
  const rows = shown
    .filter((w) => {
      if (!query) return true
      const repo = repoOfInfo(project, w)
      const ticket = w.branch ? repo.branchTickets?.[w.branch] : undefined
      const ticketInfo = ticket ? ticketViewOf(ticket) : undefined
      const pullRequest = w.branch ? repo.branchPullRequests?.[w.branch] : undefined
      // The chips are searchable too: a PR number ("9166") or a ticket key finds its row.
      return rowMatchesQuery(query, [
        branchLabel(w),
        w.path,
        repo.name,
        ticket,
        ticketInfo?.label,
        ticketInfo?.info?.title,
        pullRequest,
        pullRequest ? pullRequestLabel(pullRequest) : undefined
      ])
    })
    .filter((w) => {
      if (tagFilter.length === 0) return true
      const custom = (w.branch && repoOfInfo(project, w).branchCustomTags?.[w.branch]) || []
      if (matchesTagFilter(tagFilter, tagOf(w), custom)) return true
      // A search still finds a row the tag filter hides: it shows greyed out, and still selects.
      if (!query) return false
      tagHidden.add(worktreeKey(w))
      return true
    })

  // A click cycles a tag: not picked → included (✓) → excluded (✕) → not picked. A custom tag
  // (excludeOnly) only toggles not picked ↔ excluded.
  const cycleTagFilter = (id: string, excludeOnly: boolean): void => setTagFilter(cycledTagFilter(tagFilter, id, excludeOnly))
  const tagFilterItem = (id: string, label: React.ReactNode, excludeOnly = false): React.JSX.Element => {
    const mode = tagFilterMode(tagFilter, id)
    return (
      <div
        key={id}
        className={`tag-menu-item ${mode ? 'active' : ''} ${mode === 'exclude' ? 'excluded' : ''}`}
        title={
          mode === 'include'
            ? 'Included — click to exclude'
            : mode === 'exclude'
              ? 'Excluded — click to clear'
              : excludeOnly
                ? 'Click to exclude'
                : 'Click to include; click again to exclude'
        }
        onClick={() => cycleTagFilter(id, excludeOnly)}
      >
        {label}
        {mode === 'include' && <span className="tag-check">✓</span>}
        {mode === 'exclude' && <span className="tag-check tag-excluded">✕</span>}
      </div>
    )
  }

  // The hover card: shown beside a row once the pointer has rested on it, and at once when
  // moving on from a row whose card was just up. A press, a drag or a scroll puts it away.
  const [hover, setHover] = useState<{ key: string; rect: { top: number; bottom: number; right: number } } | null>(null)
  const hoverTimer = useRef<number | undefined>(undefined)
  const cardHiddenAt = useRef(0)
  const hideCard = (): void => {
    window.clearTimeout(hoverTimer.current)
    setHover((shown) => {
      if (shown) cardHiddenAt.current = Date.now()
      return null
    })
  }
  const showCardSoon = (key: string, row: HTMLElement): void => {
    window.clearTimeout(hoverTimer.current)
    const delay = Date.now() - cardHiddenAt.current < 300 ? 80 : 450
    hoverTimer.current = window.setTimeout(() => {
      if (!row.isConnected) return
      const { top, bottom, right } = row.getBoundingClientRect()
      setHover({ key, rect: { top, bottom, right } })
    }, delay)
  }
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  const endDrag = (): void => {
    setDragKey(null)
    setDropTarget(null)
    setDragRepoId(undefined)
  }

  const dropOn = (targetKey: string, after: boolean): void => {
    // A drag that started before the link dropped ends without a reorder.
    if (!dragKey || dragKey === targetKey || offline) return endDrag()
    const keys = ordered.map(worktreeKey).filter((k) => k !== dragKey)
    const at = keys.indexOf(targetKey) + (after ? 1 : 0)
    keys.splice(at, 0, dragKey)
    // Rows of an unreadable repository aren't live, but their order must survive.
    const live = new Set(ordered.map(worktreeKey))
    setWorktreeOrder([...keys, ...(project.worktreeOrder ?? []).filter((k) => !live.has(k))])
    endDrag()
  }

  // Not one whose worker server is offline: it keeps its status, but can't be reached.
  const runningSessions = Object.values(terminals).filter(
    (t) => sessionReachable(t, false) && t.worktreeId !== GLOBAL_WORKTREE_ID
  ).length
  // Only worktrees that actually hold terminals are worth offering to unload, and not one on an
  // offline worker server (home can't reach it; Unload all leaves it out too).
  const workerDownIds = offlineWorkerIds(worktrees, (info) => instanceForInfo(project, info)?.id)
  const loadedCount = Object.keys(loadedWorktrees).filter(
    (id) => (terminalOrder[id]?.length ?? 0) > 0 && !workerDownIds.has(id)
  ).length

  /** Everything a row — and its hover card — derives from a worktree. */
  const rowModel = (info: GitWorktreeInfo) => {
    const repo = repoOfInfo(project, info)
    const instance = instanceForInfo(project, info)
    const order = instance ? terminalOrder[instance.id] : undefined
    const loaded = !!instance && !!loadedWorktrees[instance.id]
    const rowDecisions = (order ?? []).flatMap((id) => decisions[id] ?? [])
    // Sessions saved for an unloaded worktree — what loading it resumes.
    const dormant = instance ? dormantSessions({ project, loadedWorktrees }, instance.id) : []
    const dot = dotKind(
      worktreeStatus(terminals, order),
      !!order && order.length > 0,
      dormant.length > 0
    )
    const { prefix, name } = splitBranch(branchLabel(info))
    const git = rowGit(info)
    const tag = branchTag(project, repo, info.branch)
    const rowCustomTags = branchCustomTags(project, repo, info.branch)
    const ticket = info.branch ? repo.branchTickets?.[info.branch] : undefined
    const ticketInfo = ticket ? ticketViewOf(ticket) : undefined
    const pullRequest = info.branch
      ? repo.branchPullRequests?.[info.branch]
      : undefined
    // A watched PR's report (5c-1) flags the row until it is dismissed.
    const prNotice = repo.worktreePrNotices?.[info.worktreeId]
    // A project page is open over the detail: its row is the one highlighted.
    const isSelected =
      !projectPage &&
      ((selected && sameWorktree(info, selected)) ||
        (isMainOn(info) && selected?.path === repo.path))
    // A worktree git no longer lists on the server: it can only be deleted (Notes for 3c-2 #9).
    const missing = !!info.prunable
    // Worker servers: the server badge on a worker's row (null on home's own rows)
    const server = rowServer(info)
    // What takes over the second line: the row says why it wants the user, not that it does.
    // Only look the row's server id up when some run waits at all
    const rowWorkflow = pendingCount > 0 ? rowWorkflowDecisions(pendingDecisions, getBackend().plugins.worktreeId(info.path)) : []
    const reason = rowReason({
      missing,
      questions: rowDecisions.map((d) => d.question),
      workflowDecisions: rowWorkflow,
      prNotice,
      prLabel: pullRequest ? pullRequestLabel(pullRequest) : undefined
    })
    // Bold until looked at: an agent finished or is waiting, or the row has a decision (an agent's or a workflow's) or notice.
    const unseen =
      dot === 'done' || dot === 'attention' || reason?.kind === 'decision' || reason?.kind === 'workflow' || reason?.kind === 'notice'
    return {
      repo, instance, order, loaded, rowDecisions, rowWorkflow, dormant, dot, name, prefix, git, tag, rowCustomTags,
      ticket, ticketInfo, pullRequest, prNotice, isSelected, missing, reason, unseen, server
    }
  }

  const renderRow = (info: GitWorktreeInfo): React.JSX.Element => {
    const {
      instance, order, loaded, dormant, dot, name, git, tag, rowCustomTags, ticket, ticketInfo,
      pullRequest, isSelected, missing, reason, unseen, rowWorkflow, server
    } = rowModel(info)
    const key = worktreeKey(info)
    const dropClass =
      dropTarget?.key === key && dragKey !== key
        ? dropTarget.after
          ? 'drop-after'
          : 'drop-before'
        : ''
    return (
      <div
        key={key}
        className={`wt-row ${isSelected ? 'selected' : ''} ${unseen ? 'unseen' : ''} ${dot === 'dormant' ? 'dormant' : ''} ${missing ? 'missing' : ''} ${server?.offline ? 'worker-offline' : ''} ${view.compact ? 'compact' : ''} ${tagHidden.has(key) ? 'tag-hidden' : ''} ${dragKey === key ? 'dragging' : ''} ${dropClass}`}
        // Attention first is a view of the list, not an order: rows only drag in the manual order.
        draggable={!offline && view.sort === 'manual'}
        onMouseEnter={(e) => showCardSoon(key, e.currentTarget)}
        onMouseLeave={hideCard}
        onMouseDown={hideCard}
        onDragStart={(e) => {
          hideCard()
          e.dataTransfer.effectAllowed = 'move'
          setDragKey(key)
          setDragRepoId(info.repoId)
        }}
        onDragOver={(e) => {
          if (!dragKey || dragRepoId !== info.repoId) return
          e.preventDefault()
          const rect = e.currentTarget.getBoundingClientRect()
          const after = e.clientY > rect.top + rect.height / 2
          if (dropTarget?.key !== key || dropTarget.after !== after) {
            setDropTarget({ key, after })
          }
        }}
        onDrop={(e) => {
          e.preventDefault()
          dropOn(key, dropTarget?.key === key ? dropTarget.after : false)
        }}
        onDragEnd={endDrag}
        onClick={() => selectWorktree({ path: info.path }, instance?.id)}
        // Right-click: run a workflow on it, or a plugin's entries (a worktree with no branch, or one git no longer lists,
        // has nothing to run). 2c-1: a worker's row offers Run workflow only (plugins can't act on a worker's worktrees yet)
        onContextMenu={(e) => {
          const workflowsHere = canRunWorkflowsOn(info, missing, features)
          if (info.worker ? !workflowsHere : !info.branch || missing) return
          // Without workflows, only a plugin's entries fill the menu: no entries, no (empty) menu.
          if (!workflowsHere && menuItems(menuPlugins, asPluginWorktree(info), () => {}).length === 0) return
          e.preventDefault()
          hideCard()
          setRowMenu({ info, x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 160), open: false })
        }}
      >
        {dot === 'attention' ? (
          <span className="wt-attn" title={DOT_TITLES.attention}>
            !
          </span>
        ) : (
          <span className={`wt-dot ${dot}`} title={DOT_TITLES[dot]} />
        )}
        <div className="wt-main">
          <div className="wt-branch">
            <span className="wt-branch-label">
              <span className="wt-name">{name}</span>
            </span>
            {mainTagText(info) && <span className="primary-tag">{mainTagText(info)}</span>}
            {server && (
              <span className={`wt-server${server.offline ? ' offline' : ''}`} title={server.title}>
                ⛰ {server.name}
              </span>
            )}
            {/* A compact row has no second line, so its PR number moves up beside the git marks */}
            {view.compact && !reason && pullRequest && <span className="wt-compact-pr">{pullRequestLabel(pullRequest)}</span>}
            {git && (
              <span className={`wt-git ${git.dirty ? 'dirty' : ''}`}>
                {git.dirty && <span className="wt-dirty-dot" title="Uncommitted changes" />}
                {git.counts}
              </span>
            )}
            {/* Unload shows on hover or focus, in place of the git marks; Load stays, as the saved-session count */}
            {instance && loaded && ((order?.length ?? 0) > 0 || hasPluginTabs(info)) && (
              <button
                className="wt-power loaded"
                title={server?.offline ? `Worker server ${server.name} is offline` : "Unload — end this worktree's sessions (they stay saved)"}
                disabled={offline || server?.offline}
                onClick={(e) => {
                  e.stopPropagation()
                  void getBackend().worktrees.unload(instance.id)
                }}
              >
                Unload
              </button>
            )}
            {instance && dormant.length > 0 && !missing && (
              <button
                className="wt-power dormant"
                title={server?.offline ? `Worker server ${server.name} is offline` : `Load ${dormant.length} saved session${dormant.length === 1 ? '' : 's'}`}
                disabled={offline || server?.offline}
                onClick={(e) => {
                  e.stopPropagation()
                  void getBackend().worktrees.load(instance.id)
                }}
              >
                ▸{dormant.length}
              </button>
            )}
          </div>
          {reason ? (
            <div className={`wt-meta wt-reason ${reason.kind}`}>
              {reason.kind === 'workflow' && rowWorkflow[0] ? (
                <button
                  type="button"
                  className="wt-workflow-decision"
                  title={`${reason.title}\nClick to open the run`}
                  onClick={(e) => {
                    // The flag opens the oldest waiting run; the rest of the row still selects the worktree
                    e.stopPropagation()
                    useAppStore.getState().showWorkflow(rowWorkflow[0].workflowId, rowWorkflow[0].runId)
                  }}
                >
                  {reason.text}
                </button>
              ) : (
                <span
                  className={reason.kind === 'notice' ? 'wt-pr-flag' : reason.kind === 'missing' ? 'mini-chip wt-missing' : 'wt-decision'}
                  title={reason.title}
                >
                  {reason.text}
                </span>
              )}
            </div>
          ) : (
            !view.compact &&
            (tag || rowCustomTags.length > 0 || ticket || pullRequest || badgeSlots) && (
              <div className="wt-meta">
                {tag && (
                  <span className="mini-chip" style={{ color: tag.color }}>
                    {tag.name}
                  </span>
                )}
                {rowCustomTags.length > 0 && (
                  <span className="wt-tag-squares">
                    {rowCustomTags.map((t) => (
                      <span key={t.id} className="mini-chip wt-tag-square" style={{ background: t.color }} title={t.name} />
                    ))}
                  </span>
                )}
                {ticket && ticketInfo && (
                  <span
                    className="mini-chip ticket"
                    title={
                      ticketInfo.info
                        ? `${ticketInfo.label} · ${ticketInfo.info.status} — ${ticketInfo.info.title}`
                        : undefined
                    }
                  >
                    {ticketInfo.label}
                  </span>
                )}
                {pullRequest && <span className="mini-chip pr">{pullRequestLabel(pullRequest)}</span>}
                {/* Not on a worker server's row: the plugins act on this machine or home's */}
                {badgeSlots && !info.worker && <PluginWorktreeSlot name="sidebarBadge" worktree={asPluginWorktree(info)} />}
              </div>
            )
          )}
        </div>
      </div>
    )
  }

  const cardProps = (info: GitWorktreeInfo, rect: { top: number; bottom: number; right: number }): HoverCardProps => {
    const m = rowModel(info)
    const watching = !!m.pullRequest && !!info.branch && !!m.repo.branchPrWatches?.[info.branch]
    return {
      anchor: cardAnchor(rect, window.innerHeight),
      prefix: m.prefix,
      name: m.name,
      path: info.path,
      mainTag: mainTagText(info),
      missing: m.missing,
      server: m.server?.title,
      tags: [...(m.tag ? [m.tag] : []), ...m.rowCustomTags],
      ticket:
        m.ticket && m.ticketInfo
          ? {
              label: m.ticketInfo.label,
              status: m.ticketInfo.info?.status,
              statusColor: m.ticketInfo.info?.statusColor,
              title: m.ticketInfo.info?.title
            }
          : undefined,
      pullRequest: m.pullRequest
        ? {
            label: pullRequestLabel(m.pullRequest),
            watch: watching ? (features.prWatch ? 'watching' : 'paused') : undefined,
            notice: m.prNotice
          }
        : undefined,
      git: gitWords(info),
      worktree: asPluginWorktree(info),
      pluginRows: hoverSlots && !info.worker,
      questions: m.rowDecisions.map((d) => d.question).filter((q): q is string => !!q),
      workflowRuns: features.workflows ? rowWorkflowRuns(project.workflowRuns, project.workflows, getBackend().plugins.worktreeId(info.path)) : [],
      sessions: [
        ...(m.order ?? []).flatMap((id) => {
          const meta = terminals[id]
          return meta ? [{ key: id, title: meta.title, ...sessionLine(shownStatus(meta)) }] : []
        }),
        ...m.dormant.map((t, i) => ({ key: `saved-${i}`, title: t.title, dot: 'dormant' as const, word: 'saved' }))
      ]
    }
  }

  /** Highest-priority dot across a repository's sessions, shown when collapsed. */
  const repoDot = (repo: Repository): DotKind => {
    const worktreeIds = repoWorktrees(repo).map((w) => w.id)
    const order = worktreeIds.flatMap((id) => terminalOrder[id] ?? [])
    const dormant = worktreeIds.some(
      (id) => dormantSessions({ project, loadedWorktrees }, id).length > 0
    )
    return dotKind(worktreeStatus(terminals, order), order.length > 0, dormant)
  }

  const filtering = !!query || tagFilter.length > 0

  const renderSection = (repo: Repository): React.JSX.Element | null => {
    const repoRows = rows.filter((w) => {
      if (w.repoId !== repo.id) return false
      if (!view.hideUnloaded) return true
      // Hide unloaded leaves out rows with no loaded session — never the one you are on.
      const m = rowModel(w)
      return m.isSelected || !isUnloaded(m.dot)
    })
    if (filtering && repoRows.length === 0) return null
    const isCollapsed = !!collapsed[repo.id]
    const dot = repoDot(repo)
    // A collapsed header flags its worktrees' PR notices (5c-1) beside its dot, as each row does.
    const noticeCount = Object.keys(repo.worktreePrNotices ?? {}).length
    const block = repoMenuId === repo.id ? removalBlock(repo) : null
    return (
      <section className="repo-section" key={repo.id}>
        <div className="repo-header" title={repo.path}>
          <button
            className="repo-toggle"
            aria-expanded={!isCollapsed}
            onClick={() => setCollapsed({ ...collapsed, [repo.id]: !isCollapsed })}
          >
            <span className="chip-caret">{isCollapsed ? '▸' : '▾'}</span>
            <span className="repo-name">{repo.name}</span>
            {isCollapsed && <span className="repo-count">{repoRows.length}</span>}
            {isCollapsed &&
              (dot === 'attention' ? (
                <span className="wt-attn" title={DOT_TITLES.attention}>
                  !
                </span>
              ) : (
                dot !== 'none' && <span className={`wt-dot ${dot}`} title={DOT_TITLES[dot]} />
              ))}
            {isCollapsed && noticeCount > 0 && <PrNoticeFlag title={`${noticeCount} pull request notice${noticeCount === 1 ? '' : 's'}`} />}
          </button>
          <button
            className="repo-action"
            title={`New worktree in ${repo.name}`}
            disabled={offline}
            onClick={() => onAdd(repo.id)}
          >
            +
          </button>
          <button
            className="repo-action"
            title={`${repo.name} options`}
            disabled={offline}
            onClick={() => setRepoMenuId(repoMenuId === repo.id ? null : repo.id)}
          >
            ⋯
          </button>
          {repoMenuId === repo.id && (
            <>
              <div className="detail-menu-backdrop" onClick={() => setRepoMenuId(null)} />
              <div className="tag-menu repo-menu">
                <div
                  className={`tag-menu-item ${block ? 'disabled' : ''}`}
                  title={block ?? undefined}
                  onClick={() => {
                    setRepoMenuId(null)
                    if (!block) void getBackend().repos.remove(repo)
                  }}
                >
                  Remove from project
                </div>
              </div>
            </>
          )}
        </div>
        {!isCollapsed &&
          (view.sort === 'attention'
            ? groupByAttention(repoRows, (w) => {
                const m = rowModel(w)
                return attentionGroup(m.dot, m.reason?.kind)
              }).map((g) => (
                <div className="wt-group" key={g.group}>
                  <div className="wt-group-label">
                    {ATTENTION_GROUP_LABELS[g.group]} · {g.rows.length}
                  </div>
                  {g.rows.map(renderRow)}
                </div>
              ))
            : repoRows.map(renderRow))}
      </section>
    )
  }

  const hoveredInfo = hover ? worktrees.find((w) => worktreeKey(w) === hover.key) : undefined
  const hoverCard = hover && hoveredInfo ? cardProps(hoveredInfo, hover.rect) : null

  return (
    <aside className="sidebar">
      {project.bannerImage && (
        <div className="sidebar-banner">
          <img src={project.bannerImage} alt="" />
        </div>
      )}
      <div className="sidebar-top">
        <input
          className="sidebar-filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter worktrees…"
          spellCheck={false}
        />
        <PluginSlot name="sidebarToolbar" />
        <NotificationsMenu />
        <button className="sidebar-toggle sidebar-hide" title="Hide sidebar" aria-label="Hide sidebar" onClick={toggleSidebar}>
          «
        </button>
      </div>
      <div className="sidebar-heading">
        <span className="sidebar-heading-label">Worktrees · {rows.length - tagHidden.size}</span>
        <div className="sidebar-sort">
          <button
            className={`sort-btn ${sidebarViewChanged(view) ? 'filtered' : ''}`}
            title="Order and density of the worktree list"
            aria-expanded={sortOpen}
            onClick={() => setSortOpen((v) => !v)}
          >
            Sort
            <span className="chip-caret">▾</span>
          </button>
          {sortOpen && (
            <>
              <div className="detail-menu-backdrop" onClick={() => setSortOpen(false)} />
              <div className="tag-menu sort-menu">
                <div
                  className={`tag-menu-item ${view.sort === 'manual' ? 'active' : ''}`}
                  title="The order you dragged the rows into"
                  onClick={() => {
                    setView({ sort: 'manual' })
                    setSortOpen(false)
                  }}
                >
                  Manual order
                  {view.sort === 'manual' && <span className="tag-check">✓</span>}
                </div>
                <div
                  className={`tag-menu-item ${view.sort === 'alphabetical' ? 'active' : ''}`}
                  title="Each repository's rows by branch name, A to Z. Rows don't drag in this view."
                  onClick={() => {
                    setView({ sort: 'alphabetical' })
                    setSortOpen(false)
                  }}
                >
                  Alphabetical
                  {view.sort === 'alphabetical' && <span className="tag-check">✓</span>}
                </div>
                <div
                  className={`tag-menu-item ${view.sort === 'attention' ? 'active' : ''}`}
                  title="Group each repository's rows: Needs you, Working, Quiet — in your order within each. Rows don't drag in this view."
                  onClick={() => {
                    setView({ sort: 'attention' })
                    setSortOpen(false)
                  }}
                >
                  Attention first
                  {view.sort === 'attention' && <span className="tag-check">✓</span>}
                </div>
                <div className="detail-menu-divider" />
                <div
                  className={`tag-menu-item ${view.compact ? 'active' : ''}`}
                  title="One line a row; a row that needs you keeps its second line"
                  onClick={() => setView({ compact: !view.compact })}
                >
                  Compact rows
                  {view.compact && <span className="tag-check">✓</span>}
                </div>
                <div
                  className={`tag-menu-item ${view.hideUnloaded ? 'active' : ''}`}
                  title="Leave out worktrees with no loaded session; the selected one always stays"
                  onClick={() => setView({ hideUnloaded: !view.hideUnloaded })}
                >
                  Hide unloaded
                  {view.hideUnloaded && <span className="tag-check">✓</span>}
                </div>
              </div>
            </>
          )}
        </div>
        <div className="sidebar-tag-filter">
          <button
            className={`tag-filter-btn ${tagFilter.length ? 'filtered' : ''}`}
            title="Filter worktrees by tag"
            onClick={() => setTagFilterOpen((v) => !v)}
          >
            {filterLabel.colors.map((c, i) => (
              <span key={i} className="tag-dot" style={{ color: c }} />
            ))}
            {filterLabel.text}
            <span className="chip-caret">▾</span>
          </button>
          {tagFilter.length > 0 && (
            <button
              className="tag-filter-clear"
              title="Clear tag filter"
              onClick={() => setTagFilter([])}
            >
              ×
            </button>
          )}
          {tagFilterOpen && (
            <>
              <div className="detail-menu-backdrop" onClick={() => setTagFilterOpen(false)} />
              <div className="tag-menu tag-filter-menu">
                <div
                  className={`tag-menu-item ${tagFilter.length === 0 ? 'active' : ''}`}
                  onClick={() => {
                    setTagFilter([])
                    setTagFilterOpen(false)
                  }}
                >
                  All
                  {tagFilter.length === 0 && <span className="tag-check">✓</span>}
                </div>
                {tags.map((t) =>
                  tagFilterItem(
                    t.id,
                    <>
                      <span className="tag-dot" style={{ color: t.color }} />
                      {t.name}
                    </>
                  )
                )}
                {customTags.length > 0 && <div className="detail-menu-divider" />}
                {customTags.map((t) =>
                  tagFilterItem(
                    t.id,
                    <>
                      <span className="tag-dot" style={{ color: t.color }} />
                      {t.name}
                    </>,
                    true
                  )
                )}
                <div className="detail-menu-divider" />
                {tagFilterItem(UNTAGGED, 'Untagged')}
              </div>
            </>
          )}
        </div>
      </div>
      <div className="sidebar-list" onScroll={hideCard}>
        {project.repositories.map(renderSection)}
      </div>
      {hoverCard && <WorktreeHoverCard {...hoverCard} />}
      <div className="sidebar-footer">
        <button
          className="sidebar-nav-row"
          title="Add a repository to this project"
          disabled={offline}
          onClick={() => void getBackend().repos.add()}
        >
          <NavIcon name="add" />
          <span className="sidebar-nav-label">Add repository…</span>
        </button>
        <button
          className={`sidebar-nav-row ${projectPage === 'notes' ? 'active' : ''}`}
          title="Every branch note in this project, including branches whose worktree is gone"
          onClick={() => toggleProjectPage('notes')}
        >
          <NavIcon name="notes" />
          <span className="sidebar-nav-label">All Notes</span>
          {noteCount > 0 && <span className="sidebar-nav-count">{noteCount}</span>}
        </button>
        {tasksOn && (
          <button
            className={`sidebar-nav-row ${projectPage === 'tasks' ? 'active' : ''}`}
            title="Tasks: this project's to-do list"
            onClick={() => toggleProjectPage('tasks')}
          >
            <NavIcon name="tasks" />
            <span className="sidebar-nav-label">Tasks</span>
            {openTasks > 0 && <span className="sidebar-nav-count">{openTasks}</span>}
          </button>
        )}
        {features.projectHistory && (
          <button
            className={`sidebar-nav-row ${projectPage === 'history' ? 'active' : ''}`}
            title="History: everything that changed in this project"
            onClick={() => toggleProjectPage('history')}
          >
            <NavIcon name="history" />
            <span className="sidebar-nav-label">History</span>
          </button>
        )}
        {features.workflows && (
          <button
            className={`sidebar-nav-row ${projectPage === 'workflows' ? 'active' : ''}`}
            title="Workflows: steps the server runs for you"
            onClick={() => toggleProjectPage('workflows')}
          >
            <NavIcon name="workflows" />
            <span className="sidebar-nav-label">Workflows</span>
            {workflowRunGoing && <span className="sidebar-nav-dot running" title="A workflow run is going" />}
            {workflowCount > 0 && <span className="sidebar-nav-count">{workflowCount}</span>}
            {pendingCount > 0 && (
              <>
                {/* The badge's text is the bare count; the hidden line says what it counts */}
                <span className="sidebar-nav-badge decision" aria-hidden="true" title={`${pendingCount} decision${pendingCount === 1 ? '' : 's'} waiting`}>
                  {pendingCount}
                </span>
                <span className="visually-hidden">{`${pendingCount} workflow decision${pendingCount === 1 ? '' : 's'} waiting`}</span>
              </>
            )}
          </button>
        )}
        {features.automations && (
          <button
            className={`sidebar-nav-row ${projectPage === 'automations' ? 'active' : ''}`}
            title="Automations"
            onClick={() => toggleProjectPage('automations')}
          >
            <NavIcon name="automations" />
            <span className="sidebar-nav-label">Automations</span>
            {(runDecisions > 0 || runAttention) && (
              <span
                className={`sidebar-nav-dot ${runDecisions > 0 ? 'decision' : 'attention'}`}
                title={runDecisions > 0 ? 'An automation’s run needs a decision' : 'An automation’s run needs you'}
              />
            )}
            {automationCount > 0 && <span className="sidebar-nav-count">{automationCount}</span>}
            {missedCount > 0 && (
              <span
                className="sidebar-nav-badge"
                title={`${missedCount} automation${missedCount === 1 ? '' : 's'} missed runs`}
              >
                {missedCount}
              </span>
            )}
          </button>
        )}
        {features.settingsEdit && (
          <button
            className={`sidebar-nav-row ${projectPage === 'settings' ? 'active' : ''}`}
            title="App settings"
            onClick={() => toggleProjectPage('settings')}
          >
            <NavIcon name="settings" />
            <span className="sidebar-nav-label">Settings</span>
          </button>
        )}
        <div className="sidebar-footer-row sidebar-footer-sessions">
          <span className={`wt-dot ${runningSessions > 0 ? 'done' : 'idle'}`} />
          {runningSessions} session{runningSessions === 1 ? '' : 's'} running
          {loadedCount > 0 && (
            <button
              className="footer-btn"
              title="Unload every worktree — sessions stay saved and resume when you load them"
              disabled={offline}
              onClick={() => void getBackend().worktrees.unloadAll()}
            >
              Unload all
            </button>
          )}
        </div>
      </div>
      {rowMenu && (
        <>
          <div
            className="detail-menu-backdrop"
            onClick={() => setRowMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              setRowMenu(null)
            }}
          />
          <div className="tag-menu wt-context-menu" role="menu" aria-label={`${branchLabel(rowMenu.info)} menu`} style={{ left: rowMenu.x, top: rowMenu.y }}>
            {canRunWorkflowsOn(rowMenu.info, false, features) && (
              <>
                <div
                  className={`tag-menu-item ${offline ? 'disabled' : ''}`}
                  role="menuitem"
                  aria-expanded={rowMenu.open}
                  title="Run one of the project's Run by hand workflows on this worktree"
                  onClick={() => !offline && setRowMenu({ ...rowMenu, open: !rowMenu.open })}
                >
                  Run workflow {rowMenu.open ? '▾' : '▸'}
                </div>
                {rowMenu.open &&
                  (() => {
                    const list = workflowsForWorktree(project.workflows, rowMenu.info)
                    if (list.length === 0) {
                      return (
                        <div className="tag-menu-item wt-context-sub disabled" title="None is Run by hand, on and free of problems">
                          No workflows to run
                        </div>
                      )
                    }
                    return list.map((w) => (
                      <div
                        key={w.id}
                        className={`tag-menu-item wt-context-sub ${offline ? 'disabled' : ''}`}
                        role="menuitem"
                        onClick={() => {
                          if (offline) return
                          setRowMenu(null)
                          pickWorkflow(w, rowMenu.info.path)
                        }}
                      >
                        {w.name}
                      </div>
                    ))
                  })()}
              </>
            )}
            {!rowMenu.info.worker && <RowMenuPluginItems worktree={asPluginWorktree(rowMenu.info)} offline={offline} close={() => setRowMenu(null)} />}
          </div>
        </>
      )}
      {runDialog}
    </aside>
  )
}

/** The plugins' entries in a worktree row's right-click menu (learn plugin), after Run workflow */
function RowMenuPluginItems({ worktree, offline, close }: { worktree: PluginWorktree; offline: boolean; close: () => void }): React.JSX.Element | null {
  const items = usePluginMenuItems(worktree)
  if (items.length === 0) return null
  return (
    <>
      {items.map((item) => (
        <div
          key={`${item.pluginId}:${item.label}`}
          className={`tag-menu-item ${offline || item.disabled ? 'disabled' : ''}`}
          role="menuitem"
          aria-disabled={offline || item.disabled}
          title={item.title}
          onClick={() => {
            if (offline || item.disabled) return
            close()
            item.run()
          }}
        >
          {item.label}
        </div>
      ))}
    </>
  )
}
