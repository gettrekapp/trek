// scripts/workerBind.test.mjs — worker side: worker.bind, server.mintWorkerToken, server.load, hidden worker projects.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realPath } from '../src/host/pathContainment.ts'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { attentionEntries } from '../server/src/sessions/status.ts'
import { workerTokenName } from '../server/src/workers/bind.ts'
import { removeDir } from './testPlatform.mjs'

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (...args) => execFileSync('git', args, { env: gitEnv, encoding: 'utf8' })

async function setup(t) {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'trek-worker-bind-')))
  t.after(() => removeDir(dir))
  const origin = join(dir, 'origin.git')
  const repoPath = join(dir, 'repos', 'repo')
  git('init', '-q', '--bare', '-b', 'main', origin)
  git('clone', '-q', origin, repoPath)
  git('-C', repoPath, 'checkout', '-q', '-B', 'main')
  git('-C', repoPath, 'commit', '--allow-empty', '-q', '-m', 'init')
  git('-C', repoPath, 'push', '-q', '-u', 'origin', 'main')
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'a', name: 'repo', path: repoPath }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const summaries = []
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => summaries.push(projects.list()) })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  t.after(() => { poller.stop(); store.close() })
  const sessions = { forgetProject() {}, forgetRepo() {}, forgetGlobal() {}, refreshAttention() {}, blockPath: () => () => {} }
  const ctx = { store, hub, subscriber: { send() {} }, projects, poller, sessions, terminal: { send() {}, bufferedAmount: () => 0 } }
  return { dir, ctx, repoPath, origin, originUrl: origin, summaries, poller }
}

test('worker.bind creates a hidden project matched by origin, and reuses it', async (t) => {
  const { ctx, repoPath, originUrl, summaries } = await setup(t)
  const bind = (repos) => dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos }, ctx)
  const first = await bind([{ repoId: 'hr1', origin: originUrl }, { repoId: 'hr2', origin: 'https://example.com/other.git' }])
  assert.equal(first.ok, true)
  assert.deepEqual(first.result.repos, [{ homeRepoId: 'hr1', repoId: first.result.repos[0].repoId }, { homeRepoId: 'hr2', repoId: null }])
  assert.ok(first.result.repos[0].repoId)
  const project = ctx.projects.require(first.result.projectId)
  assert.deepEqual(project.workerOf, { serverId: 'S', projectId: 'HP' })
  assert.equal(project.repositories[0].path, repoPath)
  assert.deepEqual(ctx.projects.list(), [], 'hidden from the project list')
  assert.ok(summaries.every((s) => s.length === 0), 'never listed, not even for an instant')
  const again = await bind([{ repoId: 'hr1', origin: originUrl.replace(/\.git$/, '') }])
  assert.equal(again.result.projectId, first.result.projectId, 'same workerOf → same project')
  assert.equal(ctx.projects.require(first.result.projectId).repositories.length, 1)
})

test('worker.bind gives a shared origin to the first home repo only', async (t) => {
  const { ctx, originUrl } = await setup(t)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'a', origin: originUrl }, { repoId: 'b', origin: originUrl }] }, ctx)
  assert.equal(out.ok, true)
  assert.ok(out.result.repos[0].repoId)
  assert.equal(out.result.repos[1].repoId, null)
})

test('worker.bind with no matching repo at all is BAD_REQUEST', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'x', origin: 'https://example.com/none.git' }] }, ctx)
  assert.equal(out.ok, false)
  assert.equal(out.error.code, 'BAD_REQUEST')
})

test('server.mintWorkerToken adds a named token and returns it once', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'My Mac' }, ctx)
  assert.equal(out.ok, true)
  assert.equal(out.result.name, 'worker-My-Mac')
  assert.ok(out.result.token.length > 20)
  assert.ok(ctx.store.config.tokens.some((tk) => tk.name === 'worker-My-Mac'))
  assert.equal(workerTokenName('!!!'), 'worker-home')
})

test('attention leaves out workerOf projects', () => {
  const p = { id: 'wp', name: 'w', settings: {}, globalSessions: [], workerOf: { serverId: 'S', projectId: 'HP' }, repositories: [{ id: 'r', name: 'r', path: '/r', branchData: {}, worktrees: [
    { id: 'w1', name: 'b', path: '/b', isMain: false, loaded: true, sessions: [{ id: 's', title: 't', llm: { provider: 'claude' }, status: 'attention', queue: [] }] }
  ] }] }
  assert.deepEqual(attentionEntries([p], new Map(), () => 1), [])
})

test('server.load answers this server’s load', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('server.load', {}, ctx)
  assert.equal(out.ok, true)
  assert.equal(out.result.runningAgents, 0)
  assert.ok(out.result.cpus >= 1)
})

test('worktree.create in a worker project fetches a branch that exists only on origin', async (t) => {
  const { ctx, dir, originUrl, poller, repoPath } = await setup(t)
  const other = join(dir, 'other')
  git('clone', '-q', originUrl, other)
  git('-C', other, 'checkout', '-q', '-b', 'feat-x')
  git('-C', other, 'commit', '--allow-empty', '-q', '-m', 'x')
  git('-C', other, 'push', '-q', 'origin', 'feat-x')
  const bound = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr1', origin: originUrl }] }, ctx)
  assert.equal(bound.ok, true)
  await poller.refresh(repoPath)
  const out = await dispatchV2('worktree.create', { projectId: bound.result.projectId, repoId: bound.result.repos[0].repoId, branch: 'feat-x', createBranch: false }, ctx)
  assert.equal(out.ok, true, JSON.stringify(out))
  const repo = ctx.projects.require(bound.result.projectId).repositories[0]
  const created = repo.worktrees.find((w) => !w.isMain)
  assert.ok(created)
  assert.equal(git('-C', created.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat-x')
})
