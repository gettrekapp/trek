// A v2 `project:<id>` snapshot as the legacy store slice the desktop UI already
// renders (Sidebar, WorktreeDetail, GlobalSessions), plus the ids that lead from
// that slice back to v2. Pure: no store, React or Electron at runtime, so
// `node --test` imports it. The `import type` from '../store' is erased.
import { primaryWorktreeId } from '../../../shared/repositories.ts'
import { isMainOn } from '../../../shared/workerRows.ts'
import { DEFAULT_WORKTREE_TAGS, hostKey, worktreeKey } from '../../../shared/types.ts'
import { parseOrderKey, worktreeIdOrderKey } from '../../../shared/model/keys.ts'
import type {
  Project,
  Repository as V2Repository,
  Session,
  SessionStatus,
  Worktree
} from '../../../shared/model/types'
import type {
  GitWorktreeInfo,
  GlobalSession,
  PersistedTerminal,
  ProjectFile,
  Repository,
  TerminalStatus,
  WorktreeInstance
} from '../../../shared/types'
import type { PendingDecision, SelectedWorktree, TerminalMeta } from '../store'
import { LEGACY_ENV_BRANCH_FIELD, LEGACY_ENV_PLUGIN, repoValuesFromLegacy } from '../../../shared/legacyEnvFields.ts'
import type { PluginSettingValues } from '../../../shared/plugins/manifest.ts'

/** store.ts's GLOBAL_WORKTREE_ID; applyProjection.ts fails to typecheck if they drift. */
export const V2_GLOBAL_WORKTREE_ID = '__global__'

/** v2 statuses are a subset of the legacy ones; v2 has no 'starting'. */
export const LEGACY_STATUS: Readonly<Record<SessionStatus, TerminalStatus>> = {
  working: 'working',
  attention: 'attention',
  done: 'done',
  complete: 'complete',
  idle: 'idle',
  exited: 'exited'
}

/**
 * A session without a pty is not running. Legacy shows that as exited, which
 * offers Restart; `session.restart` accepts any session that is not running.
 */
export function legacyStatus(session: Session): TerminalStatus {
  return session.ptyId ? LEGACY_STATUS[session.status] : 'exited'
}

export interface V2WorktreeRef {
  repoId: string
  worktreeId: string
  /** On a worker server (worker servers): home refuses some calls naming it, `ui.report` among them */
  worker?: true
}

export interface V2SessionRef {
  sessionId: string
  /** null for a Global panel session */
  repoId: string | null
  worktreeId: string | null
  /** The pty running it now; changes on every restart */
  ptyId: string | null
}

export interface V2IdMap {
  /** Legacy worktree instance id (a primary id for the main checkout) → v2 worktree */
  worktrees: Record<string, V2WorktreeRef>
  /** Legacy terminal id → v2 session. They are the same id: Session.id is stable. */
  sessions: Record<string, V2SessionRef>
  /**
   * v2 worktree id → legacy worktree instance id (the row's `worktreeId` → its tab group; differs only for home's main
   * checkout, `__primary__:<repoId>`)
   */
  legacyByWorktree: Record<string, string>
  /**
   * The server's saved order (`legacyOrderKeys`'s `written`: path entries that named rows in the id form, the rest as
   * they are), for a drag to merge into; absent without one
   */
  serverOrder?: string[]
}

/** The part of the legacy store a v2 project replaces. */
export interface LegacySlice {
  project: ProjectFile
  hostWorktrees: Record<string, GitWorktreeInfo[]>
  terminals: Record<string, TerminalMeta>
  terminalOrder: Record<string, string[]>
  loadedWorktrees: Record<string, true>
  terminalQueues: Record<string, string[]>
  /** The server's open decisions (`Session.decision`), by terminal id */
  decisions: Record<string, PendingDecision>
}

export interface V2Projection {
  slice: LegacySlice
  ids: V2IdMap
  /** The server's order had legacy path entries that named rows: write it back once in the id form */
  orderMigrated: boolean
  /** That write: the order in the id form, entries it couldn't match kept as they are (`legacyOrderKeys`'s `written`); null when not migrated */
  orderWriteBack: string[] | null
}

/** The legacy instance id of a v2 worktree: home's main checkout is its repository's primary tab (2c-2b: a worker's is its own). */
function legacyWorktreeId(repoId: string, worktree: Worktree): string {
  return isMainOn(worktree) ? primaryWorktreeId(repoId) : worktree.id
}

/**
 * The server's order (`<repoId> id:<wid>`, or a legacy `<repoId> <path>`) as the Sidebar's keys (`id:<wid>`), each
 * once. A path entry names the row at that path in its repository: home's when several share it (a worker's clone at
 * home's path), as the order did before. `migrated`: some path entry named a row, so the list should be written back
 * in the id form. `written`: that list, in the server's form: each path entry that named a row as its id entry, and
 * every other entry kept as it is, in its place (one no row matches now may be a worker's that hasn't connected yet).
 * F4: `pruneUnknownIds` (the project has no worker attached, so every row is home's and listed) leaves out each id
 * entry no row of its repository has (a removed worktree's: an older home leaves them). Path entries are kept either way.
 */
export function legacyOrderKeys(
  order: readonly string[] | undefined,
  repositories: readonly V2Repository[],
  options: { pruneUnknownIds?: boolean } = {}
): { keys: string[]; migrated: boolean; written: string[] } {
  const keys: string[] = []
  const written: string[] = []
  let migrated = false
  const seenKeys = new Set<string>()
  const seenWritten = new Set<string>()
  const write = (entry: string): void => {
    if (seenWritten.has(entry)) return
    seenWritten.add(entry)
    written.push(entry)
  }
  for (const entry of order ?? []) {
    const parsed = parseOrderKey(entry)
    let id: string | undefined
    if (parsed && 'worktreeId' in parsed) {
      id = parsed.worktreeId
      if (options.pruneUnknownIds && !repositories.find((r) => r.id === parsed.repoId)?.worktrees.some((w) => w.id === id)) continue
    } else if (parsed) {
      const rows = repositories.find((r) => r.id === parsed.repoId)?.worktrees.filter((w) => w.path === parsed.path) ?? []
      id = (rows.find((w) => !w.server) ?? rows[0])?.id
      if (id !== undefined) migrated = true
    }
    if (id === undefined || !parsed) {
      write(entry)
      continue
    }
    write(worktreeIdOrderKey(parsed.repoId, id))
    const key = worktreeKey({ worktreeId: id, path: '' })
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    keys.push(key)
  }
  return { keys, migrated, written }
}

/**
 * A drag's order (`v2WorktreeOrder`'s) merged into the server's (`ids.serverOrder`): each entry naming a row known now
 * gives its place to the drag's next one, and every other entry (a worker's row not connected yet, by id or by path)
 * keeps its place. Drag entries left over (rows new to the order) go last.
 */
export function mergeDraggedOrder(dragged: readonly string[], ids: V2IdMap): string[] {
  const known = (entry: string): boolean => {
    const parsed = parseOrderKey(entry)
    return !!parsed && 'worktreeId' in parsed && ids.legacyByWorktree[parsed.worktreeId] !== undefined
  }
  const out: string[] = []
  let next = 0
  for (const entry of ids.serverOrder ?? []) {
    if (!known(entry)) out.push(entry)
    else if (next < dragged.length) out.push(dragged[next++])
  }
  out.push(...dragged.slice(next))
  return out
}

/** The other way, for a reorder in a server window: the Sidebar's `id:<wid>` keys → `<repoId> id:<wid>`, dropping unknown ones. */
export function v2WorktreeOrder(keys: string[], ids: V2IdMap): string[] {
  const out: string[] = []
  for (const key of keys) {
    if (!key.startsWith('id:')) continue
    const worktreeId = key.slice(3)
    const legacyId = ids.legacyByWorktree[worktreeId]
    const ref = legacyId === undefined ? undefined : ids.worktrees[legacyId]
    if (ref) out.push(worktreeIdOrderKey(ref.repoId, worktreeId))
  }
  return out
}

/**
 * `workerOffline`: the name of the session's worker server while it is offline (worker servers).
 * The session has no pty here then, but it is not exited: it keeps the status home last saw.
 */
function terminalMeta(session: Session, worktreeId: string, workerOffline?: string): TerminalMeta {
  return {
    id: session.id,
    worktreeId,
    title: session.title,
    sessionId: session.agentSessionId ?? session.id,
    status: workerOffline !== undefined ? LEGACY_STATUS[session.status] : legacyStatus(session),
    ...(workerOffline !== undefined ? { workerOffline } : {}),
    ...(session.systemPrompt ? { systemPrompt: session.systemPrompt } : {}),
    ...(session.sessionTypeId ? { sessionTypeId: session.sessionTypeId } : {}),
    llm: session.llm,
    // Codex: the agent's own id is not known yet, as with a legacy placeholder.
    ...(session.agentSessionId === undefined ? { sessionPending: true } : {}),
    // An automation's run tab: the Automations page shows it as its automation's console, not the Global drawer.
    ...(session.context ? { context: { ...session.context } } : {})
  }
}

/** A session of an unloaded worktree, as the dormant list loading would resume. */
function dormantTerminal(session: Session): PersistedTerminal {
  return {
    title: session.title,
    sessionId: session.agentSessionId ?? session.id,
    ...(session.queue.length > 0 ? { queue: [...session.queue] } : {}),
    ...(session.systemPrompt ? { systemPrompt: session.systemPrompt } : {}),
    ...(session.sessionTypeId ? { sessionTypeId: session.sessionTypeId } : {}),
    llm: session.llm
  }
}

function gitRow(repoId: string, worktree: Worktree): GitWorktreeInfo {
  return {
    worktreeId: worktree.id,
    path: worktree.path,
    repoId,
    isMain: worktree.isMain,
    ...(worktree.branch !== undefined ? { branch: worktree.branch } : {}),
    ...(worktree.head !== undefined ? { head: worktree.head } : {}),
    // Legacy's nearest marker for "registered, but the directory is gone".
    ...(worktree.missing ? { prunable: true } : {}),
    ...(worktree.dirty !== undefined ? { dirty: worktree.dirty } : {}),
    ...(worktree.ahead !== undefined ? { ahead: worktree.ahead } : {}),
    ...(worktree.behind !== undefined ? { behind: worktree.behind } : {}),
    ...(worktree.server ? { worker: { id: worktree.server.id, name: worktree.server.name } } : {}),
    ...(worktree.serverOffline ? { workerOffline: true } : {})
  }
}

type BranchMaps = Required<
  Pick<
    Repository,
    | 'branchNotes'
    | 'branchTags'
    | 'branchCustomTags'
    | 'branchTickets'
    | 'branchPullRequests'
    | 'branchPrWatches'
    | 'worktreePrNotices'
    | 'worktreeReviews'
  >
>

function branchMaps(repo: V2Repository): BranchMaps {
  const maps: BranchMaps = {
    branchNotes: {},
    branchTags: {},
    branchCustomTags: {},
    branchTickets: {},
    branchPullRequests: {},
    branchPrWatches: {},
    worktreePrNotices: {},
    worktreeReviews: {}
  }
  for (const [branch, data] of Object.entries(repo.branchData)) {
    if (data.note) maps.branchNotes[branch] = data.note
    if (data.tag) maps.branchTags[branch] = data.tag
    if (data.customTags?.length) maps.branchCustomTags[branch] = [...data.customTags]
    if (data.ticket) maps.branchTickets[branch] = data.ticket
    if (data.pr) maps.branchPullRequests[branch] = data.pr
    if (data.prWatch) maps.branchPrWatches[branch] = true
  }
  // By the worktree's id, not its branch or path: a missing worktree on the same branch keeps its own notice, a worker's
  // row at home's path keeps its own, and a row's × dismisses the worktree that holds it.
  for (const w of repo.worktrees) {
    if (w.prNotice) maps.worktreePrNotices[w.id] = w.prNotice.text
    if (w.review) maps.worktreeReviews[w.id] = w.review
  }
  return maps
}

type PluginMap = Record<string, PluginSettingValues>
const ownsEnv = (map: PluginMap | undefined): boolean => !!map && Object.hasOwn(map, LEGACY_ENV_PLUGIN)

/** What the projection needs to know of the window's server (plugins E3). */
export interface ProjectionOptions {
  /**
   * The server doesn't list the env plugin (before plugins E2): it keeps and goes by the env
   * plugin's settings under their old names only, so those are its values. A `pluginSettings.env`
   * there is stale (left by a rollback, a move or an import) and is not shown.
   */
  envLegacy?: boolean
}

/**
 * The repository's plugin settings and its branches' (plugins E1), for the plugins' client halves
 * (plugins E3), each entry as the server keeps it (keys this window doesn't know included; no
 * entry is made up as {}): a write sends the entry it read as `expected`.
 * - Before plugins E2 (`envLegacy`) the env plugin's values are made from the old fields
 *   (`environments`, `branchData[branch].env`) alone, and are absent without them.
 * - From E2 on the server keeps both in step, so the plugin's own entry is what counts. A repository
 *   with only the old field takes its values from there; so does a branch's .env over the plugin's
 *   limit, which the server keeps only in the old field (legacyEnv.ts's migrateBranchEnv), so it is
 *   never shown empty (settingsOverrides.ts writes it back through the old field).
 */
function pluginMaps(repo: V2Repository, envLegacy: boolean): Pick<Repository, 'pluginSettings' | 'branchPluginSettings'> {
  const own: PluginMap = { ...(repo.pluginSettings ?? {}) }
  if (envLegacy || !ownsEnv(repo.pluginSettings)) {
    const values = repoValuesFromLegacy(repo.environments)
    if (Object.keys(values).length > 0) own[LEGACY_ENV_PLUGIN] = values
    else delete own[LEGACY_ENV_PLUGIN]
  }
  const branches: Record<string, PluginMap> = {}
  for (const [branch, data] of Object.entries(repo.branchData)) {
    const map: PluginMap = { ...(data.pluginSettings ?? {}) }
    const text = typeof data.env === 'string' && data.env !== '' ? data.env : undefined
    if (envLegacy) {
      if (text !== undefined) map[LEGACY_ENV_PLUGIN] = { [LEGACY_ENV_BRANCH_FIELD]: text }
      else delete map[LEGACY_ENV_PLUGIN]
    } else {
      const entry = ownsEnv(data.pluginSettings) ? data.pluginSettings![LEGACY_ENV_PLUGIN] : undefined
      const unmirrored = !entry || !Object.hasOwn(entry, LEGACY_ENV_BRANCH_FIELD)
      if (unmirrored && text !== undefined) map[LEGACY_ENV_PLUGIN] = { ...entry, [LEGACY_ENV_BRANCH_FIELD]: text }
    }
    if (Object.keys(map).length > 0) branches[branch] = map
  }
  return {
    ...(Object.keys(own).length > 0 ? { pluginSettings: own } : {}),
    ...(Object.keys(branches).length > 0 ? { branchPluginSettings: branches } : {})
  }
}

export function projectV2(project: Project, options: ProjectionOptions = {}): V2Projection {
  const ids: V2IdMap = { worktrees: {}, sessions: {}, legacyByWorktree: {} }
  const hostWorktrees: Record<string, GitWorktreeInfo[]> = {}
  const terminals: Record<string, TerminalMeta> = {}
  const terminalOrder: Record<string, string[]> = {}
  const loadedWorktrees: Record<string, true> = {}
  const terminalQueues: Record<string, string[]> = {}
  const decisions: Record<string, PendingDecision> = {}

  /** Live sessions: a terminal each, in tab order, with their queues and open decisions. */
  const addLive = (
    sessions: Session[],
    legacyId: string,
    repoId: string | null,
    worktreeId: string | null,
    workerOffline?: string
  ): void => {
    terminalOrder[legacyId] = sessions.map((s) => s.id)
    for (const s of sessions) {
      terminals[s.id] = terminalMeta(s, legacyId, workerOffline)
      if (s.queue.length > 0) terminalQueues[s.id] = [...s.queue]
      // Shown as the server has it: one line, already cleaned (3c-3a Decision 1).
      if (s.decision) decisions[s.id] = { terminalId: s.id, question: s.decision.question, requestedAt: s.decision.at }
      ids.sessions[s.id] = { sessionId: s.id, repoId, worktreeId, ptyId: s.ptyId ?? null }
    }
  }

  const repositories: Repository[] = project.repositories.map((repo) => {
    const rows: GitWorktreeInfo[] = []
    const instances: WorktreeInstance[] = []
    let primaryTerminals: PersistedTerminal[] | undefined
    for (const worktree of repo.worktrees) {
      const legacyId = legacyWorktreeId(repo.id, worktree)
      ids.worktrees[legacyId] = { repoId: repo.id, worktreeId: worktree.id, ...(worktree.server ? { worker: true as const } : {}) }
      ids.legacyByWorktree[worktree.id] = legacyId
      rows.push(gitRow(repo.id, worktree))
      // Legacy: a loaded worktree's live terminals are the truth; an unloaded one keeps a saved list.
      const saved = worktree.loaded ? [] : worktree.sessions.map(dormantTerminal)
      if (worktree.loaded) {
        loadedWorktrees[legacyId] = true
        addLive(worktree.sessions, legacyId, repo.id, worktree.id, worktree.serverOffline ? worktree.server?.name : undefined)
      }
      // Home's main checkout is the primary tab; a worker's main checkout (2c-2b) is an instance like its other rows
      if (isMainOn(worktree)) {
        if (saved.length > 0) primaryTerminals = saved
        continue
      }
      instances.push({
        id: worktree.id,
        name: worktree.name,
        path: worktree.path,
        ...(worktree.branch !== undefined ? { branch: worktree.branch } : {}),
        ...(saved.length > 0 ? { terminals: saved } : {})
      })
    }
    hostWorktrees[`${repo.id} ${hostKey()}`] = rows
    return {
      id: repo.id,
      name: repo.name,
      path: repo.path,
      worktrees: instances,
      ...(primaryTerminals ? { primaryTerminals } : {}),
      ...branchMaps(repo),
      ...(repo.linkedDirs ? { linkedDirs: [...repo.linkedDirs] } : {}),
      ...pluginMaps(repo, options.envLegacy === true)
    }
  })

  addLive(project.globalSessions, V2_GLOBAL_WORKTREE_ID, null, null)
  const globalSessions: GlobalSession[] = project.globalSessions.map((s) => ({
    sessionId: s.agentSessionId ?? s.id,
    title: s.title,
    llm: s.llm
  }))

  // `servers` and `serverPaths` are legacy remote-host fields: a stray one in the
  // settings would switch on the legacy remote paths (Decision 6), so drop them.
  const {
    worktreeOrder,
    servers: _servers,
    serverPaths: _serverPaths,
    ...settings
  } = project.settings as Project['settings'] & { servers?: unknown; serverPaths?: unknown }
  void _servers
  void _serverPaths
  // F4: with no worker attached every row is home's, so an id entry no row has is stale; with one, it may be that worker's
  const order = worktreeOrder ? legacyOrderKeys(worktreeOrder, project.repositories, { pruneUnknownIds: !project.workers?.length }) : undefined
  if (order) ids.serverOrder = order.written
  const file: ProjectFile = {
    ...settings,
    version: 3,
    name: project.name,
    repositories,
    worktreeTags: settings.worktreeTags ?? DEFAULT_WORKTREE_TAGS,
    globalSessions,
    ...(order ? { worktreeOrder: order.keys } : {}),
    ...(project.automations?.length ? { automations: project.automations } : {}),
    ...(project.tasks?.length ? { tasks: project.tasks } : {}),
    ...(project.workflows?.length ? { workflows: project.workflows } : {}),
    ...(project.workflowRuns?.length ? { workflowRuns: project.workflowRuns } : {}),
    ...(project.pendingDecisions?.length ? { pendingDecisions: project.pendingDecisions } : {}),
    ...(project.workers?.length
      ? {
          workers: project.workers,
          ...(project.workerStatus ? { workerStatus: project.workerStatus } : {}),
          ...(project.homeLoad ? { homeLoad: project.homeLoad } : {}),
          ...(project.homeLabels ? { homeLabels: project.homeLabels } : {})
        }
      : {})
  }

  return {
    slice: { project: file, hostWorktrees, terminals, terminalOrder, loadedWorktrees, terminalQueues, decisions },
    ids,
    orderMigrated: order?.migrated === true,
    orderWriteBack: order?.migrated === true ? order.written : null
  }
}

/**
 * `next` with every part that deep-equals `prev`'s reused from `prev`: an
 * array or a plain object whose items all came back reused, with the same
 * keys, is `prev` itself. Values are JSON data (the projector's output).
 */
function reuse<T>(prev: unknown, next: T): T {
  if (prev === next) return next
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next
    let same = prev.length === next.length
    const out = next.map((item, i) => {
      const shared = reuse(prev[i], item)
      if (shared !== prev[i]) same = false
      return shared
    })
    return (same ? prev : out) as T
  }
  if (isRecord(next)) {
    if (!isRecord(prev)) return next
    const keys = Object.keys(next)
    let same = keys.length === Object.keys(prev).length
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      const shared = reuse(prev[key], next[key])
      if (!Object.hasOwn(prev, key) || shared !== prev[key]) same = false
      out[key] = shared
    }
    return (same ? prev : out) as T
  }
  return next
}

/** A plain object: a Date, Map or class instance has no own keys to compare, so it is never reused. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * The new slice, sharing with the one in the store (`prev`) every object that
 * did not change: a patch then re-renders only the subscribers whose part it
 * touched (a status patch, the frequent one, replaces one terminal's meta).
 */
export function shareSlice(prev: Partial<Record<keyof LegacySlice, unknown>>, next: LegacySlice): LegacySlice {
  const out = {} as Record<keyof LegacySlice, unknown>
  for (const key of Object.keys(next) as (keyof LegacySlice)[]) out[key] = reuse(prev[key], next[key])
  return out as unknown as LegacySlice
}

/** The view state a projection can invalidate. */
export interface ViewState {
  activeWorktreeId: string | null
  selected: SelectedWorktree | null
  activeTerminal: Record<string, string>
}

/**
 * Keeps the selection (by worktree id) and each worktree's active tab where they still exist.
 * A gone selection is found again by its path hint on its own server, else falls back to its repository's main
 * checkout (else the first repository's), a gone tab to the worktree's last one. The selection and
 * the active-tab map keep their objects when nothing about them changed, so
 * selectors do not re-render on every patch.
 */
export function reconcileView(prev: ViewState, projection: Pick<V2Projection, 'slice' | 'ids'>): ViewState {
  const { slice, ids } = projection
  let activeTerminal: Record<string, string> = {}
  for (const [worktreeId, order] of Object.entries(slice.terminalOrder)) {
    if (order.length === 0) continue
    const kept = prev.activeTerminal[worktreeId]
    activeTerminal[worktreeId] = kept !== undefined && order.includes(kept) ? kept : order[order.length - 1]
  }
  if (shallowEqual(prev.activeTerminal, activeTerminal)) activeTerminal = prev.activeTerminal
  const rows = Object.values(slice.hostWorktrees).flat()
  const sel = prev.selected
  // The selection's id: a row's v2 id, or an instance id (a primary id before its row was known)
  const legacyId = sel ? (ids.legacyByWorktree[sel.worktreeId] ?? (ids.worktrees[sel.worktreeId] ? sel.worktreeId : undefined)) : undefined
  const ref = legacyId === undefined ? undefined : ids.worktrees[legacyId]
  if (sel && legacyId !== undefined && ref) {
    const row = rows.find((w) => w.worktreeId === ref.worktreeId)
    const path = row ? row.path : sel.path
    const serverId = row ? row.worker?.id : sel.serverId
    const next: SelectedWorktree = {
      worktreeId: ref.worktreeId,
      ...(path !== undefined ? { path } : {}),
      repoId: ref.repoId,
      ...(serverId !== undefined ? { serverId } : {})
    }
    const same = sel.worktreeId === next.worktreeId && sel.repoId === next.repoId && sel.path === next.path && sel.serverId === next.serverId
    return { activeWorktreeId: legacyId, selected: same ? sel : next, activeTerminal }
  }
  // The id is gone: its path hint names the row again (a re-imported project), in the same repository and on the same
  // server (home's when the selection has no server). Never another server's row at that path: a home worktree removed
  // while a worker has a twin at its path falls back to the main checkout below, not to the twin.
  const again =
    sel?.path !== undefined
      ? rows.find((w) => w.path === sel.path && (sel.repoId === undefined || w.repoId === sel.repoId) && w.worker?.id === sel.serverId)
      : undefined
  const againLegacy = again ? ids.legacyByWorktree[again.worktreeId] : undefined
  if (again && againLegacy !== undefined) {
    return {
      activeWorktreeId: againLegacy,
      selected: {
        worktreeId: again.worktreeId,
        path: again.path,
        ...(again.repoId !== undefined ? { repoId: again.repoId } : {}),
        ...(again.worker ? { serverId: again.worker.id } : {})
      },
      activeTerminal
    }
  }
  // A gone worktree's own repository's main checkout first: after a promote that is the checkout
  // its branch is now on (in every window that had it selected; the others keep their selection).
  const own = sel?.repoId ? slice.project.repositories.find((r) => r.id === sel.repoId) : undefined
  const fallback = own ?? slice.project.repositories[0]
  if (!fallback) return { activeWorktreeId: null, selected: null, activeTerminal }
  const primary = primaryWorktreeId(fallback.id)
  const main = ids.worktrees[primary]
  const mainRow = main ? rows.find((w) => w.worktreeId === main.worktreeId) : undefined
  return {
    activeWorktreeId: primary,
    // No main row known yet: the primary instance id, which names home's main row once it is listed
    selected: { worktreeId: main ? main.worktreeId : primary, path: mainRow?.path ?? fallback.path, repoId: fallback.id },
    activeTerminal
  }
}

function shallowEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
}
