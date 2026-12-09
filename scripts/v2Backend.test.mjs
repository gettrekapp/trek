// scripts/v2Backend.test.mjs — a server window's backend: each action as the v2 request it sends.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createV2Backend, tornDownNote, V2_START_SIZE } from '../src/renderer/src/v2/backendV2.ts'
import { idleBackend } from '../src/renderer/src/backend.ts'
import { isPromoting } from '../src/renderer/src/v2/promoteFlow.ts'
import { PROMPT_NOT_CONFIRMED, withPromptText } from '../src/renderer/src/v2/errors.ts'
import { TEARDOWN_REQUEST_TIMEOUT_MS, defaultTeardown } from '../src/shared/teardown.ts'

const PRIMARY = '__primary__:r1'
const ids = () => ({
  worktrees: { [PRIMARY]: { repoId: 'r1', worktreeId: 'wm' }, w2: { repoId: 'r1', worktreeId: 'w2' } },
  worktreeByPath: { '/r': PRIMARY, '/r-feat': 'w2' },
  sessions: {},
  legacyByWorktree: { wm: PRIMARY, w2: 'w2' }
})
const repo = (extra = {}) => ({ id: 'r1', name: 'r', path: '/r', worktrees: [{ id: 'w2', name: 'feat', path: '/r-feat', branch: 'feat' }], ...extra })

class CodedError extends Error {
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
function setup({ replies = {}, state = {}, confirms = [], capabilities = ['mcp'], welcomePlugins = () => undefined, localEntry = false, machine = {}, projectedAfter = [], left = () => false, revs = {}, windowFocused = () => true } = {}) {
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

test('features follow the welcome capabilities, with a stable object', () => {
  const { backend } = setup()
  assert.equal(backend.kind, 'v2')
  assert.equal(backend.features.globalPanel, true)
  assert.equal(backend.features, backend.features)
  assert.equal(setup({ capabilities: [] }).backend.features.globalPanel, false)
  assert.equal(setup({ capabilities: null }).backend.features.globalPanel, false)
})

test('features before the welcome, then when the capabilities change', () => {
  let caps
  const { backend } = setup({ capabilities: () => caps })
  const before = backend.features
  assert.equal(before.globalPanel, false)
  caps = ['mcp']
  assert.equal(backend.features.globalPanel, true)
  assert.notEqual(backend.features, before)
  caps = []
  assert.equal(backend.features.globalPanel, false)
})

test("this machine's features: only the Local entry's server, once it says `local`; the server's follow its capabilities", () => {
  const local = (b) => ['reveal', 'openInEditor'].filter((name) => b.features[name])
  const server = (b) => ['docker', 'stacks', 'skills'].filter((name) => b.features[name])
  assert.deepEqual(local(setup({ capabilities: ['mcp', 'local'], localEntry: true }).backend), ['reveal', 'openInEditor'])
  assert.deepEqual(local(setup({ capabilities: ['mcp', 'local'] }).backend), [])
  assert.deepEqual(local(setup({ capabilities: ['mcp'], localEntry: true }).backend), [])
  assert.deepEqual(server(setup({ capabilities: ['mcp', 'docker', 'env', 'stacks'] }).backend), ['docker', 'stacks'])
  assert.deepEqual(server(setup({ capabilities: ['mcp', 'local'], localEntry: true }).backend), [])
  assert.deepEqual(server(setup({ capabilities: ['linear', 'voice', 'skills'] }).backend), ['skills'])
  assert.equal(setup().backend.features.skills, false)
  assert.equal('env' in setup().backend.features, false, "the Colima environments are the env plugin's (plugins E3)")
  // A server before its welcome, then once it arrives.
  let caps
  const { backend } = setup({ capabilities: () => caps })
  assert.equal(backend.features.stacks, false)
  caps = ['mcp', 'stacks']
  assert.equal(backend.features.stacks, true)
})

test("docker and stacks go to the server by id: a row by its worktree id (or a primary instance id), a repository by its id; the long ones with long timeouts", async () => {
  const { backend, calls, timeouts } = setup({ replies: { 'worktree.dirty': true } })
  const feat = { worktreeId: 'w2' }
  await backend.docker.list()
  await backend.docker.container('restart', 'c1')
  await backend.docker.compose('r1', 'upBuild')
  await backend.stacks.status(feat)
  await backend.stacks.up(feat, true)
  await backend.stacks.usage()
  await backend.stacks.down(feat)
  await backend.stacks.destroy({ worktreeId: PRIMARY })
  await backend.stacks.log(feat, 7, 120)
  assert.equal(await backend.git.dirty({ worktreeId: 'wm' }), true)
  const w = { projectId: 'p1', worktreeId: 'w2' }
  assert.deepEqual(calls, [
    ['docker.list', {}],
    ['docker.container', { action: 'restart', id: 'c1' }],
    ['docker.compose', { projectId: 'p1', repoId: 'r1', action: 'upBuild' }],
    ['stack.status', w],
    ['stack.up', { ...w, starter: true }],
    ['stack.usage', { projectId: 'p1' }],
    ['stack.down', w],
    ['stack.destroy', { projectId: 'p1', worktreeId: 'wm' }],
    ['stack.log', { ...w, fileId: 7, offset: 120 }],
    ['worktree.dirty', { projectId: 'p1', worktreeId: 'wm' }]
  ])
  const minutes = (ms) => ms / 60_000
  assert.deepEqual(timeouts.map(([m, ms]) => [m, minutes(ms)]), [
    ['docker.container', 3],
    ['docker.compose', 30],
    ['stack.down', 10],
    ['stack.destroy', 10]
  ])
})

test("the Changes tab's source, commits and review go to the window's server by the worktree's id (5c-2)", async () => {
  const replies = {
    'worktree.changes': { base: null, files: [] },
    'worktree.diff': {},
    'worktree.commits': [{ sha: 'a'.repeat(40), subject: 's', author: 't', at: 1 }],
    'review.add': { commentId: 'c9' }
  }
  const { backend, calls } = setup({ replies })
  const loc = { worktreeId: 'w2' }
  const commit = { kind: 'commit', sha: 'a'.repeat(40) }
  await backend.git.changes(loc)
  await backend.git.changes(loc, { kind: 'uncommitted' })
  await backend.git.diff(loc, commit)
  assert.equal((await backend.git.commits(loc)).length, 1)
  const comment = { source: commit, path: 'a.txt', side: 'new', line: 2, lineText: 'x', body: 'Why?' }
  assert.equal(await backend.review.add('w2', comment), 'c9')
  await backend.review.edit('w2', 'c9', 'Why not?', 'Why?')
  await backend.review.remove('w2', 'c9')
  await backend.review.clear('w2', 7)
  await backend.review.send('w2', 's1', 8)
  const ref = { projectId: 'p1', worktreeId: 'w2' }
  assert.deepEqual(calls, [
    // No source: the params an older server already takes.
    ['worktree.changes', ref],
    ['worktree.changes', { ...ref, source: { kind: 'uncommitted' } }],
    ['worktree.diff', { ...ref, source: commit }],
    ['worktree.commits', ref],
    ['review.add', { ...ref, ...comment }],
    ['review.edit', { ...ref, commentId: 'c9', body: 'Why not?', expected: 'Why?' }],
    ['review.remove', { ...ref, commentId: 'c9' }],
    ['review.clear', { ...ref, revision: 7 }],
    ['review.send', { ...ref, sessionId: 's1', revision: 8 }]
  ])
})

test('a worktree id the projection does not know is refused here, and nothing is sent', async () => {
  const { backend, calls } = setup()
  await assert.rejects(backend.git.dirty({ worktreeId: 'elsewhere' }), (err) => err.code === 'NOT_FOUND')
  await assert.rejects(backend.stacks.status({ worktreeId: 'elsewhere' }), (err) => err.code === 'NOT_FOUND')
  // A path is never looked up as an id.
  await assert.rejects(backend.git.discard({ worktreeId: '/r' }), (err) => err.code === 'NOT_FOUND')
  assert.deepEqual(calls, [])
})

test("same path: two rows at one path each get their own id on Discard, the stack calls and Changes", async () => {
  const { backend, calls, idMap } = setup({ replies: { 'worktree.changes': { base: null, files: [] } } })
  // A worker's main checkout at home's main checkout path (/r): its own instance and v2 id.
  // The path map still names home's row there, and must not be used.
  idMap.worktrees.km = { repoId: 'r1', worktreeId: 'km', worker: true }
  idMap.legacyByWorktree.km = 'km'
  assert.equal(idMap.worktreeByPath['/r'], PRIMARY)
  await backend.git.discard({ worktreeId: 'km' }, ['a.txt'])
  await backend.stacks.destroy({ worktreeId: 'km' })
  await backend.stacks.down({ worktreeId: 'km' })
  await backend.git.changes({ worktreeId: 'km' })
  await backend.git.discard({ worktreeId: 'wm' })
  await backend.git.discard({ worktreeId: PRIMARY }, ['b.txt'])
  assert.deepEqual(calls.map(([m, p]) => [m, p.worktreeId, p.paths]), [
    ['worktree.discard', 'km', ['a.txt']],
    ['stack.destroy', 'km', undefined],
    ['stack.down', 'km', undefined],
    ['worktree.changes', 'km', undefined],
    ['worktree.discard', 'wm', undefined],
    ['worktree.discard', 'wm', ['b.txt']]
  ])
})

test("skills go to the window's server", async () => {
  const { backend, calls } = setup({ replies: { 'skills.list': [{ name: 'review', source: 'project', kind: 'skill' }] } })
  assert.deepEqual(await backend.skills.list({ worktreeId: 'w2' }), [{ name: 'review', source: 'project', kind: 'skill' }])
  assert.deepEqual(calls, [['skills.list', { projectId: 'p1', worktreeId: 'w2' }]])
})

test("an agent's models are asked of the window's server, for the window's project (plugins A2)", async () => {
  const { backend, calls } = setup({ replies: { 'agents.models': { models: [{ id: 'qwen3-coder', label: 'qwen3-coder' }] } } })
  assert.deepEqual(await backend.agents.models('local'), [{ id: 'qwen3-coder', label: 'qwen3-coder' }])
  assert.deepEqual(calls, [['agents.models', { projectId: 'p1', provider: 'local' }]])
})

test('agents.usage asks for the window\'s project and resolves its agents', async () => {
  const agents = [{ provider: 'claude', label: 'Claude', usage: { limits: [], models: [], series: [] } }]
  const { backend, calls } = setup({ replies: { 'agents.usage': { agents } } })
  assert.deepEqual(await backend.agents.usage(), agents)
  assert.deepEqual(calls, [['agents.usage', { projectId: 'p1' }]])
})

test("a refused agents.models rejects with the server's error, untouched (the picker shows it and offers Retry)", async () => {
  const refusal = new CodedError('MODELS_UNAVAILABLE', 'Local could not be reached at its endpoint')
  const { backend, ui, reports } = setup({ replies: { 'agents.models': refusal } })
  await assert.rejects(backend.agents.models('local'), (err) => err === refusal)
  assert.deepEqual([ui, reports], [[], []], 'no dialog and no report: the caller shows it')
})

test("an empty window's agents.models rejects", async () => {
  await assert.rejects(idleBackend.agents.models('local'), /No project is open/)
})

test("the plugins' channel: the project, the welcome's plugins and capabilities, untyped <id>.* requests and events", async () => {
  let plugins
  let caps
  const hostWorktrees = {
    'r1 local': [
      { worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true },
      { worktreeId: 'k2', path: '/r-feat', repoId: 'r1', isMain: false, worker: { id: 'wk', name: 'B' } },
      { worktreeId: 'w2', path: '/r-feat', repoId: 'r1', isMain: false }
    ]
  }
  const { backend, calls, listeners, timeouts } = setup({ state: { hostWorktrees }, replies: { 'voice.settings': { hasKey: false } }, capabilities: () => caps, welcomePlugins: () => plugins })
  assert.equal(backend.plugins.projectId, 'p1')
  assert.equal(backend.plugins.welcome(), undefined, 'before the welcome')
  caps = ['mcp', 'voice']
  assert.deepEqual(backend.plugins.welcome(), { capabilities: ['mcp', 'voice'] }, 'a server older than plugins')
  plugins = [{ id: 'voice', version: '1.0.0', defaultEnabled: true }]
  assert.deepEqual(backend.plugins.welcome(), { plugins: [{ id: 'voice', version: '1.0.0', defaultEnabled: true }], capabilities: ['mcp', 'voice'] })
  assert.deepEqual(await backend.plugins.request('voice.settings', {}), { hasKey: false })
  assert.deepEqual(calls, [['voice.settings', {}]])
  const heard = []
  const off = backend.plugins.onEvent('voice.summary', (e) => heard.push(e.text))
  for (const l of listeners['voice.summary']) l({ text: 'hi' })
  off()
  assert.deepEqual(listeners['voice.summary'], [])
  // A long one's timeout (plugins E3: an environment's first boot), and a worktree's server id by its path.
  await backend.plugins.request('env.up', { worktreeId: 'w2' }, { timeoutMs: 1_800_000 })
  assert.deepEqual(timeouts.at(-1), ['env.up', 1_800_000])
  assert.equal(backend.plugins.worktreeId('/r-feat'), 'w2', "home's row when a worker's shares the path")
  assert.equal(backend.plugins.worktreeId('/r'), 'wm')
  assert.equal(backend.plugins.worktreeId('/nowhere'), undefined)
  assert.deepEqual(heard, ['hi'])
})

test("the logs come from the window's connection, by event name, until unsubscribed", () => {
  const { backend, listeners } = setup()
  const docker = []
  const offDocker = backend.docker.onLog((e) => docker.push(e.data))
  for (const l of listeners['docker.log']) l({ data: 'pulling' })
  offDocker()
  assert.deepEqual([listeners['docker.log'], docker], [[], ['pulling']])
})

test('start by instance id or by row id sends session.start with the v2 worktree, a size, the type and agent', async () => {
  const projectedAfter = [(st) => (st.terminals.s9 = { id: 's9', worktreeId: 'w2', title: 't', sessionId: 's9', status: 'idle' })]
  const { backend, calls, ui } = setup({ replies: { 'session.start': { sessionId: 's9', ptyId: 'p9' } }, projectedAfter })
  const llm = { provider: 'codex' }
  assert.equal(await backend.sessions.start({ worktreeId: 'w2' }, { id: 'review', name: 'Review', systemPrompt: '' }, llm), 's9')
  assert.deepEqual(calls[0], ['session.start', { projectId: 'p1', worktreeId: 'w2', sessionTypeId: 'review', llm, ...V2_START_SIZE }])
  // The new tab becomes the worktree's active one once the patch shows it.
  assert.deepEqual(ui, [['active', 'w2', 's9']])
  await backend.sessions.start({ worktreeId: PRIMARY })
  assert.deepEqual(calls[1], ['session.start', { projectId: 'p1', worktreeId: 'wm', ...V2_START_SIZE }])
  // A row's v2 id and the primary instance id name one row.
  await backend.sessions.start({ worktreeId: 'wm' })
  assert.deepEqual(calls[2], calls[1])
})

test('start for an unknown target resolves null and sends nothing', async () => {
  const { backend, calls } = setup()
  assert.equal(await backend.sessions.start({ worktreeId: 'nope' }), null)
  assert.equal(await backend.sessions.start({ worktreeId: 'elsewhere' }), null)
  assert.deepEqual(calls, [])
})

test('start: the id comes back even when its tab never shows up, and nothing is made active', async () => {
  const { backend, ui } = setup({ replies: { 'session.start': { sessionId: 's9', ptyId: 'p9' } } })
  assert.equal(await backend.sessions.start({ worktreeId: 'w2' }), 's9')
  assert.deepEqual(ui, [])
})

test('start, restart and close report a refusal and resolve; NOT_CONNECTED is not reported', async () => {
  const replies = {
    'session.start': new CodedError('CAPACITY', 'too many sessions'),
    'session.restart': new CodedError('NOT_CONNECTED', ''),
    'session.close': new CodedError('NOT_FOUND', 'no session')
  }
  const { backend, reports, ui } = setup({ replies })
  assert.equal(await backend.sessions.start({ worktreeId: 'w2' }), null)
  assert.equal(await backend.sessions.restart('s1'), undefined)
  assert.equal(await backend.sessions.close('s1'), undefined)
  assert.deepEqual(reports, [
    ['Could not start the session', 'CAPACITY'],
    ['Could not close the session', 'NOT_FOUND']
  ])
  // No focus after a failed restart.
  assert.deepEqual(ui, [])
  const offline = setup({ replies: { 'session.start': new CodedError('NOT_CONNECTED', '') } })
  assert.equal(await offline.backend.sessions.start({ worktreeId: 'w2' }), null)
  assert.deepEqual(offline.reports, [])
})

test('closing the last Global tab starts none: zero Global tabs is a state of its own', async () => {
  const g1 = { id: 'g1', worktreeId: '__global__', title: 'Claude', sessionId: 'g1', status: 'idle' }
  const { backend, calls, st } = setup({
    replies: { 'session.start': { sessionId: 'g2', ptyId: 'pg' } },
    state: { terminals: { g1 }, terminalOrder: { __global__: ['g1'] }, activeTerminal: { __global__: 'g1' }, globalPanelOpen: true }
  })
  // Nothing on the backend starts a Global tab by itself: only the + (startGlobal) does.
  assert.equal('openGlobal' in backend.sessions, false)
  await backend.sessions.close('g1')
  // The server's patch drops the tab: the drawer is open with none.
  st.terminalOrder = { __global__: [] }
  st.terminals = {}
  st.activeTerminal = {}
  assert.deepEqual(calls, [['session.close', { projectId: 'p1', sessionId: 'g1' }]])
  // The + starts one, once, however fast it is pressed.
  await Promise.all([backend.sessions.startGlobal(), backend.sessions.startGlobal()])
  assert.deepEqual(calls.slice(1), [['session.start', { projectId: 'p1', worktreeId: null, ...V2_START_SIZE }]])
})

test('a Global start of a session type sends its id; a double press starts one per type', async () => {
  const { backend, calls } = setup({ replies: { 'session.start': { sessionId: 'g2', ptyId: 'pg' } } })
  const review = { id: 'rev', name: 'Review', systemPrompt: 'Review it' }
  await Promise.all([backend.sessions.startGlobal(review), backend.sessions.startGlobal(review), backend.sessions.startGlobal()])
  assert.deepEqual(calls, [
    ['session.start', { projectId: 'p1', worktreeId: null, sessionTypeId: 'rev', ...V2_START_SIZE }],
    ['session.start', { projectId: 'p1', worktreeId: null, ...V2_START_SIZE }]
  ])
  await backend.sessions.startGlobal(review)
  assert.equal(calls.length, 3, 'once the first is in, the type starts another')
})

test('a failed global start rejects and clears the shared promise', async () => {
  let n = 0
  const replies = { 'session.start': () => (n++ === 0 ? new CodedError('CAPACITY', 'full') : { sessionId: 'g1', ptyId: 'pg' }) }
  const { backend, calls } = setup({ replies })
  await assert.rejects(backend.sessions.startGlobal(), { code: 'CAPACITY' })
  await backend.sessions.startGlobal()
  assert.equal(calls.length, 2)
})

test('restart sends the terminal size (or the default), then focuses', async () => {
  const { backend, calls, ui } = setup()
  await backend.sessions.restart('s1')
  await backend.sessions.restart('s2')
  assert.deepEqual(calls, [
    ['session.restart', { projectId: 'p1', sessionId: 's1', cols: 100, rows: 30 }],
    ['session.restart', { projectId: 'p1', sessionId: 's2', ...V2_START_SIZE }]
  ])
  assert.deepEqual(ui, [['focus', 's1'], ['focus', 's2']])
})

test('session commands map one to one; a rename is trimmed and an empty or unchanged one sends nothing', async () => {
  const { backend, calls } = setup({ state: { terminals: { s1: { id: 's1', worktreeId: 'w2', title: 'Same', sessionId: 's1', status: 'idle' } } } })
  await backend.sessions.close('s1')
  await backend.sessions.rename('s1', '  New  ')
  await backend.sessions.rename('s1', '   ')
  await backend.sessions.rename('s1', 'Same')
  await backend.sessions.sendPrompt('s1', 'hi', false)
  await backend.sessions.enqueue('s1', 'later')
  await backend.sessions.setQueue('s1', ['a'])
  await backend.sessions.markComplete('s1', true)
  await backend.sessions.seen('s1')
  const ref = { projectId: 'p1', sessionId: 's1' }
  assert.deepEqual(calls, [
    ['session.close', ref],
    ['session.rename', { ...ref, title: 'New' }],
    ['session.sendPrompt', { ...ref, text: 'hi' }],
    ['session.enqueue', { ...ref, text: 'later' }],
    ['session.setQueue', { ...ref, queue: ['a'] }],
    ['session.markComplete', { ...ref, complete: true }],
    ['session.seen', ref]
  ])
})

test('load, unload and unload-all address the v2 worktrees', async () => {
  const { backend, calls } = setup({ state: { loadedWorktrees: { [PRIMARY]: true, w2: true } } })
  await backend.worktrees.load(PRIMARY)
  await backend.worktrees.unload('w2')
  await backend.worktrees.unloadAll()
  assert.deepEqual(calls, [
    ['worktree.load', { projectId: 'p1', worktreeId: 'wm' }],
    ['worktree.unload', { projectId: 'p1', worktreeId: 'w2' }],
    ['worktree.unload', { projectId: 'p1', worktreeId: 'wm' }],
    ['worktree.unload', { projectId: 'p1', worktreeId: 'w2' }]
  ])
  // Fire and forget: an unknown id is reported, not rejected.
  await backend.worktrees.load('nope')
})

test('load and unload report a refusal and resolve', async () => {
  const replies = { 'worktree.load': new CodedError('BAD_REQUEST', 'load the worktree first'), 'worktree.unload': new CodedError('IN_USE', 'busy') }
  const { backend, reports } = setup({ replies })
  assert.equal(await backend.worktrees.load('w2'), undefined)
  assert.equal(await backend.worktrees.unload('w2'), undefined)
  await backend.worktrees.load('nope')
  assert.deepEqual(reports, [
    ['Could not load the worktree', 'BAD_REQUEST'],
    ['Could not unload the worktree', 'IN_USE'],
    ['Could not load the worktree', 'NOT_FOUND']
  ])
})

test('unloadAll skips stale ids, and one refusal does not stop the rest', async () => {
  const replies = { 'worktree.unload': (p) => (p.worktreeId === 'wm' ? new CodedError('IN_USE', 'busy') : null) }
  const { backend, calls, reports } = setup({ replies, state: { loadedWorktrees: { gone: true, [PRIMARY]: true, w2: true } } })
  await backend.worktrees.unloadAll()
  assert.deepEqual(calls.map(([, p]) => p.worktreeId), ['wm', 'w2'])
  assert.deepEqual(reports, [['Could not unload every worktree', 'IN_USE']])
})

test('unloadAll leaves out a worktree on an offline worker server (home cannot reach it)', async () => {
  const hostWorktrees = {
    'r1 local': [
      { worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true },
      { worktreeId: 'w2', path: '/r-feat', repoId: 'r1', isMain: false, worker: { id: 'wk', name: 'B' }, workerOffline: true }
    ]
  }
  const { backend, calls } = setup({ state: { hostWorktrees, loadedWorktrees: { [PRIMARY]: true, w2: true } } })
  await backend.worktrees.unloadAll()
  assert.deepEqual(calls.map(([, p]) => p.worktreeId), ['wm'])
})

test('create sends worktree.create and resolves the path once the mirror shows the worktree', async () => {
  const projectedAfter = [
    (st, idMap) => {
      st.project.repositories[0].worktrees.push({ id: 'w3', name: 'pr-7', path: '/r-pr-7' })
      idMap.legacyByWorktree.w3 = 'w3'
    }
  ]
  const { backend, calls } = setup({ replies: { 'worktree.create': { worktreeId: 'w3' } }, projectedAfter })
  const created = await backend.worktrees.create({ repoId: 'r1', branch: 'pr-7', createBranch: false, fromPr: 7 })
  assert.deepEqual(created, { path: '/r-pr-7', worktreeId: 'w3' })
  assert.deepEqual(calls, [['worktree.create', { projectId: 'p1', repoId: 'r1', branch: 'pr-7', createBranch: false, fromPr: 7 }]])
})

test('create sends server when given (worker servers), none when not, and returns the server it went to', async () => {
  const projectedAfter = () => [
    (st, idMap) => {
      st.project.repositories[0].worktrees.push({ id: 'w3', name: 'x', path: '/r-x' })
      idMap.legacyByWorktree.w3 = 'w3'
    }
  ]
  const auto = setup({ replies: { 'worktree.create': { worktreeId: 'w3', server: 'wk1' } }, projectedAfter: projectedAfter() })
  const created = await auto.backend.worktrees.create({ repoId: 'r1', branch: 'x', createBranch: true, server: 'auto' })
  assert.deepEqual(created, { path: '/r-x', worktreeId: 'w3', server: 'wk1' })
  assert.deepEqual(auto.calls, [['worktree.create', { projectId: 'p1', repoId: 'r1', branch: 'x', createBranch: true, server: 'auto' }]])
  const plain = setup({ replies: { 'worktree.create': { worktreeId: 'w3' } }, projectedAfter: projectedAfter() })
  assert.deepEqual(await plain.backend.worktrees.create({ repoId: 'r1', branch: 'x', createBranch: true }), { path: '/r-x', worktreeId: 'w3' })
  assert.equal(Object.hasOwn(plain.calls[0][1], 'server'), false)
})

test('workers: setAccepting sends project.setWorker, detach project.detachWorker', async () => {
  const { backend, calls } = setup({ replies: { 'project.setWorker': null, 'project.detachWorker': null } })
  assert.equal(await backend.workers.setAccepting('wk1', false), undefined)
  assert.equal(await backend.workers.detach('wk1'), undefined)
  assert.deepEqual(calls, [
    ['project.setWorker', { projectId: 'p1', workerId: 'wk1', accepting: false }],
    ['project.detachWorker', { projectId: 'p1', workerId: 'wk1' }]
  ])
})

test('create rejects with the server error, or when the worktree never shows up', async () => {
  const { backend } = setup({ replies: { 'worktree.create': new CodedError('GIT_ERROR', 'branch exists') } })
  await assert.rejects(backend.worktrees.create({ repoId: 'r1', branch: 'x', createBranch: true }), /branch exists/)
  const late = setup({ replies: { 'worktree.create': { worktreeId: 'w9' } } })
  await assert.rejects(late.backend.worktrees.create({ repoId: 'r1', branch: 'x', createBranch: true }), /has not shown up here yet/)
})

const feat = { worktreeId: 'w2', path: '/r-feat', repoId: 'r1', isMain: false, branch: 'feat' }

test('remove: declined sends nothing', async () => {
  const { backend, calls, ui } = setup({ confirms: [false] })
  await backend.worktrees.remove(feat, undefined)
  // The plugins' part (their legacyTeardown) is asked first; none has one here.
  assert.deepEqual(ui, [['part?', '/r-feat'], ['confirm', 'Delete Worktree', 'Delete Worktree']])
  assert.deepEqual(calls, [])
})

test('remove: an id no longer in the project is shown, and nothing is sent', async () => {
  const { backend, calls, ui } = setup()
  await backend.worktrees.remove({ ...feat, worktreeId: 'gone' }, undefined)
  await backend.worktrees.remove(feat, { id: 'stale', name: 'x', path: '/r-feat' })
  const shown = ['error', 'Could not delete worktree', 'This worktree is no longer in the project.']
  assert.deepEqual(ui, [shown, shown])
  assert.deepEqual(calls, [])
})

test('remove: a loaded worktree is unloaded first; a dirty one is forced', async () => {
  const { backend, calls, ui } = setup({ confirms: [true], state: { loadedWorktrees: { w2: true } } })
  await backend.worktrees.remove({ ...feat, dirty: true }, undefined)
  assert.deepEqual(ui, [['part?', '/r-feat'], ['confirm', 'Delete Worktree', 'Delete Worktree & Changes']])
  assert.deepEqual(calls, [
    ['worktree.unload', { projectId: 'p1', worktreeId: 'w2' }],
    ['worktree.remove', { projectId: 'p1', worktreeId: 'w2', force: true }]
  ])
})

test('remove: changes that appeared since the poll ask again, then force', async () => {
  let n = 0
  const replies = { 'worktree.remove': (p) => (n++ === 0 ? new CodedError('GIT_ERROR', "fatal: '/r-feat' contains modified or untracked files, use --force") : null) }
  const { backend, calls, ui } = setup({ confirms: [true, true], replies })
  await backend.worktrees.remove(feat, { id: 'w2', name: 'feat', path: '/r-feat' })
  assert.deepEqual(ui, [
    ['part?', '/r-feat'],
    ['confirm', 'Delete Worktree', 'Delete Worktree'],
    ['confirm', 'Delete Uncommitted Changes', 'Delete Changes & Worktree']
  ])
  assert.deepEqual(calls.map(([m, p]) => [m, p.force]), [['worktree.remove', false], ['worktree.remove', true]])
})

const UNCOMMITTED_ERR = () => new CodedError('GIT_ERROR', "fatal: '/r-feat' contains modified or untracked files, use --force")
const LOADED = { loadedWorktrees: { w2: true } }

test('remove: the re-ask declined sends one remove, shows nothing, and loads the worktree again', async () => {
  const { backend, calls, ui } = setup({ confirms: [true, false], state: LOADED, replies: { 'worktree.remove': UNCOMMITTED_ERR() } })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls.map(([m]) => m), ['worktree.unload', 'worktree.remove', 'worktree.load'])
  assert.ok(!ui.some(([kind]) => kind === 'error'))
})

test('remove: a failed forced retry shows its own error, and loads the worktree again', async () => {
  const replies = { 'worktree.remove': (p) => (p.force ? new CodedError('GIT_ERROR', 'permission denied') : UNCOMMITTED_ERR()) }
  const { backend, calls, ui } = setup({ confirms: [true, true], state: LOADED, replies })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls.map(([m, p]) => [m, p.force]), [
    ['worktree.unload', undefined],
    ['worktree.remove', false],
    ['worktree.remove', true],
    ['worktree.load', undefined]
  ])
  assert.deepEqual(ui.at(-1), ['error', 'Could not delete worktree', 'permission denied'])
})

test('remove: an already forced removal that git still refuses is shown, with no re-ask', async () => {
  const { backend, calls, ui } = setup({ confirms: [true, true], replies: { 'worktree.remove': UNCOMMITTED_ERR() } })
  await backend.worktrees.remove({ ...feat, dirty: true }, undefined)
  assert.deepEqual(calls.map(([m]) => m), ['worktree.remove'])
  assert.deepEqual(ui.map(([kind, title]) => [kind, title]), [['part?', '/r-feat'], ['confirm', 'Delete Worktree'], ['error', 'Could not delete worktree']])
})

test('remove: another GIT_ERROR (locked) is shown, with no re-ask; the worktree is loaded again', async () => {
  const { backend, calls, ui } = setup({ confirms: [true, true], state: LOADED, replies: { 'worktree.remove': new CodedError('GIT_ERROR', "fatal: '/r-feat' is locked") } })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls.map(([m]) => m), ['worktree.unload', 'worktree.remove', 'worktree.load'])
  assert.deepEqual(ui.at(-1), ['error', 'Could not delete worktree', "fatal: '/r-feat' is locked"])
  assert.equal(ui.filter(([kind]) => kind === 'confirm').length, 1)
})

test('remove: any other failure is shown in a dialog, the worktree is loaded again, and it resolves', async () => {
  // A failed reload is ignored: the removal's error is the one shown.
  const replies = { 'worktree.remove': new CodedError('IN_USE', 'loaded in Other'), 'worktree.load': new CodedError('GIT_ERROR', 'x') }
  const { backend, calls, ui } = setup({ confirms: [true], state: LOADED, replies })
  await backend.worktrees.remove(feat, undefined)
  assert.equal(calls.at(-1)[0], 'worktree.load')
  assert.deepEqual(ui.at(-1), ['error', 'Could not delete worktree', 'loaded in Other'])
})

test('remove: a failed unload is shown, and nothing is loaded again', async () => {
  const { backend, calls, ui } = setup({ confirms: [true], state: LOADED, replies: { 'worktree.unload': new CodedError('IN_USE', 'busy') } })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls.map(([m]) => m), ['worktree.unload'])
  assert.deepEqual(ui.at(-1), ['error', 'Could not delete worktree', 'busy'])
})

// A server that runs the environments and the stacks (5a): any server, Local or not.
const MACHINE_CAPS = { capabilities: ['mcp', 'docker', 'env', 'stacks'] }

test("remove on a server with env and stacks: the stack and the VM go after the unload, before git's removal (4c's order)", async () => {
  const { backend, calls, ui } = setup({ ...MACHINE_CAPS, confirms: [true], state: LOADED, machine: { env: 'twb-feat-abc123', stack: 'r-feat' } })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(ui[0], ['part?', '/r-feat'])
  assert.equal(ui[1][0], 'confirm+stack')
  assert.match(ui[1][2], /Its Docker environment \(Colima VM “twb-feat-abc123”\) and all its data will also be deleted\./)
  assert.deepEqual(calls, [
    ['worktree.unload', { projectId: 'p1', worktreeId: 'w2' }],
    ['stack.sh destroy', '/r-feat', 'r-feat'],
    ['colima delete', '/r-feat'],
    ['worktree.remove', { projectId: 'p1', worktreeId: 'w2', force: false }]
  ])
})

test('remove on a server with env and stacks: declined tears nothing down; the stack box unticked keeps the stack', async () => {
  const declined = setup({ ...MACHINE_CAPS, confirms: [false], machine: { env: 'twb-x', stack: 'r-feat' } })
  await declined.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(declined.calls, [])
  const unticked = setup({ ...MACHINE_CAPS, confirms: [true], machine: { env: 'twb-x', stack: 'r-feat', ticked: false } })
  await unticked.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(unticked.calls.map(([m]) => m), ['colima delete', 'worktree.remove'])
  // No VM and no stack: only git's removal.
  const bare = setup({ ...MACHINE_CAPS, confirms: [true] })
  await bare.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(bare.calls.map(([m]) => m), ['worktree.remove'])
})

test('remove on a server with env and stacks: a fresh check finds changes the poll missed, and asks before anything is destroyed', async () => {
  // Declined: nothing is unloaded, destroyed or removed.
  const declined = setup({ ...MACHINE_CAPS, confirms: [true, false], state: LOADED, machine: { env: 'twb-x', stack: 'r-feat', dirty: true } })
  await declined.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(declined.calls, [])
  assert.deepEqual(declined.ui.slice(2), [['git status', '/r-feat'], ['confirm', 'Delete Uncommitted Changes', 'Delete Changes & Worktree']])
  // Accepted: the teardown, then a forced removal (no second ask).
  const accepted = setup({ ...MACHINE_CAPS, confirms: [true, true], machine: { env: 'twb-x', dirty: true } })
  await accepted.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(accepted.calls.map(([m, p]) => [m, p?.force]), [['colima delete', undefined], ['worktree.remove', true]])
  assert.equal(accepted.ui.filter(([kind]) => kind === 'confirm').length, 1)
})

test('remove on a server with env and stacks: no fresh check when nothing would be destroyed, or the poll already said dirty', async () => {
  const bare = setup({ ...MACHINE_CAPS, confirms: [true], machine: { dirty: true } })
  await bare.backend.worktrees.remove(feat, undefined)
  assert.ok(!bare.ui.some(([kind]) => kind === 'git status'))
  const polled = setup({ ...MACHINE_CAPS, confirms: [true], machine: { env: 'twb-x', dirty: true } })
  await polled.backend.worktrees.remove({ ...feat, dirty: true }, undefined)
  assert.ok(!polled.ui.some(([kind]) => kind === 'git status'))
  assert.deepEqual(polled.calls.map(([m, p]) => [m, p?.force]), [['colima delete', undefined], ['worktree.remove', true]])
})

test('remove on a server with env and stacks that fails after the teardown: loaded again, and the error says the stack and VM are gone', async () => {
  const replies = { 'worktree.remove': new CodedError('GIT_ERROR', "fatal: '/r-feat' is locked") }
  const { backend, calls, ui } = setup({ ...MACHINE_CAPS, confirms: [true], state: LOADED, replies, machine: { env: 'twb-x', stack: 'r-feat' } })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls.map(([m]) => m), ['worktree.unload', 'stack.sh destroy', 'colima delete', 'worktree.remove', 'worktree.load'])
  assert.deepEqual(ui.at(-1), ['error', 'Could not delete worktree', "fatal: '/r-feat' is locked Its dev stack and its VM were already removed."])
  // A failed unload comes before any teardown: nothing to add.
  const unload = setup({ ...MACHINE_CAPS, confirms: [true], state: LOADED, replies: { 'worktree.unload': new CodedError('IN_USE', 'busy') }, machine: { env: 'twb-x' } })
  await unload.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(unload.ui.at(-1), ['error', 'Could not delete worktree', 'busy'])
})

test('remove on a server with env and stacks: every teardown step gets the backend doing the remove', async () => {
  const { backend, owners } = setup({ ...MACHINE_CAPS, confirms: [true], machine: { env: 'twb-x', stack: 'r-feat' } })
  await backend.worktrees.remove(feat, undefined)
  assert.equal(owners.length, 4)
  for (const owner of owners) assert.equal(owner, backend)
})

test('remove on a server with env and stacks: a fresh dirty check that fails (a timeout) deletes nothing and says why', async () => {
  const machine = { env: 'twb-x', stack: 'r-feat', dirty: new Error('The server did not answer in time.') }
  const { backend, calls, ui } = setup({ ...MACHINE_CAPS, confirms: [true], state: LOADED, machine })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls, [])
  assert.deepEqual(ui.at(-1), ['error', 'Could not delete worktree', 'The server did not answer in time.'])
})

test('tornDownNote names what is already gone', () => {
  assert.equal(tornDownNote(false, false), '')
  assert.equal(tornDownNote(true, false), ' Its dev stack was already removed.')
  assert.equal(tornDownNote(false, true), ' Its VM was already removed.')
})

test("remove on a server without stacks never looks at the stack, not even on the Local entry; the plugins' part is asked, and none adds nothing", async () => {
  for (const options of [{ capabilities: ['mcp', 'local'], localEntry: true }, { capabilities: ['mcp'], localEntry: true }, {}]) {
    const { backend, calls, ui } = setup({ ...options, confirms: [true], machine: { stack: 'r-feat' } })
    await backend.worktrees.remove(feat, undefined)
    assert.deepEqual(ui, [['part?', '/r-feat'], ['confirm', 'Delete Worktree', 'Delete Worktree']])
    assert.deepEqual(calls.map(([m]) => m), ['worktree.remove'])
  }
})

// A server that tears down itself (plugins E1): the plan in the confirm, the chosen ids with the request.
const TEARDOWN_CAPS = { capabilities: ['mcp', 'docker', 'env', 'stacks', 'worktreeTeardown'] }
const ITEMS = [
  { id: 'stack:destroy', label: 'Tear down the dev stack “trek-r-feat” (drops its databases)', checked: true },
  { id: 'env:destroy', label: "Stop and delete this worktree's Colima VM “twb-x”", checked: true }
]

test('remove on a server with worktreeTeardown: the plan in the confirm, the chosen ids with worktree.remove; the window tears nothing down itself', async () => {
  const { backend, calls, ui, timeouts } = setup({ ...TEARDOWN_CAPS, confirms: [true], state: LOADED, replies: { 'worktree.teardownPlan': { items: ITEMS } }, machine: { env: 'twb-x', stack: 'r-feat' } })
  await backend.worktrees.remove(feat, undefined)
  assert.deepEqual(calls, [
    ['worktree.teardownPlan', { projectId: 'p1', worktreeId: 'w2', op: 'remove' }],
    ['worktree.unload', { projectId: 'p1', worktreeId: 'w2' }],
    ['worktree.remove', { projectId: 'p1', worktreeId: 'w2', force: false, teardown: ['stack:destroy', 'env:destroy'] }]
  ])
  const asked = ui.find((u) => u[0] === 'confirm+plan')
  assert.deepEqual([asked[1], asked[3]], ['Delete Worktree', ['stack:destroy', 'env:destroy']])
  assert.doesNotMatch(asked[2], /Colima VM/, 'the VM is an item, not the detail')
  assert.ok(!ui.some(([kind]) => kind === 'part?' || kind === 'git status'))
  assert.deepEqual(timeouts.filter(([m]) => m === 'worktree.remove'), [['worktree.remove', TEARDOWN_REQUEST_TIMEOUT_MS]])
})

test('remove on a server with worktreeTeardown: unticked sends no teardown; git refusing the changes asks, then forces with the same ids; a failed plan deletes nothing', async () => {
  const unticked = setup({ ...TEARDOWN_CAPS, confirms: [true], replies: { 'worktree.teardownPlan': { items: ITEMS } }, machine: { ticked: false } })
  await unticked.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(unticked.calls.at(-1), ['worktree.remove', { projectId: 'p1', worktreeId: 'w2', force: false }])
  assert.deepEqual(unticked.timeouts.filter(([m]) => m === 'worktree.remove'), [], 'no teardown: the usual timeout')
  const dirty = new CodedError('GIT_ERROR', '/r-feat has modified or untracked files; nothing was torn down', { reason: 'dirty' })
  let n = 0
  const refused = setup({ ...TEARDOWN_CAPS, confirms: [true, true], replies: { 'worktree.teardownPlan': { items: ITEMS }, 'worktree.remove': () => (n++ === 0 ? dirty : null) } })
  await refused.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(refused.calls.filter(([m]) => m === 'worktree.remove').map(([, p]) => [p.force, p.teardown]), [[false, ['stack:destroy', 'env:destroy']], [true, ['stack:destroy', 'env:destroy']]])
  assert.deepEqual(refused.ui.filter(([kind]) => kind === 'confirm').map((u) => u[1]), ['Delete Uncommitted Changes'])
  const broken = setup({ ...TEARDOWN_CAPS, confirms: [true], replies: { 'worktree.teardownPlan': new CodedError('NOT_FOUND', 'No worktree') } })
  await broken.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(broken.calls.map(([m]) => m), ['worktree.teardownPlan'])
  assert.deepEqual(broken.ui.at(-1), ['error', 'Could not delete worktree', 'No worktree'])
})

test('remove on a server with worktreeTeardown: a failure after the teardown says what was torn down; changes that appeared during it are forced without tearing down again', async () => {
  const locked = new CodedError('GIT_ERROR', "fatal: '/r-feat' is locked", { tornDown: [ITEMS[0].label, ITEMS[1].label] })
  const after = setup({ ...TEARDOWN_CAPS, confirms: [true], replies: { 'worktree.teardownPlan': { items: ITEMS }, 'worktree.remove': locked } })
  await after.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(after.ui.at(-1), ['error', 'Could not delete worktree', `fatal: '/r-feat' is locked The teardown had already run and is not undone: ${ITEMS[0].label}; ${ITEMS[1].label}.`])
  // The teardown's own failure already names what was done.
  const own = new CodedError('TOOL_ERROR', "Couldn't stop it: no (already done: X)", { reason: 'teardown', tornDown: ['X'] })
  const failed = setup({ ...TEARDOWN_CAPS, confirms: [true], replies: { 'worktree.teardownPlan': { items: ITEMS }, 'worktree.remove': own } })
  await failed.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(failed.ui.at(-1), ['error', 'Could not delete worktree', `${own.message}. Untick it in the confirm to go ahead without it.`], 'and how to go ahead without it')
  // git refused files that appeared while the items ran: the forced retry sends none of them again.
  const appeared = new CodedError('GIT_ERROR', "fatal: '/r-feat' contains modified or untracked files, use --force", { reason: 'dirty', tornDown: [ITEMS[0].label] })
  let n = 0
  const retried = setup({ ...TEARDOWN_CAPS, confirms: [true, true], replies: { 'worktree.teardownPlan': { items: ITEMS }, 'worktree.remove': () => (n++ === 0 ? appeared : null) } })
  await retried.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(retried.calls.filter(([m]) => m === 'worktree.remove').map(([, p]) => p), [
    { projectId: 'p1', worktreeId: 'w2', force: false, teardown: ['stack:destroy', 'env:destroy'] },
    { projectId: 'p1', worktreeId: 'w2', force: true }
  ])
  assert.ok(!retried.ui.some(([kind]) => kind === 'error'))
})

test('remove and repos show the NOT_CONNECTED hint and resolve', async () => {
  const offline = new CodedError('NOT_CONNECTED', '')
  const replies = { 'worktree.remove': offline, 'server.addRepo': offline, 'repo.remove': offline }
  const { backend, ui } = setup({ confirms: [true, '/x', true], replies })
  await backend.worktrees.remove(feat, undefined)
  await backend.repos.add()
  await backend.repos.remove(repo())
  const errors = ui.filter(([kind]) => kind === 'error').map(([, , message]) => message)
  assert.deepEqual(errors, ['Not connected to the server', 'Not connected to the server', 'Not connected to the server'])
})

test('setOrder converts the Sidebar\'s id keys and sends the one settings write', async () => {
  const { backend, calls } = setup()
  await backend.worktrees.setOrder(['id:w2', 'id:wm', 'id:nope', 'local /r'])
  assert.deepEqual(calls, [['project.updateSettings', { projectId: 'p1', settings: { worktreeOrder: ['r1 id:w2', 'r1 id:wm'] } }]])
  await backend.worktrees.setOrder([])
  assert.deepEqual(calls[1][1].settings, { worktreeOrder: null })
  // Keys none of which map send nothing (rather than clearing the order).
  await backend.worktrees.setOrder(['id:nope'])
  assert.equal(calls.length, 2)
})

test("setOrder: a drag while a worker isn't connected keeps that worker's saved places (unknown id and path entries, in place)", async () => {
  const { backend, calls, idMap } = setup()
  // The server's order now (the projection's, path entries that named rows already in the id form): k1 and the
  // path entry are a worker's rows that aren't listed yet.
  idMap.serverOrder = ['r1 id:wm', 'r1 id:k1', 'r1 /worker/only', 'r1 id:w2', 'r9 id:k2']
  // The drag lists only what shows (and may carry the unknown id key the Sidebar ranked): w2 moves above wm.
  await backend.worktrees.setOrder(['id:w2', 'id:wm', 'id:k1'])
  assert.deepEqual(calls, [['project.updateSettings', { projectId: 'p1', settings: { worktreeOrder: ['r1 id:w2', 'r1 id:k1', 'r1 /worker/only', 'r1 id:wm', 'r9 id:k2'] } }]])
  // A row new to the order goes after everything kept.
  idMap.serverOrder = ['r1 id:k1', 'r1 id:wm']
  await backend.worktrees.setOrder(['id:wm', 'id:w2'])
  assert.deepEqual(calls[1][1].settings.worktreeOrder, ['r1 id:k1', 'r1 id:wm', 'r1 id:w2'])
  // No keys still clears it; keys none of which map still send nothing.
  await backend.worktrees.setOrder([])
  assert.deepEqual(calls[2][1].settings, { worktreeOrder: null })
  await backend.worktrees.setOrder(['id:k1'])
  assert.equal(calls.length, 3)
})

test('writeOrder sends the server-form order as it is, entries no row matches included', async () => {
  const { backend, calls } = setup()
  await backend.worktrees.writeOrder(['r1 id:w2', 'r1 /worker/only', 'r9 id:k1'])
  assert.deepEqual(calls, [['project.updateSettings', { projectId: 'p1', settings: { worktreeOrder: ['r1 id:w2', 'r1 /worker/only', 'r9 id:k1'] } }]])
  await assert.rejects(idleBackend.worktrees.writeOrder(['r1 id:w2']))
})

test('git: rows come from the mirror; the rest address the row by its id', async () => {
  const { backend, calls } = setup({ replies: { 'repo.listBranches': ['main'], 'worktree.changes': { base: 'main', files: [] }, 'worktree.diff': {} } })
  assert.deepEqual(await backend.git.listWorktrees('r1'), [{ worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true }])
  assert.deepEqual(await backend.git.listBranches('r1'), ['main'])
  assert.deepEqual(await backend.git.changes({ worktreeId: 'w2' }), { base: 'main', files: [] })
  await backend.git.diff({ worktreeId: PRIMARY })
  await backend.git.pull({ worktreeId: 'w2' }, 'feat')
  await backend.git.push({ worktreeId: 'w2' }, 'feat')
  assert.deepEqual(calls, [
    ['repo.listBranches', { projectId: 'p1', repoId: 'r1' }],
    ['worktree.changes', { projectId: 'p1', worktreeId: 'w2' }],
    ['worktree.diff', { projectId: 'p1', worktreeId: 'wm' }],
    ['worktree.pull', { projectId: 'p1', worktreeId: 'w2' }],
    ['worktree.push', { projectId: 'p1', worktreeId: 'w2', setUpstream: true }]
  ])
  await assert.rejects(backend.git.changes({ worktreeId: 'gone' }), { code: 'NOT_FOUND' })
  await assert.rejects(backend.git.pull({ worktreeId: 'gone' }, 'x'), { code: 'NOT_FOUND' })
  await assert.rejects(backend.git.push({ worktreeId: 'gone' }, 'x'), { code: 'NOT_FOUND' })
})

test('branch data: custom tags send the whole list; a note carries what it started from; empty clears', async () => {
  const state = { project: { name: 'p', version: 3, repositories: [repo({ branchCustomTags: { feat: ['a'] } })], globalSessions: [] } }
  const { backend, calls } = setup({ state })
  await backend.branch.setCustomTag('r1', 'feat', 'b', true)
  await backend.branch.setCustomTag('r1', 'feat', 'a', false)
  await backend.branch.setNote('r1', 'feat', 'new', 'old')
  await backend.branch.setNote('r1', 'feat', '', null)
  await backend.branch.setNote('r1', 'feat', 'x')
  await backend.branch.setTag('r1', 'feat', null)
  await backend.branch.setTicket('r1', 'feat', 'TOW-1')
  await backend.branch.setPullRequest('r1', 'feat', 'https://github.com/o/r/pull/1')
  const ref = { projectId: 'p1', repoId: 'r1', branch: 'feat' }
  assert.deepEqual(calls, [
    ['branch.setCustomTags', { ...ref, customTags: ['a', 'b'] }],
    ['branch.setCustomTags', { ...ref, customTags: null }],
    ['branch.setNote', { ...ref, note: 'new', expected: 'old' }],
    ['branch.setNote', { ...ref, note: null, expected: null }],
    ['branch.setNote', { ...ref, note: 'x' }],
    ['branch.setTag', { ...ref, tag: null }],
    ['branch.setTicket', { ...ref, ticket: 'TOW-1' }],
    ['branch.setPr', { ...ref, pr: 'https://github.com/o/r/pull/1' }]
  ])
})

test('history.list asks for a branch page, with `before` only when given', async () => {
  const { backend, calls } = setup({ replies: { 'history.list': { events: [], more: false } } })
  assert.deepEqual(await backend.history.list('r1', 'feat'), { events: [], more: false })
  await backend.history.list('r1', 'feat', 'e9')
  const ref = { projectId: 'p1', repoId: 'r1', branch: 'feat' }
  assert.deepEqual(calls, [['history.list', ref], ['history.list', { ...ref, before: 'e9' }]])
})

test("history.onRecorded forwards only this window's project's entries, until unsubscribed", () => {
  const { backend, listeners } = setup()
  const got = []
  const off = backend.history.onRecorded((e) => got.push(e.id))
  for (const l of listeners['history.added']) {
    l({ projectId: 'other', event: { id: 'x' } })
    l({ projectId: 'p1', event: { id: 'e1' } })
  }
  off()
  assert.deepEqual(listeners['history.added'], [])
  assert.deepEqual(got, ['e1'])
})

test('repos.add registers the typed path with the server, then adds the registered path', async () => {
  const { backend, calls, ui } = setup({ confirms: ['/b/sub'], replies: { 'server.addRepo': { repoId: 'srv-b' }, 'repo.add': { repoId: 'r2' } } })
  await backend.repos.add()
  assert.deepEqual(calls, [
    ['server.addRepo', { path: '/b/sub' }],
    ['repo.add', { projectId: 'p1', path: '/b' }]
  ])
  assert.deepEqual(ui, [['prompt']])
})

test('repos.add: cancelled sends nothing; a refusal is shown', async () => {
  const cancelled = setup()
  await cancelled.backend.repos.add()
  assert.deepEqual(cancelled.calls, [])
  const denied = setup({ confirms: ['/x'], replies: { 'server.addRepo': new CodedError('PATH_DENIED', '/x is outside the allowed roots') } })
  await denied.backend.repos.add()
  assert.deepEqual(denied.ui.at(-1), ['error', 'Could not add the repository', '/x is outside the allowed roots'])
})

test('repos.add: a registration not visible yet is shown, and repo.add is not sent', async () => {
  const { backend, calls, ui } = setup({ confirms: ['/c'], replies: { 'server.addRepo': { repoId: 'srv-c' } } })
  await backend.repos.add()
  assert.deepEqual(calls.map(([m]) => m), ['server.addRepo'])
  assert.deepEqual(ui.at(-1), ['error', 'Could not add the repository', "Registered on the server but it isn't visible here yet — try again."])
})

test('repos.add: a refused repo.add after the registration is shown', async () => {
  const replies = { 'server.addRepo': { repoId: 'srv-b' }, 'repo.add': new CodedError('CONFLICT', 'already in the project') }
  const { backend, ui } = setup({ confirms: ['/b'], replies })
  await backend.repos.add()
  assert.deepEqual(ui.at(-1), ['error', 'Could not add the repository', 'already in the project'])
})

test('repos.remove: a block is shown; confirmed sends repo.remove', async () => {
  const blocked = setup()
  await blocked.backend.repos.remove({ id: 'blocked', name: 'b', path: '/b', worktrees: [] })
  assert.deepEqual(blocked.ui, [['error', "Can't remove b", 'It has live sessions.']])
  assert.deepEqual(blocked.calls, [])
  const { backend, calls } = setup({ confirms: [true] })
  await backend.repos.remove(repo())
  assert.deepEqual(calls, [['repo.remove', { projectId: 'p1', repoId: 'r1' }]])
})

test('repos.remove: a refusal is shown and resolves', async () => {
  const { backend, ui } = setup({ confirms: [true], replies: { 'repo.remove': new CodedError('IN_USE', 'sessions are running') } })
  await backend.repos.remove(repo())
  assert.deepEqual(ui.at(-1), ['error', "Can't remove r", 'sessions are running'])
})

test('errors: show and report reach the dialogs; NOT_CONNECTED and anything after leave stay quiet', () => {
  const flags = { left: false }
  const { backend, ui, reports } = setup({ left: () => flags.left })
  backend.errors.show('Could not save the note', 'details')
  backend.errors.report('Git pull failed', new CodedError('GIT_ERROR', 'no upstream'))
  backend.errors.report('Git pull failed', new CodedError('NOT_CONNECTED', ''))
  assert.deepEqual(ui, [['error', 'Could not save the note', 'details']])
  assert.deepEqual(reports, [['Git pull failed', 'GIT_ERROR']])
  assert.equal(backend.errors.inline(new CodedError('CAPACITY', 'too many sessions')), 'too many sessions')
  assert.equal(backend.errors.inline(new CodedError('NOT_CONNECTED', '')), null)
  flags.left = true
  assert.equal(backend.errors.inline(new CodedError('CAPACITY', 'too many sessions')), null)
  backend.errors.show('Could not save the note', 'details')
  backend.errors.report('Git pull failed', new CodedError('GIT_ERROR', 'no upstream'))
  backend.errors.promptFailed('Could not send the prompt', new CodedError('NOT_CONNECTED', ''), 'fix it')
  assert.equal(ui.length, 1)
  assert.equal(reports.length, 1)
})

test('errors.promptFailed goes through the edit reporter with the prompt wording, and shows the prompt', () => {
  const { backend, reports, ui } = setup()
  backend.errors.promptFailed('Could not send the prompt', new CodedError('NOT_CONNECTED', ''), 'fix it')
  assert.deepEqual(reports, [
    ['Could not send the prompt', 'NOT_CONNECTED', withPromptText(PROMPT_NOT_CONFIRMED, 'fix it')]
  ])
  backend.errors.promptFailed('Could not send the prompt', new CodedError('NOT_FOUND', 'no such session'), 'fix it')
  assert.deepEqual(ui.at(-1), ['error', 'Could not send the prompt', 'no such session\n\nThe prompt was:\n\nfix it'])
})

test('start, a Global start and create wait for the rev their response reports', async () => {
  const rev = { topic: 'project:p1', rev: 41 }
  const replies = { 'session.start': { sessionId: 's9', ptyId: 'p9' }, 'worktree.create': { worktreeId: 'w2' } }
  const revs = { 'session.start': rev, 'worktree.create': { ...rev, rev: 42 } }
  const { backend, waits } = setup({ replies, revs })
  await backend.sessions.start({ worktreeId: 'w2' })
  await backend.sessions.startGlobal()
  await backend.worktrees.create({ repoId: 'r1', branch: 'feat', createBranch: false })
  assert.deepEqual(waits, [rev, rev, { ...rev, rev: 42 }])
  // An older server reports none: the wait has no rev, as before.
  const old = setup({ replies })
  await old.backend.sessions.start({ worktreeId: 'w2' })
  assert.deepEqual(old.waits, [null])
})

test('setNote resolves once the mirror holds the save; without a rev it waits for nothing', async () => {
  const rev = { topic: 'project:p1', rev: 7 }
  const { backend, waits } = setup({ revs: { 'branch.setNote': rev } })
  await backend.branch.setNote('r1', 'feat', 'new', 'old')
  assert.deepEqual(waits, [rev])
  const old = setup()
  await old.backend.branch.setNote('r1', 'feat', 'new', 'old')
  assert.deepEqual(old.waits, [])
})

test('remove: a refusal the server marks dirty asks again, whatever language git spoke', async () => {
  let n = 0
  const dirty = new CodedError('GIT_ERROR', "fatal: '/r-feat' contient des fichiers modifiés", { reason: 'dirty' })
  const replies = { 'worktree.remove': () => (n++ === 0 ? dirty : null) }
  const { backend, calls, ui } = setup({ confirms: [true, true], replies })
  await backend.worktrees.remove(feat, { id: 'w2', name: 'feat', path: '/r-feat' })
  assert.deepEqual(ui.filter(([kind]) => kind === 'confirm').map(([, title]) => title), ['Delete Worktree', 'Delete Uncommitted Changes'])
  assert.deepEqual(calls.map(([m, p]) => [m, p.force]), [['worktree.remove', false], ['worktree.remove', true]])
})

test('rename sends the title it started from; a CONFLICT says the session was renamed elsewhere', async () => {
  const st = { terminals: { s1: { id: 's1', worktreeId: 'w2', title: 'Old', sessionId: 's1', status: 'idle' } } }
  const { backend, calls } = setup({ state: st })
  await backend.sessions.rename('s1', ' New ', 'Old')
  await backend.sessions.rename('s1', 'Newer')
  assert.deepEqual(calls, [
    ['session.rename', { projectId: 'p1', sessionId: 's1', title: 'New', expected: 'Old' }],
    ['session.rename', { projectId: 'p1', sessionId: 's1', title: 'Newer' }]
  ])
  const conflict = setup({ state: st, replies: { 'session.rename': new CodedError('CONFLICT', 'title changed since you read it') } })
  await assert.rejects(conflict.backend.sessions.rename('s1', 'New', 'Old'), (err) => {
    assert.equal(err.code, 'CONFLICT')
    assert.equal(err.message, 'The session was renamed elsewhere meanwhile, so “New” was not saved.')
    return true
  })
})

test('dequeue: session.dequeue where the server has it; otherwise the queue without the item, if it is still there', async () => {
  const state = { terminalQueues: { s1: ['a', 'b', 'c'] } }
  const { backend, calls } = setup({ state, capabilities: ['dequeue'] })
  await backend.sessions.dequeue('s1', 1, 'b')
  assert.deepEqual(calls, [['session.dequeue', { projectId: 'p1', sessionId: 's1', index: 1, expected: 'b' }]])
  const old = setup({ state, capabilities: [] })
  await old.backend.sessions.dequeue('s1', 1, 'b')
  await old.backend.sessions.dequeue('s1', 1, 'stale')
  assert.deepEqual(old.calls, [['session.setQueue', { projectId: 'p1', sessionId: 's1', queue: ['a', 'c'] }]])
})

test('dismissDecision sends session.dismissDecision where the server has decisions', async () => {
  const { backend, calls } = setup({ capabilities: ['decisions'] })
  await backend.sessions.dismissDecision('s1')
  assert.deepEqual(calls, [['session.dismissDecision', { projectId: 'p1', sessionId: 's1' }]])
  const old = setup({ capabilities: [] })
  await old.backend.sessions.dismissDecision('s1')
  assert.deepEqual(old.calls, [])
})

// ---- Promote to primary and its reverse (5e) ----

const PLAN = {
  branch: 'feat', mainPath: '/r', worktreeId: 'w2', mainBranch: 'main', dirty: true, loaded: false, otherLoaded: false,
  sessions: [{ title: 'Claude 1', provider: 'claude', carried: true }], reviewComments: 0, reviewCarried: false,
  ignored: [], ignoredCount: 0, hiddenChanges: [], hiddenChangesCount: 0
}
const FEAT = { worktreeId: 'w2', path: '/r-feat', repoId: 'r1', branch: 'feat', isMain: false }

test('worktrees.promote: the plan, the confirm, the stack and VM, then worktree.promote (slow)', async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: ['s1'], notes: [] }) }
  const { backend, calls, ui, timeouts } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks', 'env'], machine: { stack: 'feat', env: 'trek-feat' } })
  const outcome = await backend.worktrees.promote(FEAT, undefined)
  assert.deepEqual(outcome, { outcome: 'promoted', worktreeId: 'wm' })
  assert.deepEqual(calls.map((c) => c[0]), ['worktree.promote', 'stack.sh destroy', 'colima delete', 'worktree.promote'])
  assert.deepEqual(calls[0][1], { projectId: 'p1', worktreeId: 'w2', dryRun: true })
  assert.deepEqual(calls[3][1], { projectId: 'p1', worktreeId: 'w2' })
  const confirm = ui.find((u) => u[0] === 'confirm+stack')
  assert.equal(confirm[1], 'Promote to Primary')
  assert.match(confirm[2], /“feat” will be checked out in the main checkout at \/r \(now on main\)/)
  assert.match(confirm[2], /Colima VM “trek-feat”/)
  assert.ok(timeouts.some(([m]) => m === 'worktree.promote'))
})

test("remove and promote on a server with worktreeTeardown (plugins E3): the plan's unplanned participants go to the confirm; a server before E3 sends none", async () => {
  const removing = setup({ ...TEARDOWN_CAPS, confirms: [true], replies: { 'worktree.teardownPlan': { items: ITEMS.slice(0, 1), unplanned: ['env'] } } })
  await removing.backend.worktrees.remove(feat, undefined)
  assert.deepEqual(removing.ui.find((u) => u[0] === 'confirm+plan').slice(3), [['stack:destroy'], ['env']])
  const old = setup({ ...TEARDOWN_CAPS, confirms: [true], replies: { 'worktree.teardownPlan': { items: ITEMS } } })
  await old.backend.worktrees.remove(feat, undefined)
  assert.equal(old.ui.find((u) => u[0] === 'confirm+plan').length, 4, 'no unplanned')
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: [], notes: [] }), 'worktree.teardownPlan': { items: [], unplanned: ['env'] } }
  const promoting = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks', 'env', 'worktreeTeardown'] })
  assert.deepEqual(await promoting.backend.worktrees.promote(FEAT, undefined), { outcome: 'promoted', worktreeId: 'wm' })
  assert.deepEqual(promoting.ui.find((u) => u[0] === 'confirm+plan').slice(3), [[], ['env']])
})

test('worktrees.promote on a server with worktreeTeardown: the plan, then one worktree.promote with the chosen ids; the window tears nothing down', async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: ['s1'], notes: [] }), 'worktree.teardownPlan': { items: ITEMS } }
  const { backend, calls, ui } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks', 'env', 'worktreeTeardown'], machine: { stack: 'feat', env: 'trek-feat' } })
  assert.deepEqual(await backend.worktrees.promote(FEAT, undefined), { outcome: 'promoted', worktreeId: 'wm' })
  assert.deepEqual(calls.map((c) => c[0]), ['worktree.promote', 'worktree.teardownPlan', 'worktree.promote'])
  assert.deepEqual(calls[1][1], { projectId: 'p1', worktreeId: 'w2', op: 'promote' })
  assert.deepEqual(calls[2][1], { projectId: 'p1', worktreeId: 'w2', teardown: ['stack:destroy', 'env:destroy'] })
  const asked = ui.find((u) => u[0] === 'confirm+plan')
  assert.equal(asked[1], 'Promote to Primary')
  assert.doesNotMatch(asked[2], /Colima VM/)
})

test('worktrees.promote on a server with worktreeTeardown: a failure after the teardown says what was torn down; the teardown failing says nothing was promoted', async () => {
  const promoteFails = (err) => ({ 'worktree.promote': (p) => (p.dryRun ? PLAN : err), 'worktree.teardownPlan': { items: ITEMS } })
  const caps = ['promote', 'worktreeTeardown']
  // The main checkout changed while the items ran: the re-check refuses it, after them.
  const changed = new CodedError('CONFLICT', 'the main checkout /r has uncommitted changes; commit or stash them there first', { tornDown: [ITEMS[0].label, ITEMS[1].label] })
  const after = setup({ replies: promoteFails(changed), confirms: [true], capabilities: caps })
  assert.equal((await after.backend.worktrees.promote(FEAT, undefined)).outcome, 'failed')
  const shown = after.ui.find((u) => u[0] === 'error')
  assert.equal(shown[1], 'Could not promote worktree')
  assert.equal(shown[2], `${changed.message} The teardown had already run and is not undone: ${ITEMS[0].label}; ${ITEMS[1].label}.`)
  // Nothing torn down (the box unticked, or a busy worktree refused first): the error as it is.
  const lock = new CodedError('CONFLICT', 'another promote is changing /r right now; try again once it is done')
  const plain = setup({ replies: promoteFails(lock), confirms: [true], capabilities: caps, machine: { ticked: false } })
  await plain.backend.worktrees.promote(FEAT, undefined)
  assert.equal(plain.ui.find((u) => u[0] === 'error')[2], lock.message)
  const busy = setup({ replies: promoteFails(new CodedError('CONFLICT', 'this worktree is busy: removing it; try again once it is done')), confirms: [true], capabilities: caps })
  await busy.backend.worktrees.promote(FEAT, undefined)
  assert.equal(busy.ui.find((u) => u[0] === 'error')[2], 'this worktree is busy: removing it; try again once it is done')
  // The teardown's own failure: its text names what was done.
  const own = new CodedError('TOOL_ERROR', "Couldn't stop and delete this worktree's Colima VM “twb-x”: exit 1 (already done: Tear down the dev stack “trek-r-feat” (drops its databases))", { reason: 'teardown', tornDown: [ITEMS[0].label] })
  const broke = setup({ replies: promoteFails(own), confirms: [true], capabilities: caps })
  const outcome = await broke.backend.worktrees.promote(FEAT, undefined)
  const error = `The teardown before the promote failed: ${own.message}. Nothing was promoted.`
  assert.deepEqual(outcome, { outcome: 'failed', error })
  assert.equal(broke.ui.find((u) => u[0] === 'error')[2], `${error} Untick it in the confirm to go ahead without it.`, 'the dialog says how to go ahead without it')
})

test('worktrees.promote: declined sends nothing more; a refused plan is shown and nothing is torn down', async () => {
  const declined = setup({ replies: { 'worktree.promote': PLAN }, confirms: [false], capabilities: ['promote'] })
  assert.deepEqual(await declined.backend.worktrees.promote(FEAT, undefined), { outcome: 'declined' })
  assert.deepEqual(declined.calls.map((c) => c[0]), ['worktree.promote'])
  const refused = setup({ replies: { 'worktree.promote': new CodedError('CONFLICT', 'the main checkout /r has uncommitted changes') }, capabilities: ['promote', 'stacks'], machine: { stack: 'feat' } })
  const outcome = await refused.backend.worktrees.promote(FEAT, undefined)
  assert.equal(outcome.outcome, 'failed')
  assert.deepEqual(refused.ui.filter((u) => u[0] === 'error').map((u) => u[1]), ['Could not promote worktree'])
  assert.ok(!refused.calls.some((c) => c[0] === 'stack.sh destroy'))
})

test('worktrees.promote: a failed promote after the teardown says the stack is gone', async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : new CodedError('GIT_ERROR', 'locked')) }
  const { backend, ui } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks'], machine: { stack: 'feat' } })
  const outcome = await backend.worktrees.promote(FEAT, undefined)
  assert.equal(outcome.outcome, 'failed')
  assert.match(ui.find((u) => u[0] === 'error')[2], /locked.*dev stack was already removed/)
})

test('worktrees.demote: the plan, the confirm, worktree.demote', async () => {
  const replies = { 'worktree.demote': (p) => (p.dryRun ? { ...PLAN, worktreeId: 'w2' } : { worktreeId: 'w9', moved: [], notes: [] }) }
  const { backend, calls, ui } = setup({ replies, confirms: [true], capabilities: ['promote'] })
  await backend.worktrees.demote({ worktreeId: 'wm', path: '/r', repoId: 'r1', branch: 'feat', isMain: true })
  assert.deepEqual(calls, [
    ['worktree.demote', { projectId: 'p1', repoId: 'r1', dryRun: true }],
    ['worktree.demote', { projectId: 'p1', repoId: 'r1' }]
  ])
  assert.deepEqual(ui.find((u) => u[0] === 'confirm'), ['confirm', 'Promote Branch to Worktree', 'Move to Worktree'])
})

const tick = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}
const withFeat = { hostWorktrees: { 'r1 local': [{ worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true }, FEAT] } }

test('worktrees.promote: notes and the recovery file are shown; IN_USE and a checkout not put back say so', async () => {
  const noted = setup({ replies: { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: [], notes: ['could not be fully removed'], recoveryFile: '/d/promote-recovery/app-feat-1.patch' }) }, confirms: [true], capabilities: ['promote'] })
  await noted.backend.worktrees.promote(FEAT, undefined)
  const note = noted.ui.find((u) => u[0] === 'error')
  assert.equal(note[1], 'Promoted, with notes')
  assert.match(note[2], /could not be fully removed\nA copy of the carried work is kept at \/d\/promote-recovery\/app-feat-1\.patch/)
  const inUse = setup({ replies: { 'worktree.promote': new CodedError('IN_USE', '/r-feat has running sessions in Other; unload it there first') }, capabilities: ['promote'] })
  await inUse.backend.worktrees.promote(FEAT, undefined)
  assert.match(inUse.ui.find((u) => u[0] === 'error')[2], /^Another project on the server has this checkout loaded/)
  const message = 'the main checkout /r changed while the promote ran, so it was not put back: it is on feat …. A copy of the uncommitted work is saved at /d/promote-recovery/app-feat-2.patch'
  const kept = setup({ replies: { 'worktree.promote': (p) => (p.dryRun ? PLAN : new CodedError('CONFLICT', message)) }, confirms: [true], capabilities: ['promote'] })
  await kept.backend.worktrees.promote(FEAT, undefined)
  const shown = kept.ui.find((u) => u[0] === 'error')[2]
  assert.match(shown, /^The checkout was left as it is, not put back/)
  assert.match(shown, /Recovery file \(the uncommitted work\): \/d\/promote-recovery\/app-feat-2\.patch$/)
})

test('worktrees.demote: a result on the main checkout with a note is shown', async () => {
  const replies = { 'worktree.demote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: [], notes: ['the worktrees could not be re-read; the sessions stay in the main checkout'] }) }
  const { backend, ui } = setup({ replies, confirms: [true], capabilities: ['promote'] })
  await backend.worktrees.demote({ worktreeId: 'wm', path: '/r', repoId: 'r1', branch: 'feat', isMain: true })
  assert.deepEqual(ui.find((u) => u[0] === 'error').slice(0, 2), ['error', 'Moved, with notes'])
})

test('promote_to_primary: listen on follow and on every connect, one follower per backend, listen:false on leave', async () => {
  const { backend, calls, connected, leaveHooks, listeners } = setup({ capabilities: ['promote'] })
  backend.worktrees.followPromoteRequests()
  backend.worktrees.followPromoteRequests()
  assert.deepEqual(calls, [['promote.listen', { projectId: 'p1' }]])
  assert.equal(listeners['promote.request'].length, 1)
  connected[0]()
  assert.deepEqual(calls.map((c) => c[1]), [{ projectId: 'p1' }, { projectId: 'p1' }])
  for (const run of leaveHooks) run()
  assert.deepEqual(calls.at(-1), ['promote.listen', { projectId: 'p1', listen: false }])
  assert.equal(listeners['promote.request'].length, 0)
  assert.equal(connected.length, 0)
})

test('promote_to_primary: confirmed, the claim comes before the teardown, then worktree.promote {requestId}; never promote.answer', async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: [], notes: [] }), 'promote.claim': { accepted: true } }
  const { backend, calls, ui, listeners } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks', 'env'], machine: { stack: 'feat', env: 'trek-feat' }, state: withFeat })
  backend.worktrees.followPromoteRequests()
  listeners['promote.settled'][0]({ projectId: 'p1', requestId: 'gone' })
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'gone', worktreeId: 'w2', branch: 'feat' })
  listeners['promote.request'][0]({ projectId: 'other', requestId: 'x', worktreeId: 'w2', branch: 'feat' })
  // The claim's own `claimed` event arrives before its answer: it is not "elsewhere".
  replies['promote.claim'] = () => {
    listeners['promote.settled'][0]({ projectId: 'p1', requestId: 'r1', claimed: true })
    return { accepted: true }
  }
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat', from: 'Claude 1' })
  await tick()
  assert.deepEqual(calls.map((c) => c[0]), ['promote.listen', 'worktree.promote', 'promote.claim', 'stack.sh destroy', 'colima delete', 'worktree.promote'])
  assert.deepEqual(calls[2][1], { projectId: 'p1', requestId: 'r1' })
  assert.deepEqual(calls[5][1], { projectId: 'p1', worktreeId: 'w2', requestId: 'r1' })
  assert.match(ui.find((u) => u[0] === 'confirm+stack')[2], /^“Claude 1” asked for this/)
  assert.ok(!ui.some((u) => u[0] === 'error'))
})

test('promote_to_primary on a server with worktreeTeardown: the claim, then one worktree.promote with the request and the chosen ids', async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: [], notes: [] }), 'worktree.teardownPlan': { items: ITEMS }, 'promote.claim': { accepted: true } }
  const { backend, calls, ui, listeners } = setup({ replies, confirms: [true], capabilities: ['promote', 'worktreeTeardown'], state: withFeat })
  backend.worktrees.followPromoteRequests()
  replies['promote.claim'] = () => {
    listeners['promote.settled'][0]({ projectId: 'p1', requestId: 'r1', claimed: true })
    return { accepted: true }
  }
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat', from: 'Claude 1' })
  await tick()
  assert.deepEqual(calls.map((c) => c[0]), ['promote.listen', 'worktree.promote', 'worktree.teardownPlan', 'promote.claim', 'worktree.promote'])
  assert.deepEqual(calls[4][1], { projectId: 'p1', worktreeId: 'w2', teardown: ['stack:destroy', 'env:destroy'], requestId: 'r1' })
  assert.match(ui.find((u) => u[0] === 'confirm+plan')[2], /^“Claude 1” asked for this/)
})

test('promote_to_primary: a decline answers declined; a dialog closed by settled answers nothing', async () => {
  const replies = { 'worktree.promote': PLAN, 'promote.answer': { accepted: true } }
  let listenersRef
  const confirms = [
    false,
    () => {
      // Another window claimed it while this dialog was open: it is closed, as a cancel.
      listenersRef['promote.settled'][0]({ projectId: 'p1', requestId: 'r2', claimed: true })
      return false
    }
  ]
  const { backend, calls, ui, listeners, closed } = setup({ replies, confirms, capabilities: ['promote'], state: withFeat })
  listenersRef = listeners
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat' })
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r2', worktreeId: 'w2', branch: 'feat' })
  await tick()
  assert.deepEqual(calls.filter((c) => c[0] === 'promote.answer').map((c) => c[1]), [{ projectId: 'p1', requestId: 'r1', outcome: 'declined' }])
  assert.deepEqual(ui.filter((u) => u[0] === 'confirm').map((u) => u[3]), ['promote:r1', 'promote:r2'])
  assert.deepEqual(closed, ['promote:r2'])
})

test('promote_to_primary: a claim another window won tears nothing down and says so', async () => {
  const replies = { 'worktree.promote': PLAN, 'promote.claim': { accepted: false } }
  const { backend, calls, ui, listeners } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks'], machine: { stack: 'feat' }, state: withFeat })
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat' })
  await tick()
  assert.deepEqual(calls.map((c) => c[0]), ['promote.listen', 'worktree.promote', 'promote.claim'])
  assert.match(ui.find((u) => u[0] === 'error')[2], /This request has already ended \(answered elsewhere, or the agent stopped waiting\); nothing was done\./)
})

test('promote_to_primary: a refused dry run is claimed and answered failed without a dialog; an unlisted worktree answers unknown-worktree', async () => {
  const replies = { 'worktree.promote': new CodedError('CONFLICT', 'the main checkout /r has uncommitted changes'), 'promote.claim': { accepted: true }, 'promote.answer': { accepted: true } }
  const { backend, calls, ui, listeners } = setup({ replies, capabilities: ['promote'], state: withFeat })
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat' })
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r2', worktreeId: 'unknown', branch: 'zzz' })
  await tick()
  assert.deepEqual(calls.map((c) => c[0]), ['promote.listen', 'worktree.promote', 'promote.claim', 'promote.answer', 'promote.answer'])
  assert.deepEqual(calls[3][1], { projectId: 'p1', requestId: 'r1', outcome: 'failed', error: 'the main checkout /r has uncommitted changes' })
  // The unlisted one says so, without a dialog (M10): once no window lists it, the server ends it.
  assert.deepEqual(calls[4][1], { projectId: 'p1', requestId: 'r2', outcome: 'unknown-worktree' })
  assert.deepEqual(ui.filter((u) => u[0] === 'error' || u[0] === 'confirm'), [])
})

test('promote_to_primary: a lost answer is logged and shown', async () => {
  const replies = { 'worktree.promote': PLAN, 'promote.answer': new CodedError('TIMEOUT', 'no answer') }
  const { backend, ui, listeners, logs } = setup({ replies, confirms: [false], capabilities: ['promote'], state: withFeat })
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat' })
  await tick()
  assert.match(logs[0], /promote\.answer \(declined\) for r1 was lost/)
  assert.match(ui.find((u) => u[0] === 'error')[2], /Could not send this window's answer/)
})

test('promote_to_primary: the claim token goes with worktree.promote; a reconnect mid-teardown takes the claim back; held only until the promote is sent (I1)', async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'wm', moved: [], notes: [] }), 'promote.claim': { accepted: true, claimToken: 'tok' } }
  const { backend, calls, listeners, connected } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks'], machine: { stack: 'feat' }, state: withFeat })
  backend.worktrees.followPromoteRequests()
  const before = connected.length
  replies['worktree.promote'] = (p) => {
    if (p.dryRun) return PLAN
    return { worktreeId: 'wm', moved: [], notes: [] }
  }
  const origDestroy = calls.push.bind(calls)
  // The connection drops and comes back while the stack is torn down.
  let reconnected = false
  calls.push = (entry) => {
    const n = origDestroy(entry)
    if (entry[0] === 'stack.sh destroy' && !reconnected) {
      reconnected = true
      for (const l of [...connected]) l()
    }
    return n
  }
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat' })
  await tick()
  const names = calls.map((c) => c[0])
  assert.deepEqual(names.filter((n) => n !== 'promote.listen'), ['worktree.promote', 'promote.claim', 'stack.sh destroy', 'promote.claim', 'worktree.promote'])
  assert.deepEqual(calls.filter((c) => c[0] === 'promote.claim')[1][1], { projectId: 'p1', requestId: 'r1', claimToken: 'tok' })
  assert.deepEqual(calls.at(-1)[1], { projectId: 'p1', worktreeId: 'w2', requestId: 'r1', claimToken: 'tok' })
  // Released once the promote was sent: a later connect claims nothing.
  assert.equal(connected.length, before)
  const count = calls.length
  for (const l of [...connected]) l()
  await tick()
  assert.ok(calls.slice(count).every((c) => c[0] === 'promote.listen'))
})

test('promote_to_primary: a request that ended during the teardown says so plainly (I1)', async () => {
  const replies = {
    'worktree.promote': (p) => (p.dryRun ? PLAN : new CodedError('NOT_FOUND', 'No such promote request (it was answered, it ended, or the server restarted since)')),
    'promote.claim': { accepted: true, claimToken: 'tok' }
  }
  const { backend, ui, listeners } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks'], machine: { stack: 'feat' }, state: withFeat })
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'w2', branch: 'feat' })
  await tick()
  assert.equal(
    ui.find((u) => u[0] === 'error')[2],
    "The agent's request ended while the dev stack/VM was being torn down; nothing was promoted. Use Promote to primary… to finish."
  )
})

// ---- Same path: a worker's rows at home's paths (km at /r, kf at /r-feat) ----

const WORKER_MAIN = { worktreeId: 'km', path: '/r', repoId: 'r1', isMain: true, branch: 'main', worker: { id: 'wk', name: 'B' } }
const WORKER_FEAT = { worktreeId: 'kf', path: '/r-feat', repoId: 'r1', isMain: false, branch: 'feat-b', worker: { id: 'wk', name: 'B' } }
const samePath = (rows = [WORKER_MAIN, WORKER_FEAT]) => ({ hostWorktrees: { 'r1 local': [{ worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true }, FEAT, ...rows] } })
/** The worker's rows in the id map; the path map (until Task 8) still names home's rows only */
const knowWorker = (idMap) => {
  for (const id of ['km', 'kf']) {
    idMap.worktrees[id] = { repoId: 'r1', worktreeId: id, worker: true }
    idMap.legacyByWorktree[id] = id
  }
}

test("same path: move, notice, review, start, remove and promote on a worker's row at home's path name the worker's row, not home's", async () => {
  const promotingSeen = []
  const replies = {
    'prWatch.dismiss': {},
    'review.add': { commentId: 'c1' },
    'session.start': { sessionId: 's9', ptyId: 'p9' },
    'worktree.teardownPlan': { items: [] },
    'worktree.remove': {},
    'worktree.promote': (p) => {
      if (p.dryRun) return { ...PLAN, branch: 'feat-b' }
      promotingSeen.push([isPromoting('kf'), isPromoting('w2'), isPromoting('/r-feat')])
      return { worktreeId: 'km', moved: [], notes: [] }
    }
  }
  const { backend, calls, idMap } = setup({ replies, state: samePath(), confirms: [true, true], capabilities: ['mcp', 'promote', 'worktreeTeardown'] })
  knowWorker(idMap)
  assert.deepEqual(backend.worktrees.moveRef('kf'), { projectId: 'p1', worktreeId: 'kf' })
  assert.deepEqual(backend.worktrees.moveRef('w2'), { projectId: 'p1', worktreeId: 'w2' })
  assert.equal(backend.worktrees.moveRef('/r-feat'), null, 'a path is not an id')
  await backend.branch.dismissPrNotice('kf')
  await backend.review.add('kf', { source: { kind: 'uncommitted' }, path: 'a', side: 'new', line: 1, lineText: 'x', body: 'b' })
  await backend.sessions.start({ worktreeId: 'km' })
  await backend.worktrees.remove(WORKER_FEAT, undefined)
  assert.deepEqual(await backend.worktrees.promote(WORKER_FEAT, undefined), { outcome: 'promoted', worktreeId: 'km' })
  const sent = calls.map(([m, p]) => [m, p.worktreeId])
  assert.deepEqual(sent, [
    ['prWatch.dismiss', 'kf'],
    ['review.add', 'kf'],
    ['session.start', 'km'],
    ['worktree.teardownPlan', 'kf'],
    ['worktree.remove', 'kf'],
    ['worktree.promote', 'kf'],
    ['worktree.teardownPlan', 'kf'],
    ['worktree.promote', 'kf']
  ])
  // The promote marks the worker's row busy, by id: home's row at the same path is not.
  assert.deepEqual(promotingSeen, [[true, false, false]])
  assert.equal(isPromoting('kf'), false, 'released after')
})

test("same path: home's row at a path a worker's row shares still names home's row", async () => {
  const replies = { 'worktree.teardownPlan': { items: [] }, 'worktree.remove': {}, 'prWatch.dismiss': {} }
  const { backend, calls, idMap } = setup({ replies, state: samePath(), confirms: [true], capabilities: ['mcp', 'worktreeTeardown'] })
  knowWorker(idMap)
  await backend.branch.dismissPrNotice('w2')
  await backend.worktrees.remove(FEAT, undefined)
  assert.deepEqual(calls.map(([m, p]) => [m, p.worktreeId]), [['prWatch.dismiss', 'w2'], ['worktree.teardownPlan', 'w2'], ['worktree.remove', 'w2']])
})

test("same path: an agent's promote request for the worker's row promotes that row, not home's at its path", async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'km', moved: [], notes: [] }), 'promote.claim': { accepted: true }, 'worktree.teardownPlan': { items: [] } }
  const { backend, calls, idMap, listeners } = setup({ replies, confirms: [true], capabilities: ['promote', 'worktreeTeardown'], state: samePath() })
  knowWorker(idMap)
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'kf', branch: 'feat-b' })
  await tick()
  const promotes = calls.filter(([m]) => m === 'worktree.promote' || m === 'worktree.teardownPlan').map(([m, p]) => [m, p.worktreeId])
  assert.deepEqual(promotes, [['worktree.promote', 'kf'], ['worktree.teardownPlan', 'kf'], ['worktree.promote', 'kf']])
  assert.ok(!calls.some(([m]) => m === 'promote.answer'), 'found here: not answered unknown-worktree')
})

test("same path: on a server without worktreeTeardown, an agent's request for the worker's row tears down and promotes that row, not home's", async () => {
  const replies = { 'worktree.promote': (p) => (p.dryRun ? PLAN : { worktreeId: 'km', moved: [], notes: [] }), 'promote.claim': { accepted: true } }
  const { backend, calls, idMap, listeners, torn } = setup({ replies, confirms: [true], capabilities: ['promote', 'stacks', 'env'], machine: { stack: 'feat-b', env: 'trek-feat-b' }, state: samePath() })
  knowWorker(idMap)
  backend.worktrees.followPromoteRequests()
  listeners['promote.request'][0]({ projectId: 'p1', requestId: 'r1', worktreeId: 'kf', branch: 'feat-b' })
  await tick()
  assert.deepEqual(torn, [['stack', 'kf'], ['part', 'kf']])
  assert.deepEqual(calls.filter(([m]) => m === 'worktree.promote').map(([, p]) => p.worktreeId), ['kf', 'kf'])
})

test("same path: unloadAll leaves out the offline worker's row and still unloads home's row at the same path", async () => {
  const state = { ...samePath([{ ...WORKER_FEAT, workerOffline: true }]), loadedWorktrees: { w2: true, kf: true } }
  const { backend, calls, idMap } = setup({ state })
  knowWorker(idMap)
  await backend.worktrees.unloadAll()
  assert.deepEqual(calls.map(([, p]) => p.worktreeId), ['w2'])
})

// What the window shows: the linked worktree w2 with its tab s1.
const showsFeat = { activeWorktreeId: 'w2', selected: { path: '/r-feat' }, terminals: { s1: { id: 's1', worktreeId: 'w2' } }, activeTerminal: { w2: 's1' } }
const knowS1 = (idMap) => void (idMap.sessions.s1 = { sessionId: 's1', repoId: 'r1', worktreeId: 'w2', ptyId: null })
const REPORT_FEAT = ['ui.report', { projectId: 'p1', worktreeId: 'w2', sessionId: 's1', active: true }]

test('ui.report: sent at start with the capability, one follower per backend; nothing without it', async () => {
  const { backend, calls, idMap, listeners, stateListeners, focusListeners } = setup({ capabilities: ['ui'], state: showsFeat })
  knowS1(idMap)
  backend.worktrees.followSelection()
  backend.worktrees.followSelection()
  assert.deepEqual(calls, [REPORT_FEAT])
  assert.equal(listeners['ui.focus'].length, 1)
  assert.equal(stateListeners.length, 1)
  assert.equal(focusListeners.length, 1)

  const without = setup({ capabilities: ['mcp', 'promote'], state: showsFeat })
  knowS1(without.idMap)
  without.backend.worktrees.followSelection()
  without.connected[0]()
  without.stateListeners[0]()
  without.focusListeners[0]()
  assert.deepEqual(without.calls, [])
  // Before any welcome too.
  const early = setup({ capabilities: null, state: showsFeat })
  early.backend.worktrees.followSelection()
  assert.deepEqual(early.calls, [])
})

test('ui.report: again on each connect and each window focus; a store change sends only a new selection', async () => {
  const { backend, calls, st, idMap, connected, stateListeners, focusListeners } = setup({ capabilities: ['ui'], state: showsFeat })
  knowS1(idMap)
  backend.worktrees.followSelection()
  connected[0]()
  assert.deepEqual(calls, [REPORT_FEAT, REPORT_FEAT])
  focusListeners[0]()
  assert.equal(calls.length, 3)
  // The store changed, the selection did not (terminal output, a patch).
  stateListeners[0]()
  stateListeners[0]()
  assert.equal(calls.length, 3)
  st.activeWorktreeId = '__primary__:r1'
  st.selected = { path: '/r' }
  stateListeners[0]()
  assert.deepEqual(calls.at(-1), ['ui.report', { projectId: 'p1', worktreeId: 'wm', sessionId: null, active: true }])
  assert.equal(calls.length, 4)
})

test('ui.report: active while the window has the focus; a connect or a store change in an unfocused window is passive', async () => {
  let focused = false
  const { backend, calls, st, idMap, connected, stateListeners, focusListeners } = setup({ capabilities: ['ui'], state: showsFeat, windowFocused: () => focused })
  knowS1(idMap)
  const PASSIVE = ['ui.report', { projectId: 'p1', worktreeId: 'w2', sessionId: 's1', active: false }]
  backend.worktrees.followSelection()
  connected[0]()
  assert.deepEqual(calls, [PASSIVE, PASSIVE])
  // The selection changes by itself in the background (an agent closed the tab).
  st.activeTerminal = {}
  stateListeners[0]()
  assert.deepEqual(calls.at(-1), ['ui.report', { projectId: 'p1', worktreeId: 'w2', sessionId: null, active: false }])
  // The user comes back: the same selection is sent again, as a use.
  focused = true
  focusListeners[0]()
  assert.deepEqual(calls.at(-1), ['ui.report', { projectId: 'p1', worktreeId: 'w2', sessionId: null, active: true }])
  assert.equal(calls.length, 4)
  // Unchanged, a store change still sends nothing.
  stateListeners[0]()
  assert.equal(calls.length, 4)
  st.activeTerminal = { w2: 's1' }
  stateListeners[0]()
  assert.deepEqual(calls.at(-1), REPORT_FEAT)
})

test('ui.report: a capability that arrives with a later welcome is reported on that connect', async () => {
  let caps = ['mcp']
  const { backend, calls, idMap, connected } = setup({ capabilities: () => caps, state: showsFeat })
  knowS1(idMap)
  backend.worktrees.followSelection()
  assert.deepEqual(calls, [])
  caps = ['mcp', 'ui']
  connected[0]()
  assert.deepEqual(calls, [REPORT_FEAT])
})

test('ui.report: a dropped link is silent; another failure is logged once', async () => {
  const offline = setup({ capabilities: ['ui'], replies: { 'ui.report': new CodedError('NOT_CONNECTED', 'down') } })
  offline.backend.worktrees.followSelection()
  await tick()
  assert.deepEqual(offline.logs, [])
  const failing = setup({ capabilities: ['ui'], replies: { 'ui.report': new CodedError('INTERNAL', 'boom') } })
  failing.backend.worktrees.followSelection()
  failing.connected[0]()
  await tick()
  assert.equal(failing.logs.length, 1)
  assert.match(failing.logs[0], /ui\.report/)
})

test('ui.focus: this project reaches the select path as reveal-only, another project does not', async () => {
  const { backend, calls, listeners, selects, ui } = setup({ capabilities: ['ui'] })
  backend.worktrees.followSelection()
  listeners['ui.focus'][0]({ projectId: 'p2', worktreeId: 'w2', sessionId: 's1' })
  assert.deepEqual(selects, [])
  listeners['ui.focus'][0]({ projectId: 'p1', worktreeId: 'w2', sessionId: 's1' })
  // Reveal-only: the select path shows the worktree and the tab, and neither focuses the terminal nor marks it seen.
  assert.deepEqual(selects, [[{ projectId: 'p1', sessionId: 's1', worktreeId: 'w2' }, { revealOnly: true }]])
  assert.deepEqual(ui, [])
  assert.deepEqual(calls.filter(([method]) => method === 'session.seen'), [])
})

test('ui: leaving stops the reports and the focus requests', async () => {
  const { backend, calls, connected, leaveHooks, listeners, stateListeners, focusListeners } = setup({ capabilities: ['ui'], state: showsFeat })
  backend.worktrees.followSelection()
  const sent = calls.length
  for (const run of leaveHooks) run()
  assert.equal(listeners['ui.focus'].length, 0)
  assert.equal(connected.length, 0)
  assert.equal(stateListeners.length, 0)
  assert.equal(focusListeners.length, 0)
  assert.equal(calls.length, sent)
  // A window that already left starts nothing.
  const gone = setup({ capabilities: ['ui'], left: () => true })
  gone.backend.worktrees.followSelection()
  assert.deepEqual(gone.calls, [])
  assert.equal(gone.listeners['ui.focus'], undefined)
})

test('workflows: save, delete and run wait for the rev they report; a run names the worktree by its row; runs map one to one', async () => {
  const rev = { topic: 'project:p1', rev: 9 }
  const replies = {
    'workflow.save': { id: 'wf1', version: 1, problems: [] },
    'workflow.run': { runId: 'run1', status: 'running' },
    'workflowRun.list': { runs: [{ id: 'run1' }] },
    'workflowRun.get': { run: { id: 'run1', steps: [] } }
  }
  const { backend, calls, waits } = setup({ replies, revs: { 'workflow.save': rev, 'workflow.delete': rev, 'workflow.run': rev } })
  const draft = { name: 'Ship', enabled: true, inputs: [], nodes: [], edges: [], settings: { concurrency: 'skip' } }
  assert.deepEqual(await backend.workflows.save(draft), { id: 'wf1', version: 1, problems: [] })
  await backend.workflows.save({ ...draft, id: 'wf1' }, { expectedVersion: 1 })
  await backend.workflows.remove('wf1')
  assert.deepEqual(await backend.workflows.run('wf1', { worktreeId: 'w2', inputs: { n: 2 } }), { runId: 'run1', status: 'running' })
  await backend.workflows.run('wf1', { worktreeId: 'wm', inputs: {} })
  await backend.workflows.run('wf1', { worktreeId: null, inputs: {} })
  assert.deepEqual(await backend.workflows.runs.list('wf1', 50), [{ id: 'run1' }])
  await backend.workflows.runs.list()
  assert.deepEqual(await backend.workflows.runs.get('run1'), { id: 'run1', steps: [] })
  await backend.workflows.runs.cancel('run1')
  assert.equal(await backend.workflows.runs.answer('run1', 'ask', 3, 'approve'), undefined)
  assert.deepEqual(calls, [
    ['workflow.save', { projectId: 'p1', workflow: draft }],
    ['workflow.save', { projectId: 'p1', workflow: { ...draft, id: 'wf1' }, expectedVersion: 1 }],
    ['workflow.delete', { projectId: 'p1', workflowId: 'wf1' }],
    ['workflow.run', { projectId: 'p1', workflowId: 'wf1', worktreeId: 'w2', inputs: { n: 2 } }],
    ['workflow.run', { projectId: 'p1', workflowId: 'wf1', worktreeId: 'wm', inputs: {} }],
    ['workflow.run', { projectId: 'p1', workflowId: 'wf1', worktreeId: null, inputs: {} }],
    ['workflowRun.list', { projectId: 'p1', workflowId: 'wf1', limit: 50 }],
    ['workflowRun.list', { projectId: 'p1' }],
    ['workflowRun.get', { projectId: 'p1', runId: 'run1' }],
    ['workflowRun.cancel', { projectId: 'p1', runId: 'run1' }],
    ['workflowRun.answer', { projectId: 'p1', runId: 'run1', nodeId: 'ask', step: 3, key: 'approve' }]
  ])
  assert.deepEqual(waits, [rev, rev, rev, rev, rev, rev])
})

test('workflows: a run on a row the projection does not know is refused here; a refusal rejects with its code', async () => {
  const { backend, calls } = setup({
    replies: {
      'workflow.delete': new CodedError('CONFLICT', 'a run of it is going'),
      'workflow.save': new CodedError('CONFLICT', 'it changed')
    }
  })
  await assert.rejects(backend.workflows.run('wf1', { worktreeId: 'nope', inputs: {} }), (err) => err.code === 'NOT_FOUND')
  await assert.rejects(backend.workflows.remove('wf1'), (err) => err.code === 'CONFLICT')
  const draft = { id: 'wf1', name: 'Ship', enabled: true, inputs: [], nodes: [], edges: [], settings: { concurrency: 'skip' } }
  await assert.rejects(backend.workflows.save(draft, { expectedVersion: 3 }), (err) => err.code === 'CONFLICT')
  assert.deepEqual(calls, [
    ['workflow.delete', { projectId: 'p1', workflowId: 'wf1' }],
    ['workflow.save', { projectId: 'p1', workflow: draft, expectedVersion: 3 }]
  ])
})

test('workflow triggers (W3a): a run carries its test event; resolveMissed waits for its rev; a task starts with a workflow and no session', async () => {
  const rev = { topic: 'project:p1', rev: 11 }
  const replies = {
    'workflow.run': { runId: 'run2', status: 'running' },
    'workflow.resolveMissed': null,
    'task.start': (p) =>
      p.workflowId === 'wfOff'
        ? { worktreeId: 'w2', branch: 'feat', runError: 'the workflow is off' }
        : p.workflowId
          ? { worktreeId: 'w2', branch: 'feat', runId: 'run3', linkWarnings: ['node_modules: missing'] }
          : { worktreeId: 'w2', branch: 'feat', sessionId: 's1' }
  }
  const { backend, calls, waits } = setup({
    replies,
    revs: { 'workflow.run': rev, 'workflow.resolveMissed': rev, 'task.start': rev },
    state: { terminals: { s1: { id: 's1', worktreeId: 'w2' } } },
    capabilities: ['mcp', 'workflows', 'workflowTriggers']
  })
  const event = { event: 'checksFailed', checks: ['build'], comments: 0 }
  assert.deepEqual(await backend.workflows.run('wf1', { worktreeId: 'w2', inputs: {}, trigger: event }), { runId: 'run2', status: 'running' })
  await backend.workflows.run('wf1', { worktreeId: null, inputs: {} })
  assert.equal(await backend.workflows.resolveMissed('wf1', 'runOnce'), undefined)
  await backend.workflows.resolveMissed('wf1', 'skip')
  assert.deepEqual(await backend.tasks.start('t1', 'r1', 'wf2'), { windowWorktreeId: 'w2', branch: 'feat', runId: 'run3', linkWarnings: ['node_modules: missing'] })
  assert.deepEqual(await backend.tasks.start('t1', 'r1', 'wfOff'), { windowWorktreeId: 'w2', branch: 'feat', runError: 'the workflow is off' }, 'a refused run keeps the worktree')
  assert.deepEqual(await backend.tasks.start('t1', 'r1'), { sessionId: 's1', windowWorktreeId: 'w2' }, 'without a workflow, as before')
  assert.deepEqual(calls, [
    ['workflow.run', { projectId: 'p1', workflowId: 'wf1', worktreeId: 'w2', inputs: {}, trigger: event }],
    ['workflow.run', { projectId: 'p1', workflowId: 'wf1', worktreeId: null, inputs: {} }],
    ['workflow.resolveMissed', { projectId: 'p1', workflowId: 'wf1', action: 'runOnce' }],
    ['workflow.resolveMissed', { projectId: 'p1', workflowId: 'wf1', action: 'skip' }],
    ['task.start', { projectId: 'p1', taskId: 't1', repositoryId: 'r1', workflowId: 'wf2' }],
    ['task.start', { projectId: 'p1', taskId: 't1', repositoryId: 'r1', workflowId: 'wfOff' }],
    ['task.start', { projectId: 'p1', taskId: 't1', repositoryId: 'r1' }]
  ])
  assert.deepEqual(waits, [rev, rev, rev, rev, rev, rev, rev])
})

test('tasks.start (W3a): a workflow start the window does not list yet has no window id; a plain start answered without a session rejects', async () => {
  const { backend } = setup({
    replies: { 'task.start': (p) => (p.workflowId ? { worktreeId: 'w9', branch: 'feat', runId: 'run3' } : { worktreeId: 'w2', branch: 'feat' }) },
    capabilities: ['mcp', 'workflows', 'workflowTriggers']
  })
  assert.deepEqual(await backend.tasks.start('t1', 'r1', 'wf2'), { branch: 'feat', runId: 'run3' })
  await assert.rejects(backend.tasks.start('t1', 'r1'), /started no session/)
})

test('workflow triggers (W3a): a server without workflowTriggers is sent no test event, no resolveMissed and no task start with a workflow', async () => {
  const { backend, calls } = setup({
    replies: { 'workflow.run': { runId: 'run1', status: 'running' }, 'task.start': { worktreeId: 'w2', branch: 'feat', sessionId: 's1' } },
    capabilities: ['mcp', 'workflows'],
    state: { terminals: { s1: { id: 's1', worktreeId: 'w2' } } }
  })
  const old = (err) => err.code === 'BAD_REQUEST' && /workflow triggers/.test(err.message)
  await assert.rejects(backend.workflows.run('wf1', { worktreeId: null, inputs: {}, trigger: { slot: 0 } }), old)
  await assert.rejects(backend.workflows.resolveMissed('wf1', 'skip'), old)
  await assert.rejects(backend.tasks.start('t1', 'r1', 'wf2'), old)
  assert.deepEqual(calls, [], 'an older server would ignore the test event and workflowId: nothing is sent')
  // Without them, as before
  await backend.workflows.run('wf1', { worktreeId: null, inputs: {} })
  assert.deepEqual(await backend.tasks.start('t1', 'r1'), { sessionId: 's1', windowWorktreeId: 'w2' })
  assert.equal(calls.length, 2)
})

test('workflow writes (W3b): ticketStatuses asks the server with workflowWrites; without it, it says so and sends nothing', async () => {
  const answer = { provider: 'Tracker', statuses: [{ name: 'In Review', kind: 'started', color: '#5e6ad2', teams: ['ENG'] }] }
  const on = setup({ replies: { 'workflow.ticketStatuses': answer }, capabilities: ['mcp', 'workflows', 'workflowWrites'] })
  assert.deepEqual(await on.backend.workflows.ticketStatuses(), answer)
  assert.deepEqual(on.calls, [['workflow.ticketStatuses', { projectId: 'p1' }]])
  const none = setup({ replies: { 'workflow.ticketStatuses': { unsupported: 'no ticket provider is on' } }, capabilities: ['mcp', 'workflows', 'workflowWrites'] })
  assert.deepEqual(await none.backend.workflows.ticketStatuses(), { unsupported: 'no ticket provider is on' }, "the server's reason, as it is")
  const refused = setup({ replies: { 'workflow.ticketStatuses': new CodedError('NOT_FOUND', 'no such project') }, capabilities: ['mcp', 'workflows', 'workflowWrites'] })
  await assert.rejects(refused.backend.workflows.ticketStatuses(), (err) => err.code === 'NOT_FOUND')
  const old = setup({ capabilities: ['mcp', 'workflows', 'workflowTriggers'] })
  assert.deepEqual(await old.backend.workflows.ticketStatuses(), { unsupported: "This server can't change tickets: update it" })
  assert.deepEqual(old.calls, [], 'an older server has no workflow.ticketStatuses: nothing is sent')
})

test('W7c: workflows.ticketSearchProviders asks workflow.ticketSearchProviders with workflowExtras; without it, none', async () => {
  const answer = { providers: [{ id: 'linear', name: 'Linear', canSearch: true }, { id: 'azure-devops', name: 'Azure DevOps', canSearch: false }] }
  const on = setup({ replies: { 'workflow.ticketSearchProviders': answer }, capabilities: ['mcp', 'workflows', 'workflowExtras'] })
  assert.deepEqual(await on.backend.workflows.ticketSearchProviders(), answer)
  assert.deepEqual(on.calls, [['workflow.ticketSearchProviders', { projectId: 'p1' }]])
  const refused = setup({ replies: { 'workflow.ticketSearchProviders': new CodedError('NOT_FOUND', 'no such project') }, capabilities: ['mcp', 'workflows', 'workflowExtras'] })
  await assert.rejects(refused.backend.workflows.ticketSearchProviders(), (err) => err.code === 'NOT_FOUND')
  const old = setup({ capabilities: ['mcp', 'workflows', 'workflowWrites'] })
  assert.deepEqual(await old.backend.workflows.ticketSearchProviders(), { unsupported: "This server can't search tickets: update it" })
  assert.deepEqual(old.calls, [], 'an older server has no workflow.ticketSearchProviders: nothing is sent')
  await assert.rejects(idleBackend.workflows.ticketSearchProviders(), /No project is open/)
})

test("an empty window's workflows reject", async () => {
  await assert.rejects(idleBackend.workflows.save({}), /No project is open/)
  await assert.rejects(idleBackend.workflows.remove('wf1'), /No project is open/)
  await assert.rejects(idleBackend.workflows.run('wf1', { inputs: {} }), /No project is open/)
  await assert.rejects(idleBackend.workflows.runs.list(), /No project is open/)
  await assert.rejects(idleBackend.workflows.runs.get('run1'), /No project is open/)
  await assert.rejects(idleBackend.workflows.runs.cancel('run1'), /No project is open/)
  await assert.rejects(idleBackend.workflows.runs.answer('run1', 'ask', 0, 'approve'), /No project is open/)
  await assert.rejects(idleBackend.workflows.resolveMissed('wf1', 'skip'), /No project is open/)
  await assert.rejects(idleBackend.workflows.ticketStatuses(), /No project is open/)
})
