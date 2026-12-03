// scripts/serverWorkflowWiring.test.mjs — workflows wired into a real server (server.ts) on a loopback
// port: the welcome's capability, a run end to end, its run file, and a deleted project's runs gone;
// a server without a runs dir answers TOOL_ERROR. Nothing outside the test's temp folder is touched;
// no git, no agents (the project has no repositories, the workflow no agent step).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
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

async function server(t, { runs = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-wf-wiring-'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((config) => { token = addToken(config, 'test') })
  const files = new ProjectStore(join(dir, 'projects'))
  const runsDir = join(dir, 'workflow-runs')
  const trek = startServer(
    store,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, [structuredClone(PROJECT)]), store: files },
    { sweepStaleMoves: false, historyDir: join(dir, 'history'), ...(runs ? { workflowRunsDir: runsDir } : {}) }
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
  return { welcome, request, runsDir }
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
  assert.deepEqual(run.trigger, { kind: 'manual', by: 'user' })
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
