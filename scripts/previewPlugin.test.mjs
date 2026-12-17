// scripts/previewPlugin.test.mjs — the preview plugin's wiring (hosted previews P2): its handlers
// (account never answered with the key), its teardown participant, its MCP tools, its place among
// the built-ins and the bot's tiers for its tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { posixOnly } from './testPlatform.mjs'
import { setupPreview } from '../plugins/preview/server/index.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { startFakeCloud } from './previewFakeCloud.mjs'
import { makeHost } from './previewHost.mjs'

async function setup(t) {
  const h = makeHost(t)
  const cloud = await startFakeCloud()
  t.after(() => cloud.close())
  h.state.repoSettings = { service: 'web', port: 80 }
  const wt = h.addWorktree('feature/x', 'fx')
  const plugin = setupPreview(h.host)
  const call = (name, params = {}, ctx = { projectId: 'p', caller: 'c1' }) => plugin.handlers[name]({ projectId: 'p', ...params }, ctx)
  const codeOf = (p) => Promise.resolve().then(() => p()).then(() => null, (e) => ({ code: e.code, reason: e.reason ?? e.details?.reason }))
  return { ...h, cloud, wt, plugin, call, codeOf }
}

test('built in, before campsite, off by default', () => {
  const ids = BUILTIN_SERVER_PLUGINS.map((p) => p.manifest.id)
  assert.equal(ids.at(-1), 'campsite')
  assert.equal(ids.at(-2), 'preview')
})

test('account: set, read back without the key, test, clear', async (t) => {
  const s = await setup(t)
  assert.deepEqual(await s.call('account'), { configured: false, url: 'https://trek-cloud-api.fly.dev' })
  assert.deepEqual(await s.codeOf(() => s.call('setAccount', { url: 'http://example.com', key: 'k-123' })), { code: 'BAD_REQUEST', reason: undefined })
  assert.deepEqual(await s.codeOf(() => s.call('setAccount', { url: s.cloud.url, key: 'has space' })), { code: 'BAD_REQUEST', reason: undefined })
  assert.deepEqual(await s.call('setAccount', { url: s.cloud.url + '/', key: s.cloud.key }), { ok: true })
  assert.equal(s.state.changed, 1)
  const acc = await s.call('account')
  assert.deepEqual(acc, { configured: true, url: s.cloud.url })
  assert.ok(!JSON.stringify(acc).includes(s.cloud.key))
  assert.deepEqual(await s.call('test'), { ok: true, environments: 0 })
  await s.call('setAccount', { key: s.cloud.key })
  assert.deepEqual(await s.call('account'), { configured: true, url: 'https://trek-cloud-api.fly.dev' }, 'url defaults')
  await s.call('setAccount', { url: s.cloud.url, key: 'wrong-key-999' })
  assert.deepEqual(await s.call('test'), { ok: false, code: 'NOT_SIGNED_IN', message: 'the preview service rejected the API key; set it again in Settings → Plugins → Preview environments' })
  assert.equal(await s.call('clearAccount'), null)
  assert.equal((await s.call('account')).configured, false)
})

test("setAccount: an invalid key's error names the key param, not apiKey", async (t) => {
  const s = await setup(t)
  for (const key of [undefined, '', 'has space', 'x'.repeat(5000)]) {
    await assert.rejects(Promise.resolve().then(() => s.call('setAccount', { url: s.cloud.url, key })), (e) => e.code === 'BAD_REQUEST' && /^key /.test(e.message) && !/apiKey/.test(e.message), String(key).slice(0, 20))
  }
})

test('deploy, status, log, delete and services through the handlers', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  const { deployId, url } = await s.call('deploy', { worktreeId: 'fx' })
  assert.equal(url, 'https://x-abcdef.preview.test')
  assert.equal((await s.call('status', { worktreeId: 'fx' })).state, 'building')
  assert.equal((await s.call('log', { worktreeId: 'fx' })).deployId, deployId)
  assert.deepEqual(await s.call('services', { worktreeId: 'fx' }), { composeFiles: ['docker-compose.yml'], services: [{ name: 'web', ports: [80] }] })
  await s.call('delete', { worktreeId: 'fx' })
  assert.deepEqual(await s.call('status', { worktreeId: 'fx' }), { state: 'none' })
})

test('services: a compose file that is a symlink out of the worktree reads as no services', { skip: posixOnly('symlinks without privileges') }, async (t) => {
  const s = await setup(t)
  const outside = join(s.root, 'outside.yml')
  writeFileSync(outside, 'services:\n  secret:\n    image: x\n')
  rmSync(join(s.wt.path, 'docker-compose.yml'))
  symlinkSync(outside, join(s.wt.path, 'docker-compose.yml'))
  assert.deepEqual(await s.call('services', { worktreeId: 'fx' }), { composeFiles: ['docker-compose.yml'], services: [] })
})

test('services: a compose file over 1 MB reads as no services', async (t) => {
  const s = await setup(t)
  writeFileSync(join(s.wt.path, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n' + '#'.repeat(1024 * 1024) + '\n')
  assert.deepEqual(await s.call('services', { worktreeId: 'fx' }), { composeFiles: ['docker-compose.yml'], services: [] })
})

test('teardown: one ticked item on remove when the branch has an environment; none for promote or move; teardown deletes it', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  const lc = s.plugin.worktreeLifecycle
  const ctx = { projectId: 'p', caller: '' }
  const w = s.host.worktree('p', 'fx')
  assert.deepEqual(await lc.plan(ctx, w, 'remove'), [])
  await s.call('deploy', { worktreeId: 'fx' })
  assert.deepEqual(await lc.plan(ctx, w, 'remove'), [{ id: 'delete', label: 'Delete the preview environment x-abcdef.preview.test', checked: true }])
  assert.deepEqual(await lc.plan(ctx, w, 'promote'), [])
  assert.deepEqual(await lc.plan(ctx, w, 'move'), [])
  await lc.teardown(ctx, w, 'remove', [])
  assert.equal(s.cloud.envs.size, 1, 'not ticked: kept')
  await lc.teardown(ctx, w, 'remove', ['delete'])
  assert.equal(s.cloud.envs.size, 0)
  assert.deepEqual(await lc.plan(ctx, w, 'remove'), [])
})

test('teardown: signed out, the item is offered unticked and says the environment stays', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  await s.call('deploy', { worktreeId: 'fx' })
  await s.call('clearAccount')
  const w = s.host.worktree('p', 'fx')
  assert.deepEqual(await s.plugin.worktreeLifecycle.plan({ projectId: 'p', caller: '' }, w, 'remove'), [
    { id: 'delete', label: 'Delete the preview environment x-abcdef.preview.test (signed out: it stays until the cloud removes it after 7 days unused)', checked: false }
  ])
})

import { ALWAYS_ASK_TOOLS, NEVER_TOOLS } from '../src/host/bot/policy.ts'

const toolOf = (plugin, name) => plugin.mcpTools.find((x) => x.definition.name === name)

test('the tools: deploy_preview, get_preview, delete_preview; the caller worktree by terminalId, or a named one', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  assert.deepEqual(s.plugin.mcpTools.map((x) => x.definition.name), ['deploy_preview', 'get_preview', 'delete_preview'])
  assert.match(s.plugin.mcpInstructions, /deploy_preview/)
  s.state.sessions.set('term-fx', 'fx')
  s.state.sessions.set('term-global', null)
  const ctx = { projectId: 'p' }
  const deployed = await toolOf(s.plugin, 'deploy_preview').call({ terminalId: 'term-fx' }, ctx)
  assert.equal(deployed.url, 'https://x-abcdef.preview.test')
  assert.match(deployed.deployId, /^d/)
  const got = await toolOf(s.plugin, 'get_preview').call({ worktree: 'feature/x' }, ctx)
  assert.deepEqual([got.state, got.url], ['building', 'https://x-abcdef.preview.test'])
  assert.deepEqual(got.logTail, [])
  await assert.rejects(toolOf(s.plugin, 'get_preview').call({ terminalId: 'term-global' }, ctx), /Global session/)
  await assert.rejects(toolOf(s.plugin, 'get_preview').call({ worktree: 'nope' }, ctx), /no worktree/)
  assert.equal((await toolOf(s.plugin, 'get_preview').call({ worktree: 'fx' }, ctx)).state, 'building', 'by id')
  await toolOf(s.plugin, 'delete_preview').call({ worktree: 'fx' }, ctx)
  assert.equal(s.cloud.envs.size, 0)
})

test('the tools: a name several worktrees share is ambiguous; an id or a path names one', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  s.addRepo('r2', 'other')
  const other = s.addWorktree('feature/x', 'fx2', { repoId: 'r2' })
  const ctx = { projectId: 'p' }
  const get = toolOf(s.plugin, 'get_preview')
  await assert.rejects(get.call({ worktree: 'feature/x' }, ctx), (e) => e.code === 'BAD_REQUEST' && /matches several worktrees/.test(e.message) && /app\/feature\/x/.test(e.message) && /other\/feature\/x/.test(e.message))
  assert.equal((await get.call({ worktree: 'main' }, ctx)).state, 'none', "the id 'main' wins over the two main branches")
  await toolOf(s.plugin, 'deploy_preview').call({ worktree: 'fx2' }, ctx)
  assert.equal((await get.call({ worktree: 'fx2' }, ctx)).state, 'building', 'by id')
  assert.equal((await get.call({ worktree: other.path }, ctx)).state, 'building', 'by path')
  assert.equal((await get.call({ worktree: s.wt.path }, ctx)).state, 'none', 'the other by path')
  await assert.rejects(get.call({ worktree: 'nope' }, ctx), (e) => e.code === 'NOT_FOUND')
})

test('deploy_preview wait: polls until it is no longer building; the final state and the log tail', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  const sleeps = []
  const plugin = setupPreview(s.host, { sleep: async (ms) => {
    sleeps.push(ms)
    const envId = [...s.cloud.envs.keys()][0]
    if (sleeps.length === 2) s.cloud.finish(envId, 'live', { lines: ['step 1', 'live'] })
  } })
  const res = await toolOf(plugin, 'deploy_preview').call({ worktree: 'fx', wait: true }, { projectId: 'p' })
  assert.deepEqual([res.state, res.url, res.logTail], ['live', 'https://x-abcdef.preview.test', ['step 1', 'live']])
  assert.deepEqual(sleeps, [5000, 5000])
})

import { previewTools } from '../plugins/preview/server/tools.ts'

/** deploy_preview over a stub service whose status answers `states` in turn (an Error is thrown) */
function stubDeploy(states, { sleep } = {}) {
  const polls = []
  const svc = {
    deploy: async () => ({ deployId: 'd1', url: 'https://u.test' }),
    status: async () => {
      const next = states[Math.min(polls.length, states.length - 1)]
      polls.push(next)
      if (next instanceof Error) throw next
      return { state: next, url: 'https://u.test', ...(next === 'offline' ? { error: 'down' } : {}) }
    },
    logTail: async () => ['tail'],
    delete: async () => {}
  }
  const host = { worktrees: () => [{ id: 'w', repoId: 'r', repoPath: '/r', path: '/r', branch: 'main', present: true }], session: () => ({ worktreeId: 'w' }) }
  const tool = previewTools({ host, svc, sleep: sleep ?? (async () => {}) }).find((x) => x.definition.name === 'deploy_preview')
  return { tool, polls }
}

test('deploy_preview wait: stops when the call is aborted', async () => {
  const ac = new AbortController()
  const seen = []
  const { tool, polls } = stubDeploy(['building'], { sleep: async (ms, signal) => {
    seen.push(signal)
    if (seen.length === 2) ac.abort()
  } })
  const res = await tool.call({ worktree: 'w', wait: true }, { projectId: 'p', signal: ac.signal })
  assert.deepEqual(res, { deployId: 'd1', url: 'https://u.test', state: 'building', note: 'stopped waiting' })
  assert.equal(seen[0], ac.signal, 'the signal reaches sleep')
  assert.equal(polls.length, 1)
})

test('deploy_preview wait: a status error answers it instead of throwing', async () => {
  const { tool } = stubDeploy(['building', new Error('boom')])
  assert.deepEqual(await tool.call({ worktree: 'w', wait: true }, { projectId: 'p' }), { deployId: 'd1', url: 'https://u.test', error: 'boom' })
})

test('deploy_preview wait: offline is retried up to 3 polls in a row', async () => {
  const back = stubDeploy(['offline', 'offline', 'building', 'offline', 'offline', 'live'])
  const res = await back.tool.call({ worktree: 'w', wait: true }, { projectId: 'p' })
  assert.equal(res.state, 'live')
  assert.equal(back.polls.length, 6)
  const gone = stubDeploy(['offline'])
  const res2 = await gone.tool.call({ worktree: 'w', wait: true }, { projectId: 'p' })
  assert.deepEqual([res2.state, res2.error], ['offline', 'down'])
  assert.equal(gone.polls.length, 3)
})

test('bot tiers: deploy always asks, get asks by default (not always), delete never', () => {
  assert.ok(ALWAYS_ASK_TOOLS.has('deploy_preview'))
  assert.ok(!ALWAYS_ASK_TOOLS.has('get_preview'))
  assert.ok(NEVER_TOOLS.has('delete_preview'))
})

test('handlers: list; deploy passes service and port through', async (t) => {
  const s = await setup(t)
  await s.call('setAccount', { url: s.cloud.url, key: s.cloud.key })
  s.state.repoSettings = {}
  await s.call('deploy', { worktreeId: 'fx', service: 'web', port: 81 })
  const list = await s.call('list')
  assert.deepEqual(list.map((r) => [r.repoId, r.branch]), [['r', 'feature/x']])
  assert.equal([...s.cloud.envs.values()][0].deploys[0].request.port, 81)
})

test('deploy overrides are type-checked, never converted', async (t) => {
  const s = await setup(t)
  for (const [p, message] of [
    [{ port: true }, 'port must be a whole number'],
    [{ port: [8080] }, 'port must be a whole number'],
    [{ port: '80' }, 'port must be a whole number'],
    [{ port: 80.5 }, 'port must be a whole number'],
    [{ service: 5 }, 'service must be a string'],
    [{ service: null }, 'service must be a string']
  ]) {
    const err = await s.call('deploy', { worktreeId: s.wt.id, ...p }).then(() => null, (e) => e)
    assert.equal(err?.code, 'BAD_REQUEST', JSON.stringify(p))
    assert.equal(err.message, message, JSON.stringify(p))
  }
})
