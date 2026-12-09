// scripts/serverWorkflowWorkers.test.mjs — 2c-1: runs on worker worktrees (engine, env, steps) against a combined view
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfwork-')); dirs.push(d); return d }
const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const workflow = (nodes, edges, over = {}) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over })
const line = (nodes) => workflow(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))

const MAC = { id: 'wk1', name: 'mac-mini' }
/** A worker row as WorkerHub.decoratedFor shows it: in home's repo, with `server` (and serverOffline while down) */
const workerRow = (over = {}) => ({ id: 'kw', name: 'feat-mac', path: '/mac/app-feat-mac', branch: 'feat/mac', isMain: false, loaded: true, sessions: [], server: MAC, ...over })

/**
 * Home's saved project has wt1; the view adds the worker row `kw` (and any sessions `workerSessions` lists).
 * `offline()` marks the worker down (as the overlay does: serverOffline, sessions without ptyId).
 */
function setup(workflows, { env: more = {}, handlers = {} } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: { 'feat/mac': { tag: 'review' } }, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const worker = { offline: false, sessions: [] }
  const view = (id) => {
    const p = structuredClone(projects.require(id))
    const sessions = worker.sessions.map((s) => (worker.offline ? { ...s, ptyId: undefined } : s))
    p.repositories[0].worktrees.push(workerRow({ sessions, ...(worker.offline ? { serverOffline: true } : {}) }))
    return p
  }
  let clock = 1_000
  const timers = []
  const calls = []
  const env = {
    now: () => clock,
    branchState: async () => { throw new Error('home git must not be asked for a worker worktree') },
    call: async (_p, method, params) => { calls.push([method, params]); return null },
    startSession: (p) => { calls.push(['startSession', p]); return 's1' },
    sessionStatus: (projectId, id) => {
      const s = view(projectId).repositories[0].worktrees.flatMap((w) => w.sessions).find((x) => x.id === id)
      return s ? { status: s.status, running: s.ptyId !== undefined, decision: s.decision !== undefined } : undefined
    },
    workerState: (_p, workerId) => (workerId !== MAC.id ? 'gone' : worker.offline ? 'offline' : 'online'),
    shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
    ...more
  }
  let ids = 0
  const runsDir = tempDir()
  const runs = new WorkflowRunStore(runsDir)
  const engine = new WorkflowEngine({
    projects, runs, env, view, handlers: { ...NODE_HANDLERS, ...handlers }, newId: () => `run${++ids}`,
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } }
  return { engine, projects, runs, runsDir, view, worker, calls, timers, tick, env }
}
const ON_WORKER = { repositoryId: 'r1', worktreeId: 'kw' }

test('a run can start on a worker row: start, values and the set_* steps read the combined view', async () => {
  const w = line([node('t', 'trigger.manual'), node('tag', 'action.setTag', { tag: 'done' }), node('end', 'logic.end')])
  const s = setup([w])
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.calls[0], ['branch.setTag', { repoId: 'r1', branch: 'feat/mac', tag: 'done' }])
  assert.equal(s.engine.view('p1').repositories[0].worktrees.some((x) => x.id === 'kw'), true)
})

test('without a view dependency the engine reads the saved project (a worker row is not found)', () => {
  const s = setup([line([node('t', 'trigger.manual'), node('end', 'logic.end')])])
  const plain = new WorkflowEngine({ projects: s.projects, runs: new WorkflowRunStore(tempDir()), env: s.env })
  assert.throws(() => plain.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }), (err) => err.code === 'NOT_FOUND')
})
