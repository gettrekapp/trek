// scripts/simTools.test.mjs — the sim plugin's MCP tools for agents (iOS Simulator S4), over the fake trek-sim and a
// real project: listed only where the plugin is on, the caller's worktree from its terminalId (Global refused), each
// tool's happy path, not booted, a tap by label, the install path rule, the screenshot's image content, the agent's
// input in the fake's input log and the sim.agentTouch markers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { pluginPathChecks } from '../server/src/plugins/coreChecks.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { mcpContext } from '../server/src/plugins/mcp.ts'
import { handleMcpBody } from '../server/src/mcp/protocol.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { createActivityFeed } from '../server/src/activity.ts'
import { dispatchV2, isCoreMethod } from '../server/src/v2.ts'
import { MCP_TOOLS } from '../server/src/mcp/tools.ts'
import { SIM_MANIFEST } from '../plugins/sim/manifest.ts'
import { setupSim } from '../plugins/sim/server/index.ts'
import { SIM_TOOL_NAMES } from '../plugins/sim/server/tools.ts'
import { removeDirWhenFree } from './testPlatform.mjs'

process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' })
const FAKE = join(import.meta.dirname, 'fixtures', 'fakeTrekSim.mjs')
const session = (id) => ({ id, title: id, llm: { provider: 'claude' }, queue: [], status: 'idle' })

/** A project over a real repo and worktree with a session in it (T1) and a Global one (G1), the sim plugin over the fake */
async function harness(t, { env = {}, projectDevice = 'U1' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-tools-')))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  writeFileSync(join(a, 'f'), 'x\n')
  git(a, 'add', '.')
  git(a, 'commit', '-q', '-m', 'init')
  const wtPath = `${a}-feature-x`
  git(a, 'worktree', 'add', '-q', '-b', 'feature-x', wtPath)
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'a', name: 'a', path: a }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  const data = join(dir, 'data')
  mkdirSync(data)
  const inputLog = join(dir, 'input.log')
  const helperLog = join(dir, 'helper.log')
  const activity = createActivityFeed({ warn: () => {} })
  const registry = createPluginRegistry({
    plugins: [{ manifest: SIM_MANIFEST, setup: (host) => setupSim(host, { helperCommand: process.execPath, helperArgs: [FAKE], spawnEnv: { FAKE_SIM_INPUT_LOG: inputLog, FAKE_SIM_LOG: helperLog, ...env }, machine: { platform: 'darwin', arch: 'arm64' }, sweepDelayMs: 0 }) }],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: data,
    hub,
    projects,
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((tool) => tool.name),
    paths: pluginPathChecks({ projects, store, poller }),
    warn: () => {},
    platform: 'darwin',
    activity
  })
  t.after(async () => {
    await registry.dispose()
    poller.stop()
    store.close()
    await removeDirWhenFree(dir)
  })
  const ctx = { store, hub, subscriber: { send: () => {} }, projects, poller, sessions: { blockPath: () => () => {}, refreshAttention: () => {} }, caller: 'main', events: { send: () => {} }, plugins: registry, activity }
  const call = async (method, params) => {
    const res = await dispatchV2(method, params, ctx)
    assert.equal(res.ok, true, JSON.stringify(res))
    return res.result
  }
  const { projectId } = await call('project.create', { name: 'P', repositories: [{ path: a }] })
  await poller.refresh(a)
  const repo = projects.require(projectId).repositories[0]
  const worktreeId = repo.worktrees.find((w) => w.path === wtPath).id
  if (projectDevice) await call('repo.setPluginSettings', { projectId, repoId: repo.id, pluginId: 'sim', values: { projectDevice } })
  projects.apply(projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.id === worktreeId).sessions.push(session('T1'))
    d.globalSessions.push(session('G1'))
  })
  const events = []
  hub.subscribe(`project:${projectId}`, { send: () => {}, event: (event, payload) => (events.push({ event, payload }), true) })
  const mcp = () => ({ serverVersion: 'test', ...mcpContext(projectId, async (name) => { throw new Error(`core ${name}`) }, registry, MCP_TOOLS) })
  const rpc = async (method, params) => (await handleMcpBody(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), mcp())).json
  /** A tool's MCP result */
  const raw = async (name, args = {}) => (await rpc('tools/call', { name, arguments: { terminalId: 'T1', ...args } })).result
  /** A tool's JSON result (fails the test on an error result) */
  const tool = async (name, args) => {
    const r = await raw(name, args)
    assert.equal(r.isError, false, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  /** A tool's error message (fails the test unless it is an error result) */
  const refused = async (name, args) => {
    const r = await raw(name, args)
    assert.equal(r.isError, true, `${name} should fail: ${r.content[0]?.text}`)
    return r.content[0].text
  }
  const readLines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return {
    projectId, worktreeId, wtPath, events, call, rpc, raw, tool, refused,
    inputs: () => readLines(inputLog).map((r) => r.event),
    helperLog: () => readLines(helperLog),
    markers: () => events.filter((e) => e.event === 'sim.agentTouch').map((e) => e.payload)
  }
}

test('the tools are listed only where the plugin is on, with the instructions', async (t) => {
  const s = await harness(t)
  const listed = (await s.rpc('tools/list', {})).result.tools
  const names = listed.map((tool) => tool.name).filter((n) => n.startsWith('sim_'))
  assert.deepEqual(names, SIM_TOOL_NAMES)
  assert.equal(names.length, 14)
  for (const tool of listed.filter((x) => x.name.startsWith('sim_'))) {
    assert.deepEqual(tool.inputSchema.required?.includes('terminalId'), true, tool.name)
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name)
    assert.match(tool.description, /TREK_TERMINAL_ID/, tool.name)
  }
  assert.match((await s.rpc('initialize', {})).result.instructions, /The sim_\* tools see and drive this worktree's iOS simulator/)
  await s.call('project.updateSettings', { projectId: s.projectId, settings: { plugins: { sim: { enabled: false } } } })
  assert.equal((await s.rpc('tools/list', {})).result.tools.some((x) => x.name.startsWith('sim_')), false)
})

test('the caller: a Global session is refused, an unknown or missing terminal too', async (t) => {
  const s = await harness(t)
  assert.match(await s.refused('sim_device', { terminalId: 'G1' }), /The Global session has no worktree/)
  assert.match(await s.refused('sim_device', { terminalId: 'nope' }), /No session with id "nope"/)
  assert.match(await s.refused('sim_device', { terminalId: '' }), /terminalId is required/)
})

test("sim_device, sim_boot, sim_shutdown; the worktree's device and its state", async (t) => {
  const s = await harness(t)
  assert.deepEqual(await s.tool('sim_device'), { udid: 'U1', name: 'iPhone 17 Pro', runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro', state: 'shutdown', own: false })
  assert.deepEqual(await s.tool('sim_boot'), { udid: 'U1', state: 'booted' })
  assert.equal((await s.tool('sim_device')).state, 'booted')
  assert.deepEqual(await s.tool('sim_shutdown'), { udid: 'U1', state: 'shutdown' })
})

test('sim_device with no device chosen says why; the others refuse', async (t) => {
  const s = await harness(t, { projectDevice: '' })
  assert.deepEqual(await s.tool('sim_device'), { udid: null, problem: 'No simulator is chosen for this repository' })
  assert.match(await s.refused('sim_screenshot'), /No simulator is chosen/)
})

test("not booted: the tools that need a running simulator say to call sim_boot, and trek-sim isn't asked", async (t) => {
  const s = await harness(t)
  for (const [name, args] of [['sim_screenshot', {}], ['sim_describe_ui', {}], ['sim_tap', { x: 1, y: 1 }], ['sim_swipe', { from: { x: 1, y: 1 }, to: { x: 2, y: 2 } }],
    ['sim_type', { text: 'a' }], ['sim_press', { button: 'home' }], ['sim_open_url', { url: 'https://example.com' }], ['sim_launch_app', { bundleId: 'com.example.app' }], ['sim_logs', {}]]) {
    assert.equal(await s.refused(name, args), "The simulator isn't booted; call sim_boot", name)
  }
  assert.deepEqual(s.inputs(), [])
})

test('sim_use_own_device turns the worktree\'s own simulator on and off', async (t) => {
  const s = await harness(t)
  const on = await s.tool('sim_use_own_device', { own: true })
  assert.equal(on.own, true)
  assert.notEqual(on.udid, 'U1')
  const off = await s.tool('sim_use_own_device', { own: false })
  assert.deepEqual([off.own, off.udid], [false, 'U1'])
  assert.match(await s.refused('sim_use_own_device', { own: 'yes' }), /own must be true or false/)
})

test('sim_screenshot is an image and a text item with the sizes; maxWidth scales it down', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  const shot = await s.raw('sim_screenshot')
  assert.equal(shot.isError, false)
  assert.equal(shot.content.length, 2)
  assert.deepEqual([shot.content[0].type, shot.content[0].mimeType], ['image', 'image/png'])
  assert.match(shot.content[0].data, /^iVBORw0KGgo/)
  assert.deepEqual(shot.content[1], { type: 'text', text: JSON.stringify({ width: 402, height: 874, pointWidth: 402, pointHeight: 874 }) })
  const small = await s.raw('sim_screenshot', { maxWidth: 201 })
  assert.deepEqual(JSON.parse(small.content[1].text), { width: 201, height: 437, pointWidth: 402, pointHeight: 874 })
  assert.match(await s.refused('sim_screenshot', { maxWidth: 10 }), /maxWidth/)
})

test('sim_describe_ui answers the elements in points', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  const ui = await s.tool('sim_describe_ui')
  assert.deepEqual([ui.width, ui.height], [402, 874])
  assert.ok(ui.elements.some((e) => e.label === 'Settings'))
})

test("sim_tap at a point: the agent's down and up in fractions, and a tap marker", async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  assert.deepEqual(await s.tool('sim_tap', { x: 201, y: 437 }), { x: 201, y: 437 })
  assert.deepEqual(s.inputs(), [{ t: 'touch', phase: 'down', x: 0.5, y: 0.5 }, { t: 'touch', phase: 'up', x: 0.5, y: 0.5 }])
  assert.deepEqual(s.markers(), [{ udid: 'U1', x: 0.5, y: 0.5, kind: 'tap' }])
  assert.match(await s.refused('sim_tap', { x: 500, y: 10 }), /outside the screen \(402×874 points\)/)
  assert.match(await s.refused('sim_tap', {}), /x and y, or label/)
  assert.match(await s.refused('sim_tap', { x: 1, y: 1, label: 'OK' }), /x and y, or label/)
})

test('sim_tap by label: one match taps its centre; none lists near ones; several list them', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  const settings = await s.tool('sim_tap', { label: 'Settings' })
  assert.deepEqual(settings, { x: 305.7 + 68.3 / 2, y: 389 + 90.7 / 2 })
  assert.equal(s.inputs().length, 2)
  const none = await s.refused('sim_tap', { label: 'settings app' })
  assert.match(none, /No element is labelled “settings app”/)
  const near = await s.refused('sim_tap', { label: 'sett' })
  assert.match(near, /No element is labelled “sett”.*Settings/s)
  const many = await s.refused('sim_tap', { label: 'OK' })
  assert.match(many, /2 elements are labelled “OK”/)
  assert.match(many, /Button at \(40, 600\) 120×44/)
  assert.match(many, /Button at \(240, 600\) 120×44/)
  assert.equal(s.inputs().length, 2, 'nothing more was tapped')
})

test('sim_swipe: down, moves and up with a swipe marker; sim_type and sim_press go through', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  assert.deepEqual(await s.tool('sim_swipe', { from: { x: 201, y: 700 }, to: { x: 201, y: 200 }, durationMs: 64 }), {})
  const phases = s.inputs().map((e) => e.phase)
  assert.deepEqual([phases[0], phases.at(-1)], ['down', 'up'])
  assert.ok(phases.filter((p) => p === 'move').length >= 1)
  assert.equal(s.markers()[0].kind, 'swipe')
  assert.match(await s.refused('sim_swipe', { from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, durationMs: 10 }), /durationMs/)
  assert.deepEqual(await s.tool('sim_type', { text: 'hello' }), {})
  assert.deepEqual(await s.tool('sim_press', { button: 'home' }), {})
  assert.deepEqual(s.inputs().slice(-2), [{ t: 'text', text: 'hello' }, { t: 'button', name: 'home' }])
  assert.match(await s.refused('sim_press', { button: 'power' }), /button/)
})

test('sim_open_url, sim_launch_app and sim_logs', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  assert.deepEqual(await s.tool('sim_open_url', { url: 'https://example.com' }), {})
  assert.ok(s.helperLog().some((r) => r.op === 'openUrl' && r.url === 'https://example.com'))
  assert.match(await s.refused('sim_open_url', { url: 'not a url' }), /url/)
  assert.deepEqual(await s.tool('sim_launch_app', { bundleId: 'com.example.app', relaunch: true }), { pid: 4242 })
  const logs = await s.tool('sim_logs', { lines: 5, process: 'SpringBoard' })
  assert.equal(logs.text.split('\n').length, 5)
  assert.equal(logs.truncated, true)
  const asked = s.helperLog().filter((r) => r.op === 'logs').at(-1)
  assert.deepEqual([asked.seconds, asked.lines, asked.process], [60, 5, 'SpringBoard'])
  assert.match(await s.refused('sim_logs', { seconds: 301 }), /seconds/)
  assert.match(await s.refused('sim_logs', { process: 'a b' }), /process/)
  assert.match(await s.refused('sim_logs', { process: 'A', bundleId: 'b.c' }), /not both/)
})

test('sim_install_app: a .app inside the worktree; outside it, through a symlink out, or not a .app is refused', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  const app = join(s.wtPath, 'build', 'Hello.app')
  mkdirSync(app, { recursive: true })
  assert.deepEqual(await s.tool('sim_install_app', { path: app }), { bundleId: 'com.example.app' })
  assert.deepEqual(await s.tool('sim_install_app', { path: 'build/Hello.app' }), { bundleId: 'com.example.app' }, 'relative to the worktree')
  const outside = join(realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-out-'))), 'Out.app')
  mkdirSync(outside)
  assert.match(await s.refused('sim_install_app', { path: outside }), /inside this worktree/)
  symlinkSync(outside, join(s.wtPath, 'Link.app'))
  assert.match(await s.refused('sim_install_app', { path: join(s.wtPath, 'Link.app') }), /inside this worktree/)
  mkdirSync(join(s.wtPath, 'build', 'NotAnApp'))
  assert.match(await s.refused('sim_install_app', { path: join(s.wtPath, 'build', 'NotAnApp') }), /\.app/)
  assert.match(await s.refused('sim_install_app', { path: join(s.wtPath, 'Missing.app') }), /no such|doesn't exist/i)
  assert.equal(s.helperLog().filter((r) => r.op === 'install').length, 2)
})
