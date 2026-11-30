// scripts/simPlugin.test.mjs — the built-in iOS Simulator plugin's skeleton (iOS Simulator S1a): registration,
// macOS-only manifest, and not-available elsewhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { pluginPathChecks } from '../server/src/plugins/coreChecks.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { dispatchV2, isCoreMethod } from '../server/src/v2.ts'
import { MCP_TOOLS } from '../server/src/mcp/tools.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { SIM_MANIFEST } from '../plugins/sim/manifest.ts'
import { machineProblem, NEEDS_APPLE_SILICON, setupSim } from '../plugins/sim/server/index.ts'
import { removeDir, removeDirWhenFree } from './testPlatform.mjs'

process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' })
const FAKE = join(import.meta.dirname, 'fixtures', 'fakeTrekSim.mjs')

test('sim is built in, macOS only, before env and campsite', () => {
  const ids = BUILTIN_SERVER_PLUGINS.map((p) => p.manifest.id)
  assert.ok(ids.includes('sim'))
  assert.ok(ids.indexOf('sim') < ids.indexOf('env'))
  assert.equal(ids.at(-1), 'campsite')
  assert.deepEqual(SIM_MANIFEST.platforms, ['darwin'])
  assert.equal(SIM_MANIFEST.repoSettings.projectDevice, 'string')
})

function setup(t, platform) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-sim-plugin-'))
  t.after(() => removeDir(dir))
  const projects = { p1: { id: 'p1', settings: {}, globalSessions: [], repositories: [] } }
  return createPluginRegistry({
    plugins: BUILTIN_SERVER_PLUGINS.filter((p) => p.manifest.id === 'sim'),
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: {
      require: (id) => {
        if (!projects[id]) throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
        return projects[id]
      },
      all: () => Object.values(projects)
    },
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((tool) => tool.name),
    env: {},
    warn: () => {},
    platform
  })
}

test('sim is not available on linux: listed available: false and answers nothing', (t) => {
  const registry = setup(t, 'linux')
  assert.deepEqual(registry.presence(), [{ id: 'sim', version: '1.0.0', defaultEnabled: true, available: false }])
  assert.equal(registry.handler('sim.status'), undefined)
})

test('sim is available on darwin', (t) => {
  const registry = setup(t, 'darwin')
  assert.deepEqual(registry.presence(), [{ id: 'sim', version: '1.0.0', defaultEnabled: true }])
})

/** A project over a real repo and worktree, the sim plugin on a registry with the fake helper, and the project's events. */
async function simHarness(t, { env = {}, projectDevice = 'U1', machine = { platform: 'darwin', arch: 'arm64' }, helperCommand = process.execPath } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-harness-')))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  writeFileSync(join(a, 'f'), 'x\n')
  git(a, 'add', '.')
  git(a, 'commit', '-q', '-m', 'init')
  git(a, 'worktree', 'add', '-q', '-b', 'feature-x', `${a}-feature-x`)
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'a', name: 'a', path: a }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  const data = join(dir, 'data')
  mkdirSync(data)
  const registry = createPluginRegistry({
    plugins: [{ manifest: SIM_MANIFEST, setup: (host) => setupSim(host, { helperCommand, helperArgs: [FAKE], spawnEnv: env, machine }) }],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: data,
    hub,
    projects,
    isCoreMethod,
    coreToolNames: [],
    paths: pluginPathChecks({ projects, store, poller }),
    warn: () => {},
    // The sim plugin is macOS only; its server half runs anywhere over the fake helper, so Linux and Windows CI test it.
    platform: 'darwin'
  })
  t.after(async () => {
    await registry.dispose()
    poller.stop()
    store.close()
    await removeDirWhenFree(dir)
  })
  const ctx = { store, hub, subscriber: { send: () => {} }, projects, poller, sessions: { blockPath: () => () => {}, refreshAttention: () => {} }, caller: 'main', events: { send: () => {} }, plugins: registry }
  const call = (method, params) => dispatchV2(method, params, ctx)
  const created = await call('project.create', { name: 'P', repositories: [{ path: a }] })
  const projectId = created.result.projectId
  await poller.refresh(a)
  const repo = projects.require(projectId).repositories[0]
  const worktreeId = repo.worktrees.find((w) => w.path === `${a}-feature-x`).id
  if (projectDevice) {
    const set = await call('repo.setPluginSettings', { projectId, repoId: repo.id, pluginId: 'sim', values: { projectDevice } })
    assert.equal(set.ok, true, JSON.stringify(set))
  }
  const events = []
  hub.subscribe(`project:${projectId}`, { send: () => {}, event: (event, payload) => (events.push({ event, payload }), true) })
  return {
    projectId,
    worktreeId,
    events,
    callRaw: (method, params) => call(method, params),
    call: async (method, params) => {
      const res = await call(method, params)
      assert.equal(res.ok, true, JSON.stringify(res))
      return res.result
    },
    refused: (res, code, reason) => {
      assert.equal(res.ok, false, JSON.stringify(res))
      assert.equal(res.error.code, code, res.error.message)
      if (reason !== undefined) assert.equal(res.error.details?.reason, reason)
    },
    waitFor: async (cond) => {
      const end = Date.now() + 5000
      while (!cond()) {
        assert.ok(Date.now() < end, 'timed out')
        await new Promise((r) => setTimeout(r, 10))
      }
    }
  }
}

test('worktreeDevice, boot, shutdown and the sim.device event', async (t) => {
  const s = await simHarness(t)
  assert.equal((await s.call('sim.status', {})).available, true)
  const { devices } = await s.call('sim.devices', {})
  assert.equal(devices[0].udid, 'U1')
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const wd = await s.call('sim.worktreeDevice', ids)
  assert.equal(wd.udid, 'U1')
  assert.equal(wd.device.name, 'iPhone 17 Pro')
  await s.call('sim.boot', ids)
  await s.waitFor(() => s.events.some((e) => e.event === 'sim.device' && e.payload.state === 'booted'))
  await s.call('sim.shutdown', ids)
  await s.waitFor(() => s.events.some((e) => e.event === 'sim.device' && e.payload.state === 'shutdown'))
})

test('no project device: worktreeDevice says null, boot is NOT_FOUND no-device', async (t) => {
  const s = await simHarness(t, { projectDevice: '' })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  assert.deepEqual(await s.call('sim.worktreeDevice', ids), { udid: null, device: null })
  s.refused(await s.callRaw('sim.boot', ids), 'NOT_FOUND', 'no-device')
})

test('a device the helper does not list is NOT_FOUND no-device', async (t) => {
  const s = await simHarness(t, { projectDevice: 'GONE' })
  s.refused(await s.callRaw('sim.shutdown', { projectId: s.projectId, worktreeId: s.worktreeId }), 'NOT_FOUND', 'no-device')
})

test('helper unavailable: status says why; boot is TOOL_ERROR unavailable', async (t) => {
  const s = await simHarness(t, { env: { FAKE_SIM_HELLO: 'noxcode' } })
  const st = await s.call('sim.status', {})
  assert.equal(st.available, false)
  assert.match(st.problem, /Xcode 27/)
  s.refused(await s.callRaw('sim.boot', { projectId: s.projectId, worktreeId: s.worktreeId }), 'TOOL_ERROR', 'unavailable')
})

test('only an Intel Mac is refused up front', () => {
  assert.equal(machineProblem({ platform: 'darwin', arch: 'x64' }), NEEDS_APPLE_SILICON)
  assert.equal(machineProblem({ platform: 'darwin', arch: 'arm64' }), undefined)
  assert.equal(machineProblem({ platform: 'linux', arch: 'x64' }), undefined)
  assert.match(NEEDS_APPLE_SILICON, /^The iOS Simulator needs an Apple silicon Mac \(Xcode 27 runs only on Apple silicon\)$/)
})

test('an Intel Mac: status says Apple silicon without spawning trek-sim; the other methods are TOOL_ERROR unavailable', async (t) => {
  // A helper command that can't run: had it been spawned, the problem would say so instead.
  const s = await simHarness(t, { machine: { platform: 'darwin', arch: 'x64' }, helperCommand: '/nonexistent/trek-sim' })
  assert.deepEqual(await s.call('sim.status', {}), { available: false, problem: NEEDS_APPLE_SILICON })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  for (const [method, params] of [['sim.devices', {}], ['sim.boot', ids], ['sim.shutdown', ids]]) {
    const res = await s.callRaw(method, params)
    s.refused(res, 'TOOL_ERROR', 'unavailable')
    assert.equal(res.error.message, NEEDS_APPLE_SILICON)
  }
})

test('booting a booting device is CONFLICT bad-state', async (t) => {
  const s = await simHarness(t, { env: { FAKE_SIM_BOOT_MS: '1000' } })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const first = s.callRaw('sim.boot', ids)
  await s.waitFor(() => s.events.some((e) => e.payload.state === 'booting'))
  s.refused(await s.callRaw('sim.boot', ids), 'CONFLICT', 'bad-state')
  assert.equal((await first).ok, true)
})

test('a stale project device: worktreeDevice says null', async (t) => {
  const s = await simHarness(t, { projectDevice: 'GONE' })
  assert.deepEqual(await s.call('sim.worktreeDevice', { projectId: s.projectId, worktreeId: s.worktreeId }), { udid: null, device: null })
})

test('the helper saying NOT_FOUND for a listed device is NOT_FOUND no-device', async (t) => {
  const s = await simHarness(t, { env: { FAKE_SIM_BOOT_NOT_FOUND: '1' } })
  s.refused(await s.callRaw('sim.boot', { projectId: s.projectId, worktreeId: s.worktreeId }), 'NOT_FOUND', 'no-device')
})

test('the plugin off for the project: boot and worktreeDevice are TOOL_ERROR off, before any helper call', async (t) => {
  const s = await simHarness(t)
  await s.call('project.updateSettings', { projectId: s.projectId, settings: { plugins: { sim: { enabled: false } } } })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  s.refused(await s.callRaw('sim.boot', ids), 'TOOL_ERROR', 'off')
  s.refused(await s.callRaw('sim.worktreeDevice', ids), 'TOOL_ERROR', 'off')
  assert.ok(!s.events.some((e) => e.event === 'sim.device'), 'nothing booted')
})
