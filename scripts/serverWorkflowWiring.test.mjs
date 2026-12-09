// scripts/serverWorkflowWiring.test.mjs — workflows wired into a real server (server.ts) on a loopback
// port: the welcome's capability, a run end to end, its run file, and a deleted project's runs gone;
// a server without a runs dir answers TOOL_ERROR. Nothing outside the test's temp folder is touched;
// no git, no agents (the project has no repositories, the workflow no agent step).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeDirWhenFree } from './testPlatform.mjs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken } from '../server/src/tokens.ts'

const WAIT_MS = 10_000
const PROJECT = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [] }

async function server(t, { runs = true, project = PROJECT, seedRuns, automations, plugins, ticketWatch, mcp = false, serverId } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-wf-wiring-'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((config) => {
    token = addToken(config, 'test')
    if (serverId) config.serverId = serverId
  })
  const files = new ProjectStore(join(dir, 'projects'))
  const runsDir = join(dir, 'workflow-runs')
  if (seedRuns) {
    mkdirSync(runsDir, { recursive: true })
    writeFileSync(join(runsDir, `${project.id}.json`), JSON.stringify({ schema: 1, runs: seedRuns }))
  }
  const trek = startServer(
    store,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, [structuredClone(project)]), store: files },
    {
      sweepStaleMoves: false, historyDir: join(dir, 'history'), ...(runs ? { workflowRunsDir: runsDir } : {}), ...(automations ? { automations } : {}),
      ...(plugins ? { plugins: { list: plugins, secretsFile: join(dir, 'secrets.json'), dataDir: dir, env: {} } } : {}),
      ...(ticketWatch ? { ticketWatch } : {}),
      // W4a: the trek-dev MCP endpoint (its access files under the test's folder)
      ...(mcp ? { mcpDir: join(dir, 'mcp') } : {})
    }
  )
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.close()
    await trek.shutdown('test over')
    trek.httpServer.closeAllConnections()
    trek.sessions.terminals.forceKillAll()
    store.close()
    files.close()
    await removeDirWhenFree(dir)
  })
  await new Promise((done, reject) => {
    trek.httpServer.once('error', reject)
    trek.httpServer.listen(0, '127.0.0.1', done)
  })
  const ws = new WebSocket(`ws://127.0.0.1:${trek.httpServer.address().port}`)
  sockets.push(ws)
  const frames = []
  const waiters = new Set()
  ws.addEventListener('message', (event) => {
    frames.push(JSON.parse(String(event.data)))
    for (const wake of waiters) wake()
  })
  const frame = (pred, what) =>
    new Promise((done, reject) => {
      const look = () => {
        const found = frames.find(pred)
        if (!found) return
        clearTimeout(timer)
        waiters.delete(look)
        done(found)
      }
      const timer = setTimeout(() => {
        waiters.delete(look)
        reject(new Error(`no ${what} within ${WAIT_MS} ms`))
      }, WAIT_MS)
      waiters.add(look)
      look()
    })
  await new Promise((done, reject) => {
    ws.addEventListener('open', done)
    ws.addEventListener('error', () => reject(new Error('could not connect')))
  })
  ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token }))
  const welcome = await frame((f) => f.type === 'welcome', 'welcome')
  let nextId = 1
  const request = (method, params = {}) => {
    const id = nextId++
    ws.send(JSON.stringify({ type: 'req', id, method, params }))
    return frame((f) => f.type === 'res' && f.id === id, `answer to ${method}`)
  }
  return { welcome, request, runsDir, trek, frame, ws, token, port: trek.httpServer.address().port }
}

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const workflow = {
  name: 'Tidy', enabled: true, inputs: [], settings: { concurrency: 'skip' },
  nodes: [node('t', 'trigger.manual', { allowNoWorktree: true }), node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }]
}

test('a server with a runs dir runs workflows, stores their runs, and drops them with the project', async (t) => {
  const s = await server(t)
  assert.ok(s.welcome.capabilities.includes('workflows'), JSON.stringify(s.welcome.capabilities))
  const saved = await s.request('workflow.save', { projectId: 'p1', workflow })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const ran = await s.request('workflow.run', { projectId: 'p1', workflowId: saved.result.id })
  assert.equal(ran.ok, true, JSON.stringify(ran))
  let run
  for (let i = 0; i < 100; i++) {
    run = (await s.request('workflowRun.get', { projectId: 'p1', runId: ran.result.runId })).result.run
    if (run.status !== 'running') break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(run.trigger, { kind: 'manual', by: 'user', test: false })
  const file = join(s.runsDir, 'p1.json')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).runs.map((r) => r.id), [ran.result.runId])
  assert.equal((await s.request('project.delete', { projectId: 'p1' })).ok, true)
  assert.equal(existsSync(file), false, "a deleted project's runs file is removed")
})

test('a server without a runs dir answers TOOL_ERROR to workflow.run', async (t) => {
  const s = await server(t, { runs: false })
  const saved = await s.request('workflow.save', { projectId: 'p1', workflow })
  assert.equal(saved.ok, true)
  const ran = await s.request('workflow.run', { projectId: 'p1', workflowId: saved.result.id })
  assert.equal(ran.error.code, 'TOOL_ERROR')
})

test("recovery resumes a wait on a session no agent runs as exited; the activity feed resumes the others: a status, a close", async (t) => {
  const graph = {
    inputs: [],
    nodes: [node('t', 'trigger.manual', { allowNoWorktree: true }), node('a', 'action.startAgent', { prompt: 'go', wait: true, timeoutMinutes: 60 }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'a' } }, { id: 'e2', from: { node: 'a', port: 'next' }, to: { node: 'end' } }]
  }
  const now = Date.now()
  const waitingOn = (runId, sessionId) => ({
    id: runId, projectId: 'p1', workflowId: 'w1', workflowName: 'Agent', workflowVersion: 1, snapshot: graph,
    subject: null, concurrencyKey: null, inputs: {}, trigger: { kind: 'manual', by: 'user' }, status: 'waiting',
    steps: [
      { nodeId: 't', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: now, endedAt: now },
      { nodeId: 'a', kind: 'action.startAgent', status: 'waiting', startedAt: now, sessionId }
    ],
    wait: { kind: 'session', sessionId, timeoutAt: now + 3_600_000 }, startedAt: now, updatedAt: now
  })
  const project = {
    ...PROJECT,
    // s9 and s8 stand for sessions an agent runs (a pty); s7 is idle with none, as every session is after a restart
    globalSessions: [
      { id: 's9', title: 'A', llm: { provider: 'claude' }, status: 'idle', ptyId: 'pty9', queue: [] },
      { id: 's8', title: 'B', llm: { provider: 'claude' }, status: 'idle', ptyId: 'pty8', queue: [] },
      { id: 's7', title: 'C', llm: { provider: 'claude' }, status: 'idle', queue: [] }
    ],
    workflows: [{ id: 'w1', name: 'Agent', enabled: true, version: 1, settings: { concurrency: 'queue' }, createdAt: now, updatedAt: now, ...graph }]
  }
  const s = await server(t, { project, seedRuns: [waitingOn('run9', 's9'), waitingOn('run8', 's8'), waitingOn('run7', 's7')] })
  const get = async (runId) => (await s.request('workflowRun.get', { projectId: 'p1', runId })).result.run
  const until = async (runId, status) => {
    let run
    for (let i = 0; i < 100; i++) {
      run = await get(runId)
      if (run.status === status) return run
      await new Promise((r) => setTimeout(r, 20))
    }
    return run
  }
  const seven = await until('run7', 'succeeded')
  assert.deepEqual([seven.status, seven.steps[1].outputs], ['succeeded', { sessionId: 's7', status: 'exited' }], 'not running after the restart: it has ended')
  assert.deepEqual([(await get('run9')).status, (await get('run8')).status], ['waiting', 'waiting'], 'recovered, still waiting on their sessions')
  const marked = await s.request('session.markComplete', { projectId: 'p1', sessionId: 's9', complete: true })
  assert.equal(marked.ok, true, JSON.stringify(marked))
  const nine = await until('run9', 'succeeded')
  assert.equal(nine.status, 'succeeded')
  assert.deepEqual(nine.steps[1].outputs, { sessionId: 's9', status: 'complete' }, 'session.status reached the engine by its terminalId')
  assert.equal((await get('run8')).status, 'waiting')
  assert.equal((await s.request('session.close', { projectId: 'p1', sessionId: 's8' })).ok, true)
  const eight = await until('run8', 'succeeded')
  assert.deepEqual(eight.steps[1].outputs, { sessionId: 's8', status: 'exited' }, 'session.closed reached the engine as exited')
})

test("a schedule trigger starts a run at its slot, on the automations' clock and tick", async (t) => {
  let clock = Date.UTC(2026, 0, 5, 8, 59, 30)
  const s = await server(t, { automations: { tickMs: 25, now: () => clock } })
  const nightly = {
    name: 'Nine', enabled: true, inputs: [], settings: { concurrency: 'skip' },
    nodes: [node('t', 'trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC' }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }]
  }
  const saved = await s.request('workflow.save', { projectId: 'p1', workflow: nightly })
  assert.deepEqual([saved.ok, saved.result.problems], [true, []], JSON.stringify(saved))
  clock = Date.UTC(2026, 0, 5, 9, 0, 10)
  let runs = []
  for (let i = 0; i < 200 && runs.length === 0; i++) {
    runs = (await s.request('workflowRun.list', { projectId: 'p1', workflowId: saved.result.id })).result.runs
    if (runs.length === 0) await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(runs.length, 1)
  assert.equal(runs[0].by, 'schedule')
  const run = (await s.request('workflowRun.get', { projectId: 'p1', runId: runs[0].id })).result.run
  assert.deepEqual(run.trigger, { kind: 'schedule', by: 'schedule', test: false, slot: Date.UTC(2026, 0, 5, 9, 0) })
})

test("the ticket watch (W3c): a status a workflow's step set starts the ticket-triggered workflow on the linking worktree, byWorkflow, though the watch read it before the step heard back", async (t) => {
  let status = { status: 'Todo', statusId: 's-todo' }
  let reads = 0
  /** Set when the step's write answers: whether the watch had read since it applied */
  let readsBeforeAnswer
  // A tracker plugin of the test's own: ENG-<n> tickets, statuses read and set in memory
  const tracker = {
    manifest: { id: 'tracker', version: '1.0.0', name: 'Tracker', description: '', defaultEnabled: true },
    setup: () => ({
      handlers: {},
      ticketProvider: { id: 'tracker', hint: 'a tracker ticket', owns: (id) => /^ENG-\d+$/.test(id), parse: () => null, label: (id) => id, url: () => null },
      ticketWriter: {
        id: 'tracker',
        statusesOf: async (ids) => {
          reads++
          return Object.fromEntries(ids.filter((id) => id === 'ENG-7').map((id) => [id, status]))
        },
        setStatus: async (_id, name) => {
          const previous = status.status
          status = { status: name, statusId: `s-${name}` }
          // Applied before it answers, as Linear does: the watch reads the new status before the step hears back
          const after = reads + 1
          for (let i = 0; i < 200 && reads <= after; i++) await new Promise((r) => setTimeout(r, 10))
          readsBeforeAnswer = reads > after
          return { previous, status: name, changed: previous !== name }
        }
      }
    })
  }
  const project = {
    ...PROJECT,
    repositories: [{
      id: 'r1', name: 'app', path: join(tmpdir(), 'trek-no-such-repo'), branchData: { 'feature/a': { ticket: 'ENG-7' } },
      worktrees: [{ id: 'wa', name: 'a', path: join(tmpdir(), 'trek-no-such-worktree'), branch: 'feature/a', isMain: false, loaded: true, sessions: [] }]
    }]
  }
  const s = await server(t, { project, plugins: [tracker], ticketWatch: { tickMs: 25 } })
  const save = async (w) => {
    const r = await s.request('workflow.save', { projectId: 'p1', workflow: { enabled: true, inputs: [], settings: { concurrency: 'skip' }, ...w } })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.deepEqual(r.result.problems.filter((p) => p.severity === 'error'), [])
    return r.result.id
  }
  const closeId = await save({
    name: 'Close',
    nodes: [node('t', 'trigger.manual'), node('set', 'action.setTicketStatus', { status: 'Done' }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'set' } }, { id: 'e2', from: { node: 'set', port: 'next' }, to: { node: 'end' } }]
  })
  assert.equal(reads, 0, 'nothing listens yet: nothing is read')
  const watchId = await save({
    name: 'Watch',
    nodes: [node('t', 'trigger.ticket', { to: ['Done'], from: [] }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }]
  })
  // Two reads: the first listening tick (the baseline, Todo) has finished
  for (let i = 0; i < 200 && reads < 2; i++) await new Promise((r) => setTimeout(r, 25))
  assert.ok(reads >= 2, `the watch read the tracker (${reads} reads)`)
  const ran = await s.request('workflow.run', { projectId: 'p1', workflowId: closeId, worktreeId: 'wa' })
  assert.equal(ran.ok, true, JSON.stringify(ran))
  let runs = []
  for (let i = 0; i < 200 && runs.length === 0; i++) {
    runs = (await s.request('workflowRun.list', { projectId: 'p1', workflowId: watchId })).result.runs
    if (runs.length === 0) await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(runs.length, 1)
  assert.equal(runs[0].by, 'ticket')
  const run = (await s.request('workflowRun.get', { projectId: 'p1', runId: runs[0].id })).result.run
  assert.deepEqual([run.subject, run.trigger], [{ repositoryId: 'r1', worktreeId: 'wa' }, { kind: 'ticket', by: 'ticket', test: false, from: 'Todo', to: 'Done', byWorkflow: true }])
  for (let i = 0; i < 200 && readsBeforeAnswer === undefined; i++) await new Promise((r) => setTimeout(r, 25))
  assert.equal(readsBeforeAnswer, true, 'the watch read the change before the step heard back')
  assert.equal((await s.request('project.delete', { projectId: 'p1' })).ok, true)
})

test('the ticket search (W7c): a ticket entering an any-ticket trigger\'s status starts the workflow with no worktree; a failed search is the workflow\'s problem until the next good one', async (t) => {
  /** What the fake tracker's search answers, or throws while `failing` */
  const tickets = []
  let failing = false
  let searches = 0
  /** Searches whose filter includes Done (the test's second filter) */
  let doneSearches = 0
  const tracker = {
    manifest: { id: 'tracker', version: '1.0.0', name: 'Tracker', description: '', defaultEnabled: true },
    setup: () => ({
      handlers: {},
      ticketProvider: { id: 'tracker', hint: 'a tracker ticket', owns: (id) => /^ENG-\d+$/.test(id), parse: () => null, label: (id) => id, url: () => null },
      ticketWriter: {
        id: 'tracker',
        search: async (filter) => {
          searches++
          if (filter.statuses.includes('Done')) doneSearches++
          if (failing) throw new Error('the tracker is down')
          return tickets.filter((x) => filter.statuses.includes(x.status))
        }
      }
    })
  }
  const s = await server(t, { plugins: [tracker], ticketWatch: { tickMs: 25 } })
  const saved = await s.request('workflow.save', {
    projectId: 'p1',
    workflow: {
      name: 'Review', enabled: true, inputs: [], settings: { concurrency: 'skip' },
      nodes: [node('t', 'trigger.ticket', { scope: 'any', provider: 'tracker', statuses: ['In Review'] }), node('end', 'logic.end')],
      edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }]
    }
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.deepEqual(saved.result.problems, [])
  const id = saved.result.id
  const until = async (pred, what) => {
    for (let i = 0; i < 400; i++) {
      if (await pred()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail(`${what} did not happen`)
  }
  // The baseline: the first good answer starts nothing
  await until(() => searches >= 1, 'the baseline search')
  tickets.push({ id: 'ENG-9', status: 'In Review', statusKind: 'started', title: 'Fix it', url: 'https://tracker.example/ENG-9' })
  let runs = []
  await until(async () => {
    runs = (await s.request('workflowRun.list', { projectId: 'p1', workflowId: id })).result.runs
    return runs.length > 0
  }, 'a run for ENG-9')
  assert.equal(runs.length, 1)
  const run = (await s.request('workflowRun.get', { projectId: 'p1', runId: runs[0].id })).result.run
  assert.deepEqual([run.subject, run.trigger], [null, { kind: 'ticket', by: 'ticket', test: false, scope: 'any', event: 'entered', ticket: { id: 'ENG-9', status: 'In Review', title: 'Fix it', url: 'https://tracker.example/ENG-9' } }])
  const problem = () => s.trek.projects.require('p1').workflows.find((w) => w.id === id).lastTriggerProblem
  failing = true
  await until(() => problem()?.text.startsWith('Ticket search failed: '), 'the search failure on the workflow')
  assert.equal(problem().text, 'Ticket search failed: Tracker: the tracker is down')
  failing = false
  await until(() => problem() === undefined, 'the problem clearing')
  // A new filter takes a new baseline, whose good search clears only a search failure: another problem stays
  const refilter = (statuses, text) => s.trek.projects.apply('p1', (d) => {
    const w = d.workflows.find((x) => x.id === id)
    w.nodes[0].config.statuses = statuses
    w.lastTriggerProblem = { at: 1, text }
  })
  refilter(['In Review', 'Done'], 'Review did not start: something else')
  // Wait for a search with the new filter: its answer is the new baseline, taken with the refusal stored
  await until(() => doneSearches >= 1, 'a search with the new filter')
  // and one more tick, so that search's answer has been handled
  const after = searches
  await until(() => searches > after, 'the next search')
  assert.equal(problem()?.text, 'Review did not start: something else')
  // A search failure stored before (a restart) goes at the baseline
  refilter(['In Review'], 'Ticket search failed: Tracker: an old failure')
  await until(() => problem() === undefined, 'the stored search failure clearing')
  assert.equal((await s.request('workflowRun.list', { projectId: 'p1', workflowId: id })).result.runs.length, 1, 'ENG-9 entered once')
  assert.equal((await s.request('project.delete', { projectId: 'p1' })).ok, true)
})

/**
 * W4a: a client of the server's trek-dev MCP endpoint for project p1. Its token is the one the server hands
 * an agent session it launches there (the session manager's mcpAccess), read here so no agent is launched.
 */
async function mcpClient(trek, projectId = 'p1') {
  await trek.ready
  const access = trek.sessions.deps.mcpAccess?.(projectId)
  assert.ok(access, 'the MCP endpoint is up')
  let id = 1
  const rpc = async (method, params) => {
    const res = await fetch(access.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params })
    })
    return res.json()
  }
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  /** A tool's answer: its JSON, or the error text */
  const call = async (name, args) => {
    const { result } = await rpc('tools/call', { name, arguments: args })
    const text = result?.content?.[0]?.text ?? ''
    return result?.isError ? { error: text } : JSON.parse(text)
  }
  return { rpc, call }
}

test('W4a: over the MCP endpoint an agent runs a workflow, answers its Request decision, and reads the run that set the tag', async (t) => {
  const project = {
    ...PROJECT,
    settings: { worktreeTags: [{ id: 'tag-ready', name: 'Ready', color: '#0a0' }] },
    globalSessions: [{ id: 'agent-1', title: 'Release check', llm: { provider: 'claude' }, status: 'idle', queue: [] }],
    repositories: [{
      id: 'r1', name: 'app', path: join(tmpdir(), 'trek-no-such-repo'), branchData: {},
      worktrees: [{ id: 'wa', name: 'a', path: join(tmpdir(), 'trek-no-such-worktree'), branch: 'feature/a', isMain: false, loaded: true, sessions: [] }]
    }]
  }
  const s = await server(t, { project, mcp: true })
  const saved = await s.request('workflow.save', {
    projectId: 'p1',
    workflow: {
      name: 'Release', enabled: true, inputs: [], settings: { concurrency: 'skip' },
      nodes: [
        node('t', 'trigger.manual'),
        node('ask', 'decide.request', { question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }] }),
        node('tag', 'action.setTag', { tag: 'tag-ready' }),
        node('end', 'logic.end')
      ],
      edges: [
        { id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'ask' } },
        { id: 'e2', from: { node: 'ask', port: 'ship' }, to: { node: 'tag' } },
        { id: 'e3', from: { node: 'ask', port: 'hold' }, to: { node: 'end' } },
        { id: 'e4', from: { node: 'tag', port: 'next' }, to: { node: 'end' } }
      ]
    }
  })
  assert.deepEqual([saved.ok, saved.result?.problems], [true, []], JSON.stringify(saved))
  const mcp = await mcpClient(s.trek)
  const names = (await mcp.rpc('tools/list', {})).result.tools.map((tool) => tool.name)
  for (const name of ['list_workflows', 'list_workflow_runs', 'get_workflow_run', 'run_workflow', 'cancel_workflow_run', 'answer_workflow_decision']) assert.ok(names.includes(name), name)
  const [listed] = await mcp.call('list_workflows', {})
  assert.deepEqual([listed.name, listed.trigger, listed.runnable], ['Release', 'manual', true])
  const ran = await mcp.call('run_workflow', { workflow: 'release', worktreeId: 'wa', terminalId: 'agent-1', reason: 'the build is green' })
  assert.equal(typeof ran.runId, 'string', JSON.stringify(ran))
  const until = async (status) => {
    let run
    for (let i = 0; i < 200; i++) {
      run = await mcp.call('get_workflow_run', { runId: ran.runId })
      if (run.status === status) return run
      await new Promise((r) => setTimeout(r, 20))
    }
    return run
  }
  const waiting = await until('waiting')
  assert.deepEqual(waiting.decision, { question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }], nodeId: 'ask', step: 1 })
  assert.deepEqual((await mcp.call('list_workflow_runs', { workflow: 'Release' })).map((r) => [r.id, r.waiting, r.subject]), [[ran.runId, 'Ship it?', { worktreeId: 'wa', branch: 'feature/a' }]])
  assert.deepEqual(await mcp.call('answer_workflow_decision', { runId: ran.runId, option: 'ship it', terminalId: 'agent-1', reason: 'release day' }), { answered: 'ship' })
  const done = await until('succeeded')
  assert.deepEqual(done.steps.map((x) => [x.nodeId, x.status]), [['t', 'succeeded'], ['ask', 'succeeded'], ['tag', 'succeeded'], ['end', 'succeeded']])
  assert.equal(s.trek.projects.require('p1').repositories[0].branchData['feature/a'].tag, 'tag-ready', 'the Set tag step ran')
  const run = (await s.request('workflowRun.get', { projectId: 'p1', runId: ran.runId })).result.run
  assert.deepEqual([run.trigger.by, run.startedBy, run.steps[1].answeredBy], [
    'mcp', { terminalId: 'agent-1', sessionTitle: 'Release check', reason: 'the build is green' }, { kind: 'mcp', terminalId: 'agent-1', sessionTitle: 'Release check', reason: 'release day' }
  ])
  assert.deepEqual(await mcp.call('answer_workflow_decision', { runId: ran.runId, option: 'ship' }), { error: `run ${ran.runId} isn't waiting on a decision` })
})

test("worker servers 2a: a bound worker project's MCP endpoint lists and calls home's tools over the binding connection", async (t) => {
  // A hidden worker project already bound once: a reused bind needs no matching repository (no git here).
  const s = await server(t, { project: { ...PROJECT, workerOf: { serverId: 'S', projectId: 'HP' } }, mcp: true })
  const homeTools = [{ name: 'list_tasks', description: "home's tasks", inputSchema: { type: 'object', properties: {} } }]
  const bound = await s.request('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'h', origin: null }], homeTools, homeInstructions: "home's MCP" })
  assert.deepEqual([bound.ok, bound.result?.projectId], [true, 'p1'], JSON.stringify(bound))
  const mcp = await mcpClient(s.trek)
  const listed = (await mcp.rpc('tools/list', {})).result.tools
  assert.deepEqual(listed.map((tool) => tool.name), ['list_tasks'])
  const called = mcp.call('list_tasks', {})
  const toolCall = await s.frame((f) => f.type === 'event' && f.event === 'worker.toolCall', 'worker.toolCall')
  assert.deepEqual([toolCall.payload.projectId, toolCall.payload.tool], ['p1', 'list_tasks'])
  const answered = await s.request('worker.toolResult', { projectId: 'p1', callId: toolCall.payload.callId, result: { tasks: ['a'] } })
  assert.deepEqual([answered.ok, answered.result], [true, null])
  assert.deepEqual(await called, { tasks: ['a'] })
  // The binding connection closes: home's tools are still listed but a call says home is not connected.
  s.ws.close()
  for (let i = 0; i < 100; i++) {
    const out = await mcp.call('list_tasks', {})
    // A call sent as the socket closed fails with the close (drop); later ones find no connection.
    if (out.error === 'the home server is not connected: its tools are not available now') return
    if (out.error) assert.equal(out.error, 'the home server disconnected before answering')
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.fail('the call never failed')
})

test('worker servers 2a: after a restart a project last bound with home\'s tools lists none and its calls say home is not connected', async (t) => {
  // Saved by a bind that carried homeTools (workerOf.bridged); this server has just started: no binding yet.
  const s = await server(t, { project: { ...PROJECT, workerOf: { serverId: 'S', projectId: 'HP', bridged: true } }, mcp: true })
  const mcp = await mcpClient(s.trek)
  assert.deepEqual((await mcp.rpc('tools/list', {})).result.tools, [])
  assert.deepEqual(await mcp.call('create_worktree', { branch: 'x' }), { error: 'the home server is not connected: its tools are not available now' })
  // Home binds again: its tools.
  const homeTools = [{ name: 'list_tasks', description: "home's tasks", inputSchema: { type: 'object', properties: {} } }]
  const bound = await s.request('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'h', origin: null }], homeTools })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  assert.deepEqual((await mcp.rpc('tools/list', {})).result.tools.map((tool) => tool.name), ['list_tasks'])
})

test('worker servers 2a: an agent on a worker calls a tool and home runs it in the home project', async (t) => {
  // The worker's hidden project for home's `hp`, already bound once (a reused bind needs no git).
  const worker = await server(t, { project: { ...PROJECT, workerOf: { serverId: 'HOME', projectId: 'hp' } }, mcp: true, serverId: 'WORKER' })
  const home = await server(t, {
    project: {
      ...PROJECT,
      id: 'hp',
      repositories: [{
        id: 'r1', name: 'app', path: join(tmpdir(), 'trek-no-such-repo'), branchData: {},
        worktrees: [{ id: 'wa', name: 'a', path: join(tmpdir(), 'trek-no-such-worktree'), branch: 'feature/home-only', isMain: false, loaded: true, sessions: [] }]
      }]
    },
    mcp: true,
    serverId: 'HOME'
  })
  await home.trek.ready
  const attached = await home.request('project.attachWorker', { projectId: 'hp', url: `ws://127.0.0.1:${worker.port}`, token: worker.token })
  assert.equal(attached.ok, true, JSON.stringify(attached))
  const mcp = await mcpClient(worker.trek, 'p1')
  // Once home's link has bound with its tools, the worker's list_worktrees is home's (home's branch).
  let listed
  for (let i = 0; i < 250; i++) {
    listed = await mcp.call('list_worktrees', {})
    if (JSON.stringify(listed).includes('feature/home-only')) break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.match(JSON.stringify(listed), /feature\/home-only/, JSON.stringify(listed))
  // The guard on home: a terminalId that is no session of this worker is refused.
  assert.deepEqual(await mcp.call('list_worktrees', { terminalId: 'nobody' }), { error: 'terminalId is not a session on this worker server (or home has not seen it yet)' })
})
