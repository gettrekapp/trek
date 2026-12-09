// scripts/agentPlugins.test.mjs — the four built-in agent plugins (plugins A1): what they register,
// the project settings the claude plugin owns, their MCP files and Claude's Global role.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { agentProblem } from '../src/shared/plugins/agents.ts'
import { PLUGIN_OWNED_SETTINGS, applySettingsPatch, isSettingsKey } from '../server/src/projects/settings.ts'
import { removeDir } from './testPlatform.mjs'
import { projectDir } from '../src/main/claudeSessionService.ts'

const quiet = { info() {}, warn() {} }
/** An agent plugin's agents, set up with a host that only logs (they use nothing else of it; the other built-ins do, so they are not set up here). */
const agentsOf = (plugin) => plugin.setup({ id: plugin.manifest.id, log: quiet }).agentProviders ?? []
const AGENT_PLUGIN_IDS = ['claude', 'codex', 'gemini', 'grok']
const agentPlugins = BUILTIN_SERVER_PLUGINS.filter((p) => AGENT_PLUGIN_IDS.includes(p.manifest.id))

test('the agent plugins come first among the built-ins; campsite stays last', () => {
  const ids = BUILTIN_SERVER_PLUGINS.map((p) => p.manifest.id)
  assert.deepEqual(ids.slice(0, 4), ['claude', 'codex', 'gemini', 'grok'])
  assert.equal(ids.at(-1), 'campsite')
})

test('each offers its agents; only claude offers two', () => {
  const byPlugin = Object.fromEntries(agentPlugins.map((p) => [p.manifest.id, agentsOf(p).map((a) => a.id)]))
  assert.deepEqual(byPlugin, { claude: ['claude', 'local'], codex: ['codex'], gemini: ['gemini'], grok: ['grok'] })
})

test('the claude plugin owns claudeCommand, claudeArgs and claudePermissionMode, under those names', () => {
  const claude = BUILTIN_SERVER_PLUGINS.find((p) => p.manifest.id === 'claude')
  assert.deepEqual(claude.manifest.projectSettings, { claudeCommand: 'string', claudeArgs: 'string', claudePermissionMode: 'string' })
  for (const key of ['claudeCommand', 'claudeArgs', 'claudePermissionMode']) assert.ok(PLUGIN_OWNED_SETTINGS.includes(key), key)
  const rules = { kind: (key) => claude.manifest.projectSettings[key], check: () => null }
  assert.deepEqual(applySettingsPatch({ audioAlerts: true }, { claudeCommand: '/p/claude', claudeArgs: '--verbose' }, rules), { audioAlerts: true, claudeCommand: '/p/claude', claudeArgs: '--verbose' })
  assert.equal(isSettingsKey('claudeCommand'), false, 'not a core key any more: without the plugin a server does not take it')
})

test('MCP files: Claude and Local share .json, Gemini and Codex have their own; the token is only in them', () => {
  const agents = agentPlugins.flatMap(agentsOf)
  const files = Object.fromEntries(agents.filter((a) => a.mcpFile).map((a) => [a.id, a.mcpFile.suffix]))
  assert.deepEqual(files, { claude: '.json', codex: '.codex.json', gemini: '.gemini.json' })
  const endpoint = { url: 'http://127.0.0.1:4321/mcp', token: 'T0K' }
  const headers = { Authorization: 'Bearer T0K' }
  const content = (id) => JSON.parse(agents.find((a) => a.id === id).mcpFile.content(endpoint))
  assert.deepEqual(content('claude'), { mcpServers: { 'trek-dev': { type: 'http', url: endpoint.url, headers } } })
  assert.deepEqual(content('gemini'), { mcpServers: { 'trek-dev': { httpUrl: endpoint.url, headers, trust: true } } })
  assert.deepEqual(content('codex'), headers)
})

test('only Claude reports its tool calls (campsite part 4), from its transcript; Local and the others report none', () => {
  const agents = agentPlugins.flatMap(agentsOf)
  assert.equal(typeof agents.find((a) => a.id === 'claude').activity.watch, 'function')
  for (const id of ['local', 'codex', 'gemini', 'grok']) assert.equal(agents.find((a) => a.id === id).activity, undefined, id)
})

test("Claude has its own Global role; the others get core's", () => {
  const agents = agentPlugins.flatMap(agentsOf)
  assert.match(agents.find((a) => a.id === 'claude').globalPrompt(), /^You are the global Claude session of Trek Dev/)
  for (const id of ['local', 'codex', 'gemini', 'grok']) assert.equal(agents.find((a) => a.id === id).globalPrompt, undefined, id)
})

test("codex: discoverSessionId finds the rollout its launch made under $CODEX_HOME/sessions, not an excluded one", async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'trek-codex-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'trek-codex-cwd-'))
  const before = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  t.after(() => {
    if (before === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = before
    removeDir(home)
    removeDir(cwd)
  })
  const now = new Date()
  const day = join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'))
  mkdirSync(day, { recursive: true })
  const meta = (id) => `${JSON.stringify({ type: 'session_meta', payload: { id, cwd, timestamp: now.toISOString() } })}\n`
  writeFileSync(join(day, 'rollout-a.jsonl'), meta('taken'))
  writeFileSync(join(day, 'rollout-b.jsonl'), meta('fresh-id'))
  const codex = agentsOf(BUILTIN_SERVER_PLUGINS.find((p) => p.manifest.id === 'codex'))[0]
  assert.equal(await codex.discoverSessionId({ cwd, ageMs: 5000, exclude: ['taken'] }), 'fresh-id')
  const others = agentPlugins.flatMap(agentsOf).filter((a) => a.discoverSessionId).map((a) => a.id)
  assert.deepEqual(others, ['codex'], 'only Codex picks its own ids')
})

test("claude: its history file is Claude Code's, where the importer's projectDir says; Local's history follows a promote but has no file to carry", () => {
  const [claude, local] = agentsOf(BUILTIN_SERVER_PLUGINS.find((p) => p.manifest.id === 'claude'))
  const id = '11111111-2222-4333-8444-555555555555'
  assert.equal(claude.history.file('/r/app-x', id), join(projectDir('/r/app-x'), `${id}.jsonl`))
  assert.throws(() => claude.history.file('/r/app-x', '../x'), /Invalid session id/)
  assert.equal(typeof claude.history.migrate, 'function')
  assert.equal(local.history.file, undefined)
  assert.equal(local.history.migrate, claude.history.migrate)
  // promote moves a session's history where its agent has sessionMigration and a history: Claude's and Local's, as before A1
  assert.equal(claude.capabilities.sessionMigration && local.capabilities.sessionMigration, true)
  for (const plugin of ['codex', 'gemini', 'grok']) {
    for (const agent of agentsOf(BUILTIN_SERVER_PLUGINS.find((p) => p.manifest.id === plugin))) assert.equal(agent.history, undefined, agent.id)
  }
})

test("Local's model listing (plugins A1b): only the server config's URL, no redirects, a time limit, and no password in its errors", async () => {
  const { listLocalModels, LOCAL_MODELS_TIMEOUT_MS } = await import('../plugins/claude/server/models.ts')
  const asked = []
  const reply = (status, body) => async (url, init) => { asked.push({ url: String(url), init }); return new Response(body, { status }) }
  const lmstudio = { server: { backend: 'lmstudio', baseUrl: 'http://user:hunter2@127.0.0.1:1/' }, project: { baseUrl: 'http://198.51.100.1/' } }
  assert.deepEqual(await listLocalModels(lmstudio, undefined, reply(200, JSON.stringify({ data: [{ id: 'qwen' }, { id: '' }, {}] }))), [{ id: 'qwen', label: 'qwen' }])
  assert.equal(asked[0].url, 'http://user:hunter2@127.0.0.1:1/v1/models', "the server config's URL, never the project's")
  assert.equal(asked[0].init.redirect, 'error')
  assert.ok(asked[0].init.signal instanceof AbortSignal)
  assert.equal(LOCAL_MODELS_TIMEOUT_MS, 5000)
  const failed = (fetchFn, config = lmstudio) => listLocalModels(config, undefined, fetchFn).then(() => assert.fail('listed'), (e) => e.message)
  const down = await failed(reply(500, 'secret detail'))
  assert.equal(down, 'http://127.0.0.1:1/v1/models returned 500')
  assert.match(await failed(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }), /^http:\/\/127\.0\.0\.1:1\/v1\/models could not be reached \(ECONNREFUSED\)$/)
  assert.match(await failed(reply(200, 'not json')), /did not answer with JSON/)
  assert.match(await failed(reply(200, '{}'), { server: { baseUrl: 'file:///etc' }, project: {} }), /not an http\(s\) URL/)
  // Ollama with no baseUrl: its default URL.
  asked.length = 0
  await listLocalModels({ server: {}, project: {} }, undefined, reply(200, '{"models":[]}'))
  assert.equal(asked[0].url, 'http://localhost:11434/api/tags')
})

test("Local's model listing (plugins A1b): a reply body that stalls past the limit reads as the timeout; errors drop the URL's query and fragment", async (t) => {
  const { listLocalModels } = await import('../plugins/claude/server/models.ts')
  const lmstudio = { server: { backend: 'lmstudio', baseUrl: 'http://127.0.0.1:1' }, project: {} }
  // Headers arrive at once; the body sends one byte and then stalls until the request's signal ends it, as fetch's does.
  const stalling = async (_url, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'))
        init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true })
      }
    })
    return new Response(body, { status: 200 })
  }
  // AbortSignal.timeout's timer doesn't hold the event loop open; this does, while the test waits on it.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const message = await listLocalModels(lmstudio, undefined, stalling, 50).then(() => assert.fail('listed'), (e) => e.message)
  assert.equal(message, 'http://127.0.0.1:1/v1/models did not answer within 0.05 s')
  // A caller's own abort during the body is not called a timeout.
  const caller = new AbortController()
  const aborted = listLocalModels(lmstudio, caller.signal, stalling, 10_000).then(() => assert.fail('listed'), (e) => e)
  caller.abort(new Error('client went away'))
  assert.equal((await aborted).message, 'client went away')
  const keyed = { server: { backend: 'ollama', baseUrl: 'http://127.0.0.1:1/?key=hunter2#frag' }, project: {} }
  const down = await listLocalModels(keyed, undefined, async () => new Response('x', { status: 503 })).then(() => assert.fail('listed'), (e) => e.message)
  assert.ok(!down.includes('hunter2') && !down.includes('frag'), down)
  assert.match(down, /^http:\/\/127\.0\.0\.1:1\/ returned 503$/)
})

test("claude: its agent lists Claude Code's skills and the MCP servers Claude Code's config names; no other agent does", async () => {
  const agents = agentPlugins.flatMap(agentsOf)
  const claude = agents.find((a) => a.id === 'claude')
  assert.equal(typeof claude.skills, 'function')
  assert.equal(typeof claude.externalMcpServers, 'function')
  for (const a of agents.filter((x) => x.id !== 'claude')) assert.equal(a.skills ?? a.externalMcpServers, undefined, a.id)
  const dir = mkdtempSync(join(tmpdir(), 'trek-claude-skills-'))
  // A temp home, so the user's own ~/.claude and ~/.claude.json are never read.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  const home = join(dir, 'home')
  const project = join(dir, 'project')
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    mkdirSync(join(project, '.claude', 'commands'), { recursive: true })
    writeFileSync(join(project, '.claude', 'commands', 'ship.md'), '---\ndescription: Ship it\n---\n')
    mkdirSync(join(home, '.claude', 'commands'), { recursive: true })
    writeFileSync(join(home, '.claude', 'commands', 'todo.md'), '---\ndescription: List todos\n---\n')
    assert.deepEqual((await claude.skills(project)).map((s) => [s.name, s.source]), [['ship', 'project'], ['todo', 'user']])
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { docs: { command: 'docs-mcp' } }, projects: { [project]: { mcpServers: { db: { url: 'http://127.0.0.1:1/mcp' } } } } }))
    assert.deepEqual((await claude.externalMcpServers([project])).map((s) => [s.name, s.scope]), [['db', 'local'], ['docs', 'user']])
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]
    else process.env[k] = v
    removeDir(dir)
  }
})

test('only Claude can answer a Decide step (W2a): a one-shot, tool-less, MCP-less call with JSON output', () => {
  const agents = agentPlugins.flatMap(agentsOf)
  const claude = agents.find((a) => a.id === 'claude')
  for (const id of ['local', 'codex', 'gemini', 'grok']) assert.equal(agents.find((a) => a.id === id).decide, undefined, id)
  const spec = claude.decide.launch({ server: {}, project: {} })
  assert.equal(spec.head, 'claude')
  assert.equal(spec.command, "claude -p --output-format json --tools '' --strict-mcp-config")
  // The project's claudeCommand wins, as for sessions
  assert.equal(claude.decide.launch({ server: { command: '/s/claude' }, project: { claudeCommand: '/p/claude' } }).head, '/p/claude')
  assert.equal(claude.decide.launch({ server: { command: '/s/claude' }, project: {} }).head, '/s/claude')
})

test("Claude's decide reply: the JSON envelope's result, else the raw output; an error envelope throws", () => {
  const { decide } = agentPlugins.flatMap(agentsOf).find((a) => a.id === 'claude')
  assert.equal(decide.reply('{"type":"result","is_error":false,"result":"{\\"answer\\":\\"bug\\"}"}\n'), '{"answer":"bug"}')
  assert.equal(decide.reply('  {"answer":"bug","confidence":0.9}  '), '{"answer":"bug","confidence":0.9}', 'no envelope: the text as it is, trimmed')
  assert.equal(decide.reply('not json at all'), 'not json at all')
  assert.throws(() => decide.reply('{"type":"result","is_error":true,"result":"Credit balance is too low"}'), /^Error: Claude: Credit balance is too low$/)
})

test('agentProblem: a decide hook needs launch and reply functions', () => {
  const base = agentPlugins.flatMap(agentsOf).find((a) => a.id === 'codex')
  assert.equal(agentProblem(base), null)
  assert.equal(agentProblem({ ...base, decide: { launch: () => null, reply: (s) => s } }), null)
  assert.equal(agentProblem({ ...base, decide: { launch: () => null } }), 'has a decide without launch and reply functions')
  assert.equal(agentProblem({ ...base, decide: 'yes' }), 'has a decide without launch and reply functions')
})

test('agentProblem: usage and listModels, when given, must be functions', () => {
  const base = agentPlugins.flatMap(agentsOf).find((a) => a.id === 'codex')
  assert.equal(agentProblem({ ...base, usage: async () => ({ limits: [], models: [], series: [] }) }), null)
  assert.equal(agentProblem({ ...base, usage: 'yes' }), 'has a usage that is not a function')
  assert.equal(agentProblem({ ...base, listModels: {} }), 'has a listModels that is not a function')
  assert.equal(agentProblem({ ...base, backgroundWork: /shell/ }), 'has a backgroundWork that is not a function')
})

test("Claude's decide reply reads the envelope strictly: errors first, login-shell noise before it, no type no envelope", () => {
  const { decide } = agentPlugins.flatMap(agentsOf).find((a) => a.id === 'claude')
  assert.throws(() => decide.reply('{"type":"result","is_error":true,"subtype":"error_during_execution","errors":["x"]}'), /^Error: Claude: x$/)
  assert.throws(() => decide.reply('{"type":"result","is_error":true,"subtype":"error_max_turns"}'), /^Error: Claude: error_max_turns$/)
  assert.throws(() => decide.reply('{"type":"result","is_error":true}'), /^Error: Claude: the call failed$/)
  assert.equal(decide.reply('Welcome to zsh!\n\n{"type":"result","is_error":false,"result":"{\\"answer\\":\\"bug\\"}"}\n'), '{"answer":"bug"}', 'a banner line before the envelope')
  assert.throws(() => decide.reply('banner\n{"type":"result","is_error":true,"result":"Not logged in"}'), /^Error: Claude: Not logged in$/)
  assert.equal(decide.reply('{"result":"x"}'), '{"result":"x"}', 'no type: not an envelope, the raw text')
})
