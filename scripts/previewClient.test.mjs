// scripts/previewClient.test.mjs — the preview plugin's client half (hosted previews P3): its pure
// model, store, poll and API wrappers against a fake host.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  branchKey, chipView, panelDot, deployBlocker, statusDelayMs, formatBytes, formatAgo, hostOf, worktreeForBranch, patched, branchEnvText
} from '../plugins/preview/client/model.ts'

test('branchKey', () => {
  assert.equal(branchKey('r', 'feature/x'), 'r\u0000feature/x')
})

test('chipView: label, tone, and what a click does', () => {
  assert.equal(chipView(undefined), null)
  assert.equal(chipView({ state: 'none' }), null)
  assert.deepEqual(chipView({ state: 'live', url: 'https://a.b' }), { label: 'Preview · Live', tone: 'live', click: 'open' })
  assert.deepEqual(chipView({ state: 'sleeping', url: 'https://a.b' }), { label: 'Preview · Sleeping', tone: 'sleeping', click: 'open' })
  assert.deepEqual(chipView({ state: 'building' }), { label: 'Preview · Building…', tone: 'busy', click: 'panel' })
  assert.deepEqual(chipView({ state: 'creating' }), { label: 'Preview · Building…', tone: 'busy', click: 'panel' })
  assert.deepEqual(chipView({ state: 'failed' }), { label: 'Preview · Failed', tone: 'failed', click: 'panel' })
  assert.deepEqual(chipView({ state: 'signed-out' }), { label: 'Preview · Signed out', tone: 'muted', click: 'panel' })
  assert.deepEqual(chipView({ state: 'offline' }), { label: 'Preview · Offline', tone: 'muted', click: 'panel' })
  assert.deepEqual(chipView({ state: 'live' }), { label: 'Preview · Live', tone: 'live', click: 'panel' }, 'no url: the panel')
})

test('panelDot', () => {
  assert.equal(panelDot(undefined), undefined)
  assert.equal(panelDot({ state: 'live' }), 'running')
  assert.equal(panelDot({ state: 'building' }), 'attention')
  assert.equal(panelDot({ state: 'creating' }), 'attention')
  assert.equal(panelDot({ state: 'failed' }), 'exited')
  assert.equal(panelDot({ state: 'sleeping' }), undefined)
})

test('deployBlocker: account first, then service and port', () => {
  assert.equal(deployBlocker({ configured: false }, { service: 'web', port: 80 }), 'account')
  assert.equal(deployBlocker({ configured: true }, {}), 'service')
  assert.equal(deployBlocker({ configured: true }, { service: 'web' }), 'service')
  assert.equal(deployBlocker({ configured: true }, { service: ' ', port: 80 }), 'service')
  assert.equal(deployBlocker({ configured: true }, { service: 'web', port: 80 }), null)
  assert.equal(deployBlocker(null, { service: 'web', port: 80 }), null, 'account unknown yet: let the server say')
})

test('statusDelayMs: fast while building or deploying, slow otherwise', () => {
  assert.equal(statusDelayMs('building', false), 15_000)
  assert.equal(statusDelayMs('creating', false), 15_000)
  assert.equal(statusDelayMs(undefined, true), 15_000)
  assert.equal(statusDelayMs('live', false), 60_000)
  assert.equal(statusDelayMs(undefined, false), 0, 'never asked: now')
})

test('formatting', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
  const now = 1_000_000_000
  assert.equal(formatAgo(now - 20_000, now), 'just now')
  assert.equal(formatAgo(now - 5 * 60_000, now), '5 min ago')
  assert.equal(formatAgo(now - 3 * 3600_000, now), '3 h ago')
  assert.equal(formatAgo(now - 2 * 86400_000, now), '2 d ago')
  assert.equal(hostOf('https://x-abc.preview.dev/'), 'x-abc.preview.dev')
  assert.equal(hostOf('not a url'), 'not a url')
})

test('worktreeForBranch: a present worktree on the branch', () => {
  const repos = [{ id: 'r', worktrees: [
    { id: 'a', branch: 'feature/x', missing: true },
    { id: 'b', branch: 'feature/x', missing: false },
    { id: 'c', branch: 'main', missing: false }
  ] }]
  assert.equal(worktreeForBranch(repos, 'r', 'feature/x')?.id, 'b')
  assert.equal(worktreeForBranch(repos, 'r', 'nope'), undefined)
  assert.equal(worktreeForBranch(repos, 'other', 'main'), undefined)
})

test('patched and branchEnvText', () => {
  assert.deepEqual(patched({ service: 'a', port: 1 }, { port: 2, size: undefined }), { service: 'a', port: 2 })
  assert.deepEqual(patched({ size: 'shared-2x' }, { size: undefined }), {})
  assert.equal(branchEnvText({ branchSettings: { b: { env: 'A=1' } } }, 'b'), 'A=1')
  assert.equal(branchEnvText({ branchSettings: {} }, 'b'), '')
  assert.equal(branchEnvText(undefined, 'b'), '')
})
