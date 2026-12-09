// scripts/v2BackendHarness.mjs — the window backend over fakes, shared by v2Backend.test.mjs and workerSamePath.test.mjs.
import { createV2Backend } from '../src/renderer/src/v2/backendV2.ts'
import { defaultTeardown } from '../src/shared/teardown.ts'

export const PRIMARY = '__primary__:r1'
export const ids = () => ({
  worktrees: { [PRIMARY]: { repoId: 'r1', worktreeId: 'wm' }, w2: { repoId: 'r1', worktreeId: 'w2' } },
  sessions: {},
  legacyByWorktree: { wm: PRIMARY, w2: 'w2' }
})
export const repo = (extra = {}) => ({ id: 'r1', name: 'r', path: '/r', worktrees: [{ id: 'w2', name: 'feat', path: '/r-feat', branch: 'feat' }], ...extra })

export class CodedError extends Error {
  constructor(code, message, details) {
    super(message)
    this.code = code
    this.details = details
  }
}

/**
 * A backend over fakes: `calls` records each request, `replies` answers by
 * method (a value, a function of the params, or an Error to reject with), and
 * `ui` records what the dialogs were asked; `reports` what went to `report`.
 * `revs` is the rev each method's response reports; `waits` records each
 * whenProjected's rev (null without one); `timeouts` each request sent with
 * one; `listeners` what subscribed to each server event.
 */
export function setup({ replies = {}, state = {}, confirms = [], capabilities = ['mcp'], welcomePlugins = () => undefined, localEntry = false, machine = {}, projectedAfter = [], left = () => false, revs = {}, windowFocused = () => true } = {}) {
  const calls = []
  const ui = []
  const reports = []
  const waits = []
  const timeouts = []
  const listeners = {}
  // The backend each teardown step was handed (the remove's own, never another window's).
  const owners = []
  // The row each window-side teardown step was handed, by its worktree id
  const torn = []
  const st = {
    project: { name: 'p', version: 3, repositories: [repo()], globalSessions: [] },
    terminals: {},
    terminalOrder: {},
    terminalQueues: {},
    loadedWorktrees: {},
    hostWorktrees: { 'r1 local': [{ worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true }] },
    activeWorktreeId: null,
    selected: null,
    projectPage: null,
    activeTerminal: {},
    globalPanelOpen: false,
    globalView: 'sessions',
    ...state
  }
  const answers = [...confirms]
  const idMap = ids()
  const request = async (method, params, options) => {
    calls.push([method, params])
    if (options?.timeoutMs !== undefined) timeouts.push([method, options.timeoutMs])
    const reply = replies[method]
    const value = typeof reply === 'function' ? reply(params) : reply
    if (value instanceof Error) throw value
    return value ?? null
  }
  // The window's side: dialogs closed by id, the connection's connects, the leave hooks, the log.
  const closed = []
  const connected = []
  const leaveHooks = []
  const logs = []
  // The store's subscribers, the window's focus listeners, and the sessions the window was asked to show.
  const stateListeners = []
  const focusListeners = []
  const selects = []
  const subscribeTo = (list) => (listener) => {
    list.push(listener)
    return () => list.splice(list.indexOf(listener), 1)
  }
  const backend = createV2Backend({
    onStateChange: subscribeTo(stateListeners),
    onWindowFocus: subscribeTo(focusListeners),
    windowFocused,
    selectSession: (select, options) => void selects.push([select, options]),
    projectId: 'p1',
    closeDialog: (id) => void closed.push(id),
    onConnected: (listener) => {
      connected.push(listener)
      return () => connected.splice(connected.indexOf(listener), 1)
    },
    onLeave: (run) => void leaveHooks.push(run),
    log: (message) => void logs.push(message),
    request,
    requestWithRev: async (method, params) => {
      const result = await request(method, params)
      return revs[method] ? { result, rev: revs[method] } : { result }
    },
    // null stands for "no welcome yet" (undefined would take the default)
    capabilities: typeof capabilities === 'function' ? capabilities : () => capabilities ?? undefined,
    welcomePlugins,
    localEntry,
    onEvent: (event, listener) => {
      ;(listeners[event] ??= []).push(listener)
      return () => {
        listeners[event] = listeners[event].filter((l) => l !== listener)
      }
    },
    ids: () => idMap,
    state: () => st,
    // Each projectedAfter entry is applied to the state and ids before the check, like a patch arriving.
    whenProjected: async (check, rev) => {
      waits.push(rev ?? null)
      for (const patch of projectedAfter.splice(0)) patch(st, idMap)
      return check()
    },
    termSize: (id) => (id === 's1' ? { cols: 100, rows: 30 } : null),
    focus: (id) => ui.push(['focus', id]),
    setActiveTerminal: (worktreeId, id) => ui.push(['active', worktreeId, id]),
    confirm: async (prompt) => {
      ui.push(['confirm', prompt.title, prompt.confirmLabel, ...(prompt.dialogId ? [prompt.dialogId] : [])])
      const answer = answers.shift()
      return typeof answer === 'function' ? answer() : answer ?? false
    },
    // As installV2's: nothing shows once the window left.
    showError: async (title, message) => void (left() || ui.push(['error', title, message])),
    promptRepoPath: async () => {
      ui.push(['prompt'])
      return answers.shift() ?? null
    },
    registeredRepoPath: async (repoId) => (repoId === 'srv-b' ? '/b' : null),
    removalBlock: (r) => (r.id === 'blocked' ? 'It has live sessions.' : null),
    report: (title, err) => void (left() || reports.push([title, err.code])),
    reportEdit: (title, err, notConfirmed) => void (left() || reports.push([title, err.code, notConfirmed ?? 'edit'])),
    // The server machine's teardown: `machine.env` is the VM a plugin tears down itself (its legacyTeardown part, a server without `worktreeTeardown`), `machine.stack` its dev stack's
    // name (offered as the confirm's checkbox), `machine.ticked` the checkbox's answer, `machine.dirty`
    // what a fresh git status of the worktree (worktree.dirty) says.
    teardown: {
      pluginPart: (info) => {
        ui.push(['part?', info.path])
        return machine.env ? { notice: `Its Docker environment (Colima VM “${machine.env}”) and all its data will also be deleted.` } : undefined
      },
      confirm: async (info, prompt, owner) => {
        owners.push(owner)
        ui.push(['confirm+stack', prompt.title, prompt.detail])
        const confirmed = answers.shift() ?? false
        return { confirmed, ...(machine.stack && machine.ticked !== false ? { stackName: machine.stack } : {}) }
      },
      destroyStack: async (info, name, owner) => {
        owners.push(owner)
        torn.push(['stack', info.worktreeId])
        calls.push(['stack.sh destroy', info.path, name])
      },
      destroyPluginPart: async (info, owner) => {
        owners.push(owner)
        torn.push(['part', info.worktreeId])
        calls.push(['colima delete', info.path])
      },
      isDirty: async (info, owner) => {
        owners.push(owner)
        ui.push(['git status', info.path])
        if (machine.dirty instanceof Error) throw machine.dirty
        return machine.dirty === true
      },
      // The plan's confirm (plugins E1, E3: a box per item): `machine.ticked` false unticks every
      // box; otherwise the defaults are sent. The participants the server could not ask (E3) are noted.
      confirmPlan: async (prompt, items, stillWanted, unplanned = []) => {
        ui.push(['confirm+plan', prompt.title, prompt.detail, items.map((i) => i.id), ...(unplanned.length > 0 ? [unplanned] : [])])
        if (stillWanted && !stillWanted()) return { confirmed: false, teardown: [] }
        const confirmed = answers.shift() ?? false
        return { confirmed, teardown: confirmed && machine.ticked !== false ? defaultTeardown(items) : [] }
      }
    },
    left
  })
  return { backend, calls, ui, st, torn, reports, waits, timeouts, listeners, owners, closed, connected, leaveHooks, logs, idMap, stateListeners, focusListeners, selects }
}

export const ITEMS = [
  { id: 'stack:destroy', label: 'Tear down the dev stack “trek-r-feat” (drops its databases)', checked: true },
  { id: 'env:destroy', label: "Stop and delete this worktree's Colima VM “twb-x”", checked: true }
]

export const PLAN = {
  branch: 'feat', mainPath: '/r', worktreeId: 'w2', mainBranch: 'main', dirty: true, loaded: false, otherLoaded: false,
  sessions: [{ title: 'Claude 1', provider: 'claude', carried: true }], reviewComments: 0, reviewCarried: false,
  ignored: [], ignoredCount: 0, hiddenChanges: [], hiddenChangesCount: 0
}

export const tick = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}
