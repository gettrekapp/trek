// scripts/simPlugin.test.mjs — the built-in iOS Simulator plugin's skeleton (iOS Simulator S1a): registration,
// macOS-only manifest, and not-available elsewhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { pluginPathChecks } from '../server/src/plugins/coreChecks.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { createActivityFeed } from '../server/src/activity.ts'
import { dispatchV2, isCoreMethod } from '../server/src/v2.ts'
import { MCP_TOOLS } from '../server/src/mcp/tools.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { SIM_MANIFEST } from '../plugins/sim/manifest.ts'
import { machineProblem, NEEDS_APPLE_SILICON, setupSim } from '../plugins/sim/server/index.ts'
import { samePath } from '../src/host/pathContainment.ts'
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
async function simHarness(t, { env = {}, projectDevice = 'U1', machine = { platform: 'darwin', arch: 'arm64' }, helperCommand = process.execPath, branches = [], viewers } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-harness-')))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  writeFileSync(join(a, 'f'), 'x\n')
  git(a, 'add', '.')
  git(a, 'commit', '-q', '-m', 'init')
  git(a, 'worktree', 'add', '-q', '-b', 'feature-x', `${a}-feature-x`)
  for (const b of branches) git(a, 'worktree', 'add', '-q', '-b', b, `${a}-${b}`)
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'a', name: 'a', path: a }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  const data = join(dir, 'data')
  mkdirSync(data)
  const helperLogFile = join(dir, 'helper.log')
  const forgetFile = join(dir, 'forget.txt')
  const activity = createActivityFeed({ warn: () => {} })
  const makeRegistry = () => createPluginRegistry({
    plugins: [{ manifest: SIM_MANIFEST, setup: (host) => setupSim(host, { helperCommand, helperArgs: [FAKE], spawnEnv: { FAKE_SIM_LOG: helperLogFile, FAKE_SIM_FORGET_FILE: forgetFile, ...env }, machine, sweepDelayMs: 0, ...(viewers ? { viewers } : {}) }) }],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: data,
    hub,
    projects,
    isCoreMethod,
    coreToolNames: [],
    paths: pluginPathChecks({ projects, store, poller }),
    warn: () => {},
    // The sim plugin is macOS only; its server half runs anywhere over the fake helper, so Linux and Windows CI test it.
    platform: 'darwin',
    activity
  })
  let registry = makeRegistry()
  t.after(async () => {
    await registry.dispose()
    poller.stop()
    store.close()
    await removeDirWhenFree(dir)
  })
  const ctx = { store, hub, subscriber: { send: () => {} }, projects, poller, sessions: { blockPath: () => () => {}, refreshAttention: () => {} }, caller: 'main', events: { send: () => {} }, plugins: registry, activity }
  const call = (method, params) => dispatchV2(method, params, ctx)
  const created = await call('project.create', { name: 'P', repositories: [{ path: a }] })
  const projectId = created.result.projectId
  await poller.refresh(a)
  const repo = projects.require(projectId).repositories[0]
  // git may spell a path differently from ours (forward slashes, an 8.3 name on Windows): compare real paths.
  const wtId = (path) => projects.require(projectId).repositories[0].worktrees.find((w) => samePath(realpathSync.native(w.path), realpathSync.native(path))).id
  const worktreeId = wtId(`${a}-feature-x`)
  if (projectDevice) {
    const set = await call('repo.setPluginSettings', { projectId, repoId: repo.id, pluginId: 'sim', values: { projectDevice } })
    assert.equal(set.ok, true, JSON.stringify(set))
  }
  const events = []
  hub.subscribe(`project:${projectId}`, { send: () => {}, event: (event, payload) => (events.push({ event, payload }), true) })
  const devicesFile = join(data, 'plugins', 'sim', 'devices.json')
  return {
    projectId,
    worktreeId,
    events,
    a,
    poller,
    wtId,
    mainId: wtId(a),
    repoId: repo.id,
    /** Devices deleted outside Trek from now on (the fake leaves them out and answers NOT_FOUND) */
    forget: (...udids) => writeFileSync(forgetFile, udids.join(',')),
    devicesFile,
    /** A server restart: the plugin disposed, `before` run, the plugin set up again over the same data */
    restart: async (before) => {
      await registry.dispose()
      before?.()
      registry = makeRegistry()
      ctx.plugins = registry
    },
    /** The requests the fake helper got, in order */
    helperLog: () => (existsSync(helperLogFile) ? readFileSync(helperLogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    /** The own-device records in devices.json */
    ownRecords: () => (existsSync(devicesFile) ? JSON.parse(readFileSync(devicesFile, 'utf8')).own : []),
    /** The plugin registry now (a restart makes a new one) */
    registry: () => registry,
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
  assert.deepEqual(await s.call('sim.worktreeDevice', ids), { udid: null, device: null, own: false, sharedWith: 0, ownProblem: "Choose the repository's simulator first" })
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
  assert.deepEqual(await s.call('sim.worktreeDevice', { projectId: s.projectId, worktreeId: s.worktreeId }), { udid: null, device: null, own: false, sharedWith: 0, ownProblem: "Choose the repository's simulator first" })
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

// iOS Simulator S3: a worktree's own simulator.

const ownedEvents = (s, worktreeId) => s.events.filter((e) => e.event === 'sim.owned' && e.payload.worktreeId === worktreeId)

test('own on: a fresh device like the project device, named for the branch; own again is the same; off is back on U1', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const before = await s.call('sim.worktreeDevice', ids)
  assert.equal(before.own, false)
  assert.equal(before.udid, 'U1')
  assert.equal(before.ownProblem, undefined)
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  assert.equal(on.own, true)
  assert.notEqual(on.udid, 'U1')
  assert.equal(on.device.name, 'Trek – a – feature-x')
  assert.equal(on.device.deviceType, 'iPhone 17 Pro')
  assert.equal(on.device.runtime, 'iOS 27.2')
  assert.equal(on.sharedWith, 0)
  const create = s.helperLog().find((r) => r.op === 'create')
  assert.equal(create.fromUdid, 'U1')
  assert.equal(create.name, 'Trek – a – feature-x')
  const wd = await s.call('sim.worktreeDevice', ids)
  assert.equal(wd.udid, on.udid)
  assert.equal(wd.own, true)
  assert.equal((await s.call('sim.setOwn', { ...ids, own: true })).udid, on.udid)
  assert.equal(s.helperLog().filter((r) => r.op === 'create').length, 1)
  const { devices } = await s.call('sim.devices', {})
  assert.equal(devices.find((d) => d.udid === on.udid).owned, true)
  assert.equal(devices.find((d) => d.udid === 'U1').owned, undefined)
  assert.equal(ownedEvents(s, s.worktreeId).length, 1)
  assert.deepEqual(s.ownRecords().map((r) => [r.udid, r.projectId, r.branch, r.name]), [[on.udid, s.projectId, 'feature-x', 'Trek – a – feature-x']])
  const off = await s.call('sim.setOwn', { ...ids, own: false })
  assert.equal(off.own, false)
  assert.equal(off.udid, 'U1')
  assert.ok(!(await s.call('sim.devices', {})).devices.some((d) => d.udid === on.udid))
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'delete').map((r) => r.udid), [on.udid])
  assert.equal(ownedEvents(s, s.worktreeId).length, 2)
  assert.deepEqual(s.ownRecords(), [])
  assert.equal((await s.call('sim.setOwn', { ...ids, own: false })).own, false)
  assert.equal(s.helperLog().filter((r) => r.op === 'delete').length, 1)
})

test('own on without a project device is NOT_FOUND no-device; ownProblem says choose one first', async (t) => {
  const s = await simHarness(t, { projectDevice: '' })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const res = await s.callRaw('sim.setOwn', { ...ids, own: true })
  s.refused(res, 'NOT_FOUND', 'no-device')
  assert.equal(res.error.message, "Choose the repository's simulator first")
  assert.equal((await s.call('sim.worktreeDevice', ids)).ownProblem, "Choose the repository's simulator first")
  assert.ok(!s.helperLog().some((r) => r.op === 'create'))
})

test('own on with a stale project device is NOT_FOUND no-device', async (t) => {
  const s = await simHarness(t, { projectDevice: 'GONE' })
  s.refused(await s.callRaw('sim.setOwn', { projectId: s.projectId, worktreeId: s.worktreeId, own: true }), 'NOT_FOUND', 'no-device')
})

test('a detached worktree: own on is CONFLICT no-branch; ownProblem says it needs a branch', async (t) => {
  const s = await simHarness(t)
  git(`${s.a}-feature-x`, 'checkout', '-q', '--detach')
  await s.poller.refresh(s.a)
  const ids = { projectId: s.projectId, worktreeId: s.wtId(`${s.a}-feature-x`) }
  s.refused(await s.callRaw('sim.setOwn', { ...ids, own: true }), 'CONFLICT', 'no-branch')
  const wd = await s.call('sim.worktreeDevice', ids)
  assert.equal(wd.ownProblem, 'Own simulators need a branch')
  assert.equal(wd.udid, 'U1')
  assert.equal((await s.call('sim.setOwn', { ...ids, own: false })).own, false)
})

test('own not a boolean is BAD_REQUEST', async (t) => {
  const s = await simHarness(t)
  for (const own of [undefined, 'true', 1]) s.refused(await s.callRaw('sim.setOwn', { projectId: s.projectId, worktreeId: s.worktreeId, own }), 'BAD_REQUEST')
})

test('sharedWith counts the other worktrees on the project device', async (t) => {
  const s = await simHarness(t)
  const main = { projectId: s.projectId, worktreeId: s.mainId }
  const fx = { projectId: s.projectId, worktreeId: s.worktreeId }
  assert.equal((await s.call('sim.worktreeDevice', fx)).sharedWith, 1)
  assert.equal((await s.call('sim.worktreeDevice', main)).sharedWith, 1)
  await s.call('sim.setOwn', { ...fx, own: true })
  assert.equal((await s.call('sim.worktreeDevice', main)).sharedWith, 0)
  assert.equal((await s.call('sim.worktreeDevice', fx)).sharedWith, 0)
})

test('an own device gone outside Trek: dropped, the worktree is back on the project device', async (t) => {
  // The fake forgets CREATED-1 as soon as it makes it: the next list no longer has it.
  const s = await simHarness(t, { env: { FAKE_SIM_FORGET: 'CREATED-1' } })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const res = await s.call('sim.setOwn', { ...ids, own: true })
  assert.equal(s.helperLog().filter((r) => r.op === 'create').length, 1)
  assert.equal(res.own, false)
  assert.equal(res.udid, 'U1')
  assert.deepEqual(s.ownRecords(), [])
  assert.equal(ownedEvents(s, s.worktreeId).length, 2, 'created, then dropped')
  const wd = await s.call('sim.worktreeDevice', ids)
  assert.equal(wd.own, false)
  assert.equal(wd.udid, 'U1')
})

test('a failed create records nothing', async (t) => {
  const s = await simHarness(t, { env: { FAKE_SIM_CREATE_FAIL: '1' } })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  s.refused(await s.callRaw('sim.setOwn', { ...ids, own: true }), 'TOOL_ERROR', 'failed')
  assert.deepEqual(s.ownRecords(), [])
  assert.equal((await s.call('sim.worktreeDevice', ids)).own, false)
  assert.equal(ownedEvents(s, s.worktreeId).length, 0)
})

test('two own-ons at once make one device', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId, own: true }
  const [one, two] = await Promise.all([s.call('sim.setOwn', ids), s.call('sim.setOwn', ids)])
  assert.equal(one.udid, two.udid)
  assert.equal(s.helperLog().filter((r) => r.op === 'create').length, 1)
  assert.equal(s.ownRecords().length, 1)
})

test('a failed call does not wedge the next one', async (t) => {
  const s = await simHarness(t, { projectDevice: 'GONE' })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId, own: true }
  s.refused(await s.callRaw('sim.setOwn', ids), 'NOT_FOUND', 'no-device')
  s.refused(await s.callRaw('sim.setOwn', ids), 'NOT_FOUND', 'no-device')
})

test('the plugin off for the project: setOwn is TOOL_ERROR off, before any helper call', async (t) => {
  const s = await simHarness(t)
  await s.call('project.updateSettings', { projectId: s.projectId, settings: { plugins: { sim: { enabled: false } } } })
  s.refused(await s.callRaw('sim.setOwn', { projectId: s.projectId, worktreeId: s.worktreeId, own: true }), 'TOOL_ERROR', 'off')
  assert.ok(!s.helperLog().some((r) => r.op === 'create' || r.op === 'list'))
})

test('a failed delete keeps the record: still own', async (t) => {
  const s = await simHarness(t, { env: { FAKE_SIM_DELETE_FAIL: '1' } })
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  s.refused(await s.callRaw('sim.setOwn', { ...ids, own: false }), 'TOOL_ERROR', 'failed')
  assert.deepEqual(s.ownRecords().map((r) => r.udid), [on.udid])
  const wd = await s.call('sim.worktreeDevice', ids)
  assert.equal(wd.own, true)
  assert.equal(wd.udid, on.udid)
})

test('the own device is what boot and shutdown act on', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  await s.call('sim.boot', ids)
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'boot').map((r) => r.udid), [on.udid])
  await s.call('sim.boot', { projectId: s.projectId, worktreeId: s.mainId })
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'boot').map((r) => r.udid), [on.udid, 'U1'])
})

test('own off after the device went outside Trek: succeeds, the record is gone', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  s.forget(on.udid)
  const off = await s.call('sim.setOwn', { ...ids, own: false })
  assert.equal(off.own, false)
  assert.equal(off.udid, 'U1')
  assert.deepEqual(s.ownRecords(), [])
  // The off path asks for the delete; the helper's NOT_FOUND counts as gone.
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'delete').map((r) => r.udid), [on.udid])
})

test('own off never deletes a device that is now the project device: the record is forgotten', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  await s.call('repo.setPluginSettings', { projectId: s.projectId, repoId: s.repoId, pluginId: 'sim', values: { projectDevice: on.udid } })
  const off = await s.call('sim.setOwn', { ...ids, own: false })
  assert.equal(off.own, false)
  assert.equal(off.udid, on.udid, 'back on the project device, which is that one')
  assert.ok(!s.helperLog().some((r) => r.op === 'delete'))
  assert.deepEqual(s.ownRecords(), [])
  assert.ok((await s.call('sim.devices', {})).devices.some((d) => d.udid === on.udid))
})

test('sharedWith: another worktree whose own device is gone counts as sharing', async (t) => {
  const s = await simHarness(t)
  const on = await s.call('sim.setOwn', { projectId: s.projectId, worktreeId: s.worktreeId, own: true })
  assert.equal((await s.call('sim.worktreeDevice', { projectId: s.projectId, worktreeId: s.mainId })).sharedWith, 0)
  s.forget(on.udid)
  assert.equal((await s.call('sim.worktreeDevice', { projectId: s.projectId, worktreeId: s.mainId })).sharedWith, 1)
})

// iOS Simulator S3: the boot limit.

test('sim.bootLimit and sim.setBootLimit: default 3, whole numbers 1–10', async (t) => {
  const s = await simHarness(t)
  assert.deepEqual(await s.call('sim.bootLimit', {}), { limit: 3 })
  assert.deepEqual(await s.call('sim.setBootLimit', { limit: 1 }), { limit: 1 })
  assert.deepEqual(await s.call('sim.bootLimit', {}), { limit: 1 })
  for (const limit of [0, 11, 1.5, '2', undefined]) s.refused(await s.callRaw('sim.setBootLimit', { limit }), 'BAD_REQUEST')
  assert.deepEqual(await s.call('sim.bootLimit', {}), { limit: 1 })
})

/** Own devices for the given worktree paths' branches: their udids by branch */
async function ownFor(s, branches) {
  const udids = {}
  for (const b of branches) udids[b] = (await s.call('sim.setOwn', { projectId: s.projectId, worktreeId: s.wtId(`${s.a}-${b}`), own: true })).udid
  return udids
}
const stateOf = async (s, udid) => (await s.call('sim.devices', {})).devices.find((d) => d.udid === udid).state
const bootWt = (s, path) => s.call('sim.boot', { projectId: s.projectId, worktreeId: s.wtId(path) })
const tickMs = () => new Promise((r) => setTimeout(r, 5))

test('limit 1: booting a second own device shuts the first down; the project device is never counted or shut', async (t) => {
  const s = await simHarness(t, { branches: ['feature-y'] })
  await s.call('sim.setBootLimit', { limit: 1 })
  const u = await ownFor(s, ['feature-x', 'feature-y'])
  await bootWt(s, s.a)
  assert.equal(await stateOf(s, 'U1'), 'booted')
  await bootWt(s, `${s.a}-feature-x`)
  assert.equal(await stateOf(s, u['feature-x']), 'booted')
  assert.ok(!s.helperLog().some((r) => r.op === 'shutdown'), 'room for one own device beside the project device')
  await bootWt(s, `${s.a}-feature-y`)
  const ops = s.helperLog().filter((r) => r.op === 'shutdown' || r.op === 'boot').map((r) => `${r.op} ${r.udid}`)
  assert.deepEqual(ops, ['boot U1', `boot ${u['feature-x']}`, `shutdown ${u['feature-x']}`, `boot ${u['feature-y']}`])
  assert.equal(await stateOf(s, u['feature-x']), 'shutdown')
  assert.equal(await stateOf(s, u['feature-y']), 'booted')
  assert.equal(await stateOf(s, 'U1'), 'booted')
})

test('the limit shuts an own device nobody is watching first, then the least recently used', async (t) => {
  const watched = new Set()
  const s = await simHarness(t, { branches: ['feature-y', 'feature-z'], viewers: (udid) => (watched.has(udid) ? 1 : 0) })
  await s.call('sim.setBootLimit', { limit: 2 })
  const u = await ownFor(s, ['feature-x', 'feature-y', 'feature-z'])
  await bootWt(s, `${s.a}-feature-x`)
  await tickMs()
  await bootWt(s, `${s.a}-feature-y`)
  await tickMs()
  watched.add(u['feature-x'])
  await bootWt(s, `${s.a}-feature-z`)
  // x is the least recently used, but watched: y goes.
  assert.equal(await stateOf(s, u['feature-y']), 'shutdown')
  assert.equal(await stateOf(s, u['feature-x']), 'booted')
  assert.equal(await stateOf(s, u['feature-z']), 'booted')
  watched.clear()
  await tickMs()
  await bootWt(s, `${s.a}-feature-y`)
  // Nobody watched: x (booted before z) goes.
  assert.equal(await stateOf(s, u['feature-x']), 'shutdown')
  assert.equal(await stateOf(s, u['feature-z']), 'booted')
  assert.equal(await stateOf(s, u['feature-y']), 'booted')
})

test('a failed shutdown of the one making room still boots the asked device', async (t) => {
  const s = await simHarness(t, { branches: ['feature-y'], env: { FAKE_SIM_SHUTDOWN_FAIL: '1' } })
  await s.call('sim.setBootLimit', { limit: 1 })
  const u = await ownFor(s, ['feature-x', 'feature-y'])
  await bootWt(s, `${s.a}-feature-x`)
  await bootWt(s, `${s.a}-feature-y`)
  assert.ok(s.helperLog().some((r) => r.op === 'shutdown' && r.udid === u['feature-x']))
  assert.equal(await stateOf(s, u['feature-x']), 'booted')
  assert.equal(await stateOf(s, u['feature-y']), 'booted')
})

// iOS Simulator S3: teardown and the start-up sweep.

test('remove with sim:destroy ticked: the own device and its record are gone', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  const { items } = await s.call('worktree.teardownPlan', { ...ids, op: 'remove' })
  const item = items.find((i) => i.id === 'sim:destroy')
  assert.ok(item, JSON.stringify(items))
  assert.equal(item.checked, true)
  assert.equal(item.label, 'Delete this worktree\'s simulator “Trek – a – feature-x”')
  await s.call('worktree.remove', { ...ids, teardown: ['sim:destroy'] })
  assert.ok(!(await s.call('sim.devices', {})).devices.some((d) => d.udid === on.udid))
  assert.deepEqual(s.ownRecords(), [])
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'delete').map((r) => r.udid), [on.udid])
  assert.equal(ownedEvents(s, s.worktreeId).length, 2, 'created, then deleted')
})

test('remove with sim:destroy unticked: Trek forgets the device, which stays', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  await s.call('worktree.remove', { ...ids, teardown: [] })
  await s.waitFor(() => s.ownRecords().length === 0)
  assert.ok(!s.helperLog().some((r) => r.op === 'delete'))
  const kept = (await s.call('sim.devices', {})).devices.find((d) => d.udid === on.udid)
  assert.ok(kept)
  assert.equal(kept.owned, undefined)
})

test('a promote plan has no sim item', async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  await s.call('sim.setOwn', { ...ids, own: true })
  const { items } = await s.call('worktree.teardownPlan', { ...ids, op: 'promote' })
  assert.ok(!items.some((i) => i.id.startsWith('sim:')), JSON.stringify(items))
})

test('on start, an own device whose branch has no worktree is deleted; a live one is kept', async (t) => {
  const devicesEnv = JSON.stringify([
    { udid: 'U1', name: 'iPhone 17 Pro', state: 'shutdown', runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro' },
    { udid: 'U2', name: 'Trek – a – gone', state: 'shutdown', runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro' },
    { udid: 'U3', name: 'Trek – a – feature-x', state: 'shutdown', runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro' }
  ])
  const s = await simHarness(t, { env: { FAKE_SIM_DEVICES: devicesEnv } })
  const rec = (udid, branch) => ({ udid, projectId: s.projectId, repoId: s.repoId, branch, name: `Trek – a – ${branch}`, createdAt: 1, lastUsed: 1 })
  await s.restart(() => {
    mkdirSync(join(s.devicesFile, '..'), { recursive: true })
    writeFileSync(s.devicesFile, JSON.stringify({ version: 1, bootLimit: 3, own: [rec('U2', 'gone'), rec('U3', 'feature-x')] }))
  })
  await s.waitFor(() => s.helperLog().some((r) => r.op === 'delete'))
  await s.waitFor(() => s.ownRecords().length === 1)
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'delete').map((r) => r.udid), ['U2'])
  assert.deepEqual(s.ownRecords().map((r) => r.udid), ['U3'])
  assert.equal((await s.call('sim.worktreeDevice', { projectId: s.projectId, worktreeId: s.worktreeId })).udid, 'U3')
})

// iOS Simulator S3: TREK_SIM_UDID in a worktree session's env (sessionEnv).

test("sessionEnv: TREK_SIM_UDID is the worktree's device (its own one when on); nothing without one or with the plugin off", async (t) => {
  const s = await simHarness(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.worktreeId), { TREK_SIM_UDID: 'U1' })
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.mainId), { TREK_SIM_UDID: 'U1' })
  const on = await s.call('sim.setOwn', { ...ids, own: true })
  const opsBefore = s.helperLog().length
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.worktreeId), { TREK_SIM_UDID: on.udid })
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.mainId), { TREK_SIM_UDID: 'U1' }, 'only that worktree has it')
  assert.equal(s.helperLog().length, opsBefore, 'no helper call')
  await s.call('project.updateSettings', { projectId: s.projectId, settings: { plugins: { sim: { enabled: false } } } })
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.worktreeId), {})
})

test('sessionEnv: no project device and no own device is nothing', async (t) => {
  const s = await simHarness(t, { projectDevice: '' })
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.worktreeId), {})
})

test('sessionEnv: nothing where trek-sim cannot run (an Intel Mac)', async (t) => {
  const s = await simHarness(t, { machine: { platform: 'darwin', arch: 'x64' }, helperCommand: '/nonexistent/trek-sim' })
  assert.deepEqual(s.registry().sessionEnv(s.projectId, s.worktreeId), {})
})

test('two own boots at once with limit 1: one ends up booted', async (t) => {
  const s = await simHarness(t, { branches: ['feature-y'], env: { FAKE_SIM_BOOT_MS: '200' } })
  await s.call('sim.setBootLimit', { limit: 1 })
  const u = await ownFor(s, ['feature-x', 'feature-y'])
  await Promise.all([
    s.callRaw('sim.boot', { projectId: s.projectId, worktreeId: s.wtId(`${s.a}-feature-x`) }),
    s.callRaw('sim.boot', { projectId: s.projectId, worktreeId: s.wtId(`${s.a}-feature-y`) })
  ])
  const states = [await stateOf(s, u['feature-x']), await stateOf(s, u['feature-y'])]
  assert.equal(states.filter((x) => x === 'booted').length, 1, JSON.stringify(states))
})

test('a booting own device counts against the limit', async (t) => {
  const s = await simHarness(t, { branches: ['feature-y'], env: { FAKE_SIM_BOOT_MS: '400' } })
  await s.call('sim.setBootLimit', { limit: 1 })
  const u = await ownFor(s, ['feature-x', 'feature-y'])
  const first = s.callRaw('sim.boot', { projectId: s.projectId, worktreeId: s.wtId(`${s.a}-feature-x`) })
  await s.waitFor(() => s.events.some((e) => e.event === 'sim.device' && e.payload.udid === u['feature-x'] && e.payload.state === 'booting'))
  await bootWt(s, `${s.a}-feature-y`)
  await first
  assert.ok(s.helperLog().some((r) => r.op === 'shutdown' && r.udid === u['feature-x']))
  assert.equal(await stateOf(s, u['feature-y']), 'booted')
})

test('the limit never shuts down a project device, even one with an own record', async (t) => {
  const s = await simHarness(t, { branches: ['feature-y'] })
  await s.call('sim.setBootLimit', { limit: 1 })
  const u = await ownFor(s, ['feature-x', 'feature-y'])
  // feature-x's device made the repository's simulator: the main checkout boots it.
  await s.call('repo.setPluginSettings', { projectId: s.projectId, repoId: s.repoId, pluginId: 'sim', values: { projectDevice: u['feature-x'] } })
  await bootWt(s, s.a)
  assert.equal(await stateOf(s, u['feature-x']), 'booted')
  await bootWt(s, `${s.a}-feature-y`)
  assert.ok(!s.helperLog().some((r) => r.op === 'shutdown'))
  assert.equal(await stateOf(s, u['feature-x']), 'booted')
  assert.equal(await stateOf(s, u['feature-y']), 'booted')
})
