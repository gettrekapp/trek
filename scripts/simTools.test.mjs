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
import { createAgentInput } from '../plugins/sim/server/agentInput.ts'
import { createInputQueue } from '../plugins/sim/server/inputQueue.ts'
import { SIM_TOOL_NAMES, simTools } from '../plugins/sim/server/tools.ts'
import { samePath } from '../src/host/pathContainment.ts'
import { removeDir, removeDirWhenFree } from './testPlatform.mjs'

process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' })
const FAKE = join(import.meta.dirname, 'fixtures', 'fakeTrekSim.mjs')
const session = (id) => ({ id, title: id, llm: { provider: 'claude' }, queue: [], status: 'idle' })

/** A project over a real repo and worktree with a session in it (T1) and a Global one (G1), the sim plugin over the fake */
async function harness(t, { env = {}, projectDevice = 'U1', machine = { platform: 'darwin', arch: 'arm64' }, branches = [] } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-tools-')))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  writeFileSync(join(a, 'f'), 'x\n')
  git(a, 'add', '.')
  git(a, 'commit', '-q', '-m', 'init')
  const wtPath = `${a}-feature-x`
  git(a, 'worktree', 'add', '-q', '-b', 'feature-x', wtPath)
  for (const b of branches) git(a, 'worktree', 'add', '-q', '-b', b, `${a}-${b}`)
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
    plugins: [{ manifest: SIM_MANIFEST, setup: (host) => setupSim(host, { helperCommand: process.execPath, helperArgs: [FAKE], spawnEnv: { FAKE_SIM_INPUT_LOG: inputLog, FAKE_SIM_LOG: helperLog, ...env }, machine, sweepDelayMs: 0 }) }],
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
  // git may spell a path differently from ours (forward slashes, an 8.3 name on Windows): compare real paths.
  const atPath = (path) => (w) => samePath(realpathSync.native(w.path), realpathSync.native(path))
  const worktreeId = repo.worktrees.find(atPath(wtPath)).id
  if (projectDevice) await call('repo.setPluginSettings', { projectId, repoId: repo.id, pluginId: 'sim', values: { projectDevice } })
  projects.apply(projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.id === worktreeId).sessions.push(session('T1'))
    // T-<branch> in each extra worktree
    for (const b of branches) d.repositories[0].worktrees.find(atPath(`${a}-${b}`)).sessions.push(session(`T-${b}`))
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
  const off = await s.rpc('tools/call', { name: 'sim_device', arguments: { terminalId: 'T1' } })
  assert.equal(off.error.code, -32602)
  assert.match(off.error.message, /Unknown tool: sim_device/)
})

test("not offered at all on a machine where trek-sim can't run (an Intel Mac)", async (t) => {
  const s = await harness(t, { machine: { platform: 'darwin', arch: 'x64' } })
  assert.equal((await s.rpc('tools/list', {})).result.tools.some((x) => x.name.startsWith('sim_')), false)
  assert.doesNotMatch((await s.rpc('initialize', {})).result.instructions, /sim_/)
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

test('an own device: sim_use_own_device on, then sim_boot boots that device, not the shared one', async (t) => {
  const s = await harness(t)
  const own = await s.tool('sim_use_own_device', { own: true })
  assert.deepEqual([own.own, own.state], [true, 'shutdown'])
  assert.deepEqual(await s.tool('sim_boot'), { udid: own.udid, state: 'booted' })
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'boot').map((r) => r.udid), [own.udid])
  const now = await s.tool('sim_device')
  assert.deepEqual([now.udid, now.own, now.state], [own.udid, true, 'booted'])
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
  const raw = await s.raw('sim_describe_ui')
  assert.equal(raw.content.length, 1)
  assert.ok(!raw.content[0].text.includes('\n'), 'compact JSON')
  const ui = JSON.parse(raw.content[0].text)
  assert.deepEqual([ui.width, ui.height], [402, 874])
  // Empty values left out, frames to 0.1 point.
  assert.deepEqual(ui.elements.find((e) => e.label === 'Settings'), { role: 'Button', label: 'Settings', frame: { x: 305.7, y: 389, width: 68.3, height: 90.7 } })
  assert.deepEqual(ui.elements.find((e) => e.label === 'Search'), { role: 'Slider', label: 'Search', value: 'Page 1 of 2', frame: { x: 162, y: 703.7, width: 78, height: 30 } })
  // An empty (blank) label is left out too.
  assert.deepEqual(ui.elements[0], { role: 'Application', frame: { x: 0, y: 0, width: 402, height: 874 } })
})

test('sim_describe_ui rounds frames to 0.1 point and keeps values that are not empty', async (t) => {
  const elements = [{ role: 'Button', label: 'A', value: null, frame: { x: 1.04, y: 2.06, width: 3.333, height: 4.449 } }, { role: 'Text', label: 'B', value: 7, frame: { x: 0, y: 0, width: 1, height: 1 } }]
  const s = await harness(t, { env: { FAKE_SIM_UI: JSON.stringify(elements) } })
  await s.tool('sim_boot')
  const ui = await s.tool('sim_describe_ui')
  assert.deepEqual(ui.elements, [{ role: 'Button', label: 'A', frame: { x: 1, y: 2.1, width: 3.3, height: 4.4 } }, { role: 'Text', label: 'B', value: 7, frame: { x: 0, y: 0, width: 1, height: 1 } }])
})

test("sim_tap at a point: one tap event in fractions, and a tap marker", async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  assert.deepEqual(await s.tool('sim_tap', { x: 201, y: 437 }), { x: 201, y: 437 })
  assert.deepEqual(s.inputs(), [{ t: 'tap', x: 0.5, y: 0.5 }])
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
  assert.equal(s.inputs().length, 1)
  assert.equal(s.inputs()[0].t, 'tap')
  const none = await s.refused('sim_tap', { label: 'settings app' })
  assert.match(none, /No element is labelled “settings app”/)
  const near = await s.refused('sim_tap', { label: 'sett' })
  assert.match(near, /No element is labelled “sett”.*Settings/s)
  const many = await s.refused('sim_tap', { label: 'OK' })
  assert.match(many, /2 elements are labelled “OK”/)
  assert.match(many, /Button at \(40, 600\) 120×44/)
  assert.match(many, /Button at \(240, 600\) 120×44/)
  assert.equal(s.inputs().length, 1, 'nothing more was tapped')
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
  assert.deepEqual(s.inputs().slice(-2), [{ t: 'text', text: 'hello', settle: true }, { t: 'button', name: 'home' }])
  assert.match(await s.refused('sim_press', { button: 'power' }), /button/)
})

test('sim_open_url, sim_launch_app and sim_logs', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  assert.deepEqual(await s.tool('sim_open_url', { url: 'https://Example.com' }), {})
  assert.ok(s.helperLog().some((r) => r.op === 'openUrl' && r.url === 'https://example.com/'), 'the URL as parsed')
  assert.match(await s.refused('sim_open_url', { url: 'not a url' }), /url/)
  assert.equal(await s.refused('sim_open_url', { url: 'file:///etc/hosts' }), "file:// URLs aren't opened; use https:// or an app scheme")
  assert.equal(await s.refused('sim_open_url', { url: 'FILE:///etc/hosts' }), "file:// URLs aren't opened; use https:// or an app scheme")
  assert.deepEqual(await s.tool('sim_launch_app', { bundleId: 'com.example.app', relaunch: true }), { pid: 4242 })
  // The facts as compact JSON, then the log as plain lines.
  const logs = await s.raw('sim_logs', { lines: 5, process: 'SpringBoard' })
  assert.equal(logs.isError, false)
  assert.deepEqual(JSON.parse(logs.content[0].text), { truncated: true })
  assert.equal(logs.content[1].text.split('\n').length, 5)
  assert.match(logs.content[1].text, /SpringBoard/)
  const asked = s.helperLog().filter((r) => r.op === 'logs').at(-1)
  assert.deepEqual([asked.seconds, asked.lines, asked.process], [60, 5, 'SpringBoard'])
  assert.match(await s.refused('sim_logs', { seconds: 301 }), /seconds/)
  assert.match(await s.refused('sim_logs', { process: 'a b' }), /process/)
  assert.match(await s.refused('sim_logs', { process: 'a'.repeat(256) }), /process/)
  assert.equal((await s.raw('sim_logs', { process: 'a'.repeat(255) })).isError, false)
  assert.match(await s.refused('sim_logs', { process: 'A', bundleId: 'b.c' }), /not both/)
})

test('sim_install_app: a .app inside the worktree; outside it, through a symlink out, or not a .app is refused', async (t) => {
  const s = await harness(t)
  await s.tool('sim_boot')
  const app = join(s.wtPath, 'build', 'Hello.app')
  mkdirSync(app, { recursive: true })
  assert.deepEqual(await s.tool('sim_install_app', { path: app }), { bundleId: 'com.example.app' })
  assert.deepEqual(await s.tool('sim_install_app', { path: 'build/Hello.app' }), { bundleId: 'com.example.app' }, 'relative to the worktree')
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-out-')))
  t.after(() => removeDir(outsideDir))
  const outside = join(outsideDir, 'Out.app')
  mkdirSync(outside)
  assert.match(await s.refused('sim_install_app', { path: outside }), /inside this worktree/)
  symlinkSync(outside, join(s.wtPath, 'Link.app'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.match(await s.refused('sim_install_app', { path: join(s.wtPath, 'Link.app') }), /inside this worktree/)
  mkdirSync(join(s.wtPath, 'build', 'NotAnApp'))
  assert.match(await s.refused('sim_install_app', { path: join(s.wtPath, 'build', 'NotAnApp') }), /\.app/)
  assert.match(await s.refused('sim_install_app', { path: join(s.wtPath, 'Missing.app') }), /no such|doesn't exist/i)
  assert.equal(s.helperLog().filter((r) => r.op === 'install').length, 2)
})

/** The tools over fakes: a booted U1 in worktree W1 (session T1), and a real input queue */
function unit({ helperError } = {}) {
  const sent = []
  const helper = {
    request: async (op, params) => {
      if (helperError) throw helperError
      if (op === 'screenInfo') return { width: 402, height: 874 }
      if (op === 'input') sent.push(params.event)
      return {}
    }
  }
  const queue = createInputQueue({ send: (udid, event) => helper.request('input', { udid, event }), log: { warn() {} } })
  const host = {
    session: (projectId, terminalId) => ({ sessionId: terminalId, global: false, worktreeId: 'W1' }),
    worktree: () => ({ id: 'W1', path: '/nowhere' })
  }
  const devices = {
    forWorktree: async () => ({ device: { udid: 'U1', name: 'iPhone', state: 'booted', runtime: 'iOS', deviceType: 'iPhone' }, own: false }),
    ensureRoom: async () => () => {},
    setOwn: async () => ({}),
    touch: () => {},
    agentInput: () => {}
  }
  const agent = createAgentInput({ queue, helper, emit: () => {} })
  const tools = Object.fromEntries(simTools({ host, helper, devices, agent }).map((tool) => [tool.definition.name, tool]))
  return { sent, queue, call: (name, args) => tools[name].call({ terminalId: 'T1', ...args }, { projectId: 'p1' }) }
}

test("a tap or swipe while the person holds the finger is refused at the tool, and the person's touch is left alone", async () => {
  const u = unit()
  u.queue.push('U1', 1, { t: 'touch', phase: 'down', x: 0.2, y: 0.2 })
  await assert.rejects(u.call('sim_tap', { x: 10, y: 10 }), (e) => e.code === 'CONFLICT' && e.message === 'The person is touching the simulator; try again in a moment')
  await assert.rejects(u.call('sim_swipe', { from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, durationMs: 50 }), (e) => e.code === 'CONFLICT' && /The person is touching/.test(e.message))
  assert.deepEqual(await u.call('sim_type', { text: 'hi' }), {})
  assert.deepEqual(u.sent, [{ t: 'touch', phase: 'down', x: 0.2, y: 0.2 }, { t: 'text', text: 'hi', settle: true }])
  assert.equal(u.queue.fingerHeldBy('U1'), 1)
})

test("trek-sim's BAD_STATE: not booted says call sim_boot; still booting says to try again", async () => {
  const notBooted = unit({ helperError: Object.assign(new Error('U1 is not booted'), { code: 'BAD_STATE' }) })
  await assert.rejects(notBooted.call('sim_describe_ui', {}), (e) => e.code === 'CONFLICT' && e.message === "The simulator isn't booted; call sim_boot")
  const booting = unit({ helperError: Object.assign(new Error('U1 is still booting'), { code: 'BAD_STATE' }) })
  await assert.rejects(booting.call('sim_describe_ui', {}), (e) => e.code === 'CONFLICT' && e.message === 'The simulator is still booting; try again in a moment')
  const other = unit({ helperError: Object.assign(new Error('shut down during boot'), { code: 'BAD_STATE' }) })
  await assert.rejects(other.call('sim_describe_ui', {}), (e) => e.code === 'CONFLICT' && e.message === 'shut down during boot')
})

test("the boot limit counts a device an agent sent input to in the last minute as watched", async (t) => {
  const s = await harness(t, { branches: ['feature-y', 'feature-z'] })
  await s.call('sim.setBootLimit', { limit: 2 })
  const udid = {}
  for (const [b, terminalId] of [['x', 'T1'], ['y', 'T-feature-y'], ['z', 'T-feature-z']]) udid[b] = (await s.tool('sim_use_own_device', { terminalId, own: true })).udid
  const tick = () => new Promise((r) => setTimeout(r, 5))
  await s.tool('sim_boot', { terminalId: 'T1' })
  await tick()
  await s.tool('sim_tap', { terminalId: 'T1', x: 10, y: 10 })
  await tick()
  await s.tool('sim_boot', { terminalId: 'T-feature-y' })
  await tick()
  // x was used longest ago, but an agent touched it within the minute: y goes.
  await s.tool('sim_boot', { terminalId: 'T-feature-z' })
  const state = async (terminalId) => (await s.tool('sim_device', { terminalId })).state
  assert.equal(await state('T-feature-y'), 'shutdown')
  assert.equal(await state('T1'), 'booted')
  assert.equal(await state('T-feature-z'), 'booted')
  assert.deepEqual(s.helperLog().filter((r) => r.op === 'shutdown').map((r) => r.udid), [udid.y])
})

test('an input that finds the device gone from booted says to call sim_boot', async () => {
  const gone = unit({ helperError: Object.assign(new Error('no booted device U1'), { code: 'NOT_FOUND' }) })
  await assert.rejects(gone.call('sim_tap', { x: 1, y: 1 }), (e) => e.code === 'CONFLICT' && e.message === "The simulator isn't booted; call sim_boot")
})
