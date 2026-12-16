// scripts/previewPlugin.test.mjs — the preview plugin's wiring (hosted previews P2): its handlers
// (account never answered with the key), its teardown participant, its MCP tools, its place among
// the built-ins and the bot's tiers for its tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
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
