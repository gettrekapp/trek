// scripts/workerStackPromote.test.mjs — 2c-2b, the worker's side: stack.usageInternal and worktree.primaryFree (home's link
// token only, in a worker project), a strict promote with the default teardown, a demote that expects a branch and carries
// named sessions
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { dispatchV2 } from '../server/src/v2.ts'
import { HistoryStore } from '../server/src/history/store.ts'
import { setup as machineSetup, skip } from './machineHarness.mjs'
import { git, setup as promoteSetup } from './promoteFixture.mjs'

/**
 * The context a call signed in with `token` has (as a connection's tokenName). The store keeps its methods (its
 * prototype); only `config` is this test's copy, with both tokens: home's link (marked as server.mintWorkerToken marks it)
 * and a desktop's
 */
const signedIn = (ctx, token) => {
  const store = Object.create(ctx.store)
  const tokens = [...(ctx.store.config.tokens ?? []), { name: 'link', hash: 'h', createdAt: 'x', homeLink: true }, { name: 'laptop', hash: 'h2', createdAt: 'x' }]
  Object.defineProperty(store, 'config', { value: { ...ctx.store.config, tokens } })
  return { ...ctx, store, tokenName: token }
}
const asHomeLink = (ctx) => signedIn(ctx, 'link')
const asDesktop = (ctx) => signedIn(ctx, 'laptop')

/** The project becomes a worker's hidden project (as worker.bind makes it) */
const makeWorkerProject = (s) => s.projects.apply(s.projectId, (d) => { d.workerOf = { serverId: 'home-sid', projectId: 'hp' } })

const refusedWith = (out, code, message) => assert.deepEqual([out.error?.code, out.error?.message], [code, message], JSON.stringify(out))

test("stack.usageInternal: home's link counts this server's starting stacks; any other caller is UNAUTHORIZED", { skip }, async (t) => {
  const s = await machineSetup(t, { stackBody: 'if [ "$1" = up ]; then sleep 30; fi' })
  makeWorkerProject(s)
  const link = asHomeLink(s.ctx)
  assert.deepEqual((await s.call('stack.usageInternal', { projectId: s.projectId }, link)).result, { running: 0 })
  const ref = { projectId: s.projectId, worktreeId: s.worktreeAt(s.feature).id }
  assert.equal((await s.call('stack.up', { ...ref, starter: false })).ok, true)
  t.after(() => s.call('stack.down', ref))
  assert.deepEqual((await s.call('stack.usageInternal', { projectId: s.projectId }, link)).result, { running: 1 })
  const why = 'only the home server this worker is attached to can count dev stacks here'
  refusedWith(await s.call('stack.usageInternal', { projectId: s.projectId }), 'UNAUTHORIZED', why)
  refusedWith(await s.call('stack.usageInternal', { projectId: s.projectId }, asDesktop(s.ctx)), 'UNAUTHORIZED', why)
})

test("stack.usageInternal: a desktop token is refused before the project is looked up; home's link only reaches a worker project", { skip }, async (t) => {
  const s = await machineSetup(t)
  const why = 'only the home server this worker is attached to can count dev stacks here'
  refusedWith(await s.call('stack.usageInternal', { projectId: 'nope' }, asDesktop(s.ctx)), 'UNAUTHORIZED', why)
  // This server's own (user-visible) project: not a place home's link counts in
  refusedWith(await s.call('stack.usageInternal', { projectId: s.projectId }, asHomeLink(s.ctx)), 'NOT_FOUND', `No worker project with id "${s.projectId}"`)
  assert.equal((await s.call('stack.usageInternal', {}, asHomeLink(s.ctx))).error?.code, 'BAD_REQUEST')
})

test("stack.usage: server 'home' (or none) is this server's; a worker id with no hub is NOT_FOUND", { skip }, async (t) => {
  const s = await machineSetup(t)
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 0, max: null })
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId, server: 'home' })).result, { running: 0, max: null })
  refusedWith(await s.call('stack.usage', { projectId: s.projectId, server: 'wk1' }), 'NOT_FOUND', 'no worker wk1 in this project')
  assert.equal((await s.call('stack.usage', { projectId: s.projectId, server: 7 })).error?.code, 'BAD_REQUEST')
})

test("worktree.primaryFree: free while the main checkout is clean on its default branch; home's link in a worker project only", async (t) => {
  const s = await promoteSetup(t)
  const why = 'only the home server this worker is attached to can check the main checkout here'
  const ask = (ctx, extra = {}) => dispatchV2('worktree.primaryFree', { projectId: s.projectId, repoId: s.repoId, ...extra }, ctx)
  // Not a worker project yet: home's link is NOT_FOUND, a desktop UNAUTHORIZED
  refusedWith(await ask(asHomeLink(s.ctx)), 'NOT_FOUND', `No worker project with id "${s.projectId}"`)
  refusedWith(await ask(asDesktop(s.ctx)), 'UNAUTHORIZED', why)
  makeWorkerProject(s)
  const link = asHomeLink(s.ctx)
  assert.deepEqual((await ask(link)).result, { free: true })
  refusedWith(await ask(s.ctx), 'UNAUTHORIZED', why)
  refusedWith(await ask(asDesktop(s.ctx)), 'UNAUTHORIZED', why)
  refusedWith(await ask(asDesktop(s.ctx), { server: 'wk1' }), 'UNAUTHORIZED', why)
  refusedWith(await ask(link, { server: 'wk1' }), 'NOT_FOUND', 'no worker wk1 in this project')
  assert.equal((await ask(link, { repoId: 7 })).error?.code, 'BAD_REQUEST')
  git(s.app, 'checkout', '-q', '-b', 'side')
  await s.poller.refresh(s.app)
  const off = (await ask(link)).result
  assert.equal(off.free, false, 'off the default branch')
  assert.deepEqual({ ...off.blocked, want: undefined }, { reason: 'branch', branch: 'side', want: undefined }, 'and says why')
  assert.equal(typeof off.blocked.want, 'string')
})

test("worktree.promote strict with teardown 'default': goes through, says ignoredCount; 'default' with dryRun and a bad strict are refused", async (t) => {
  const s = await promoteSetup(t)
  const ref = { projectId: s.projectId, worktreeId: s.worktreeId }
  assert.equal((await s.call('worktree.promote', { ...ref, dryRun: true, teardown: 'default' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.promote', { ...ref, strict: 'yes' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.promote', { ...ref, teardown: 'all' })).error?.code, 'BAD_REQUEST')
  const out = await s.call('worktree.promote', { ...ref, strict: true, teardown: 'default' })
  assert.equal(out.ok, true, JSON.stringify(out.error))
  assert.equal(out.result.worktreeId, s.mainId)
  assert.equal(out.result.ignoredCount, 1, 'ignored/local.db was deleted with the worktree')
  assert.equal(git(s.app, 'branch', '--show-current').trim(), 'feat')
})

test('worktree.promote strict: refuses a main checkout off its default branch', async (t) => {
  const s = await promoteSetup(t)
  git(s.app, 'checkout', '-q', '-b', 'side')
  await s.poller.refresh(s.app)
  const out = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId, strict: true, teardown: 'default' })
  assert.deepEqual([out.error?.code, out.error?.message], ['CONFLICT', `the main checkout ${s.app} isn't on main`])
  const dry = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId, strict: true, dryRun: true })
  assert.equal(dry.error?.code, 'CONFLICT', 'a strict dry run checks the same')
  assert.equal(git(s.app, 'branch', '--show-current').trim(), 'side')
})

test('worktree.demote: expectBranch refuses a main checkout on another branch (primaryMoved); carry picks the sessions that follow', async (t) => {
  const s = await promoteSetup(t)
  assert.equal((await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId })).ok, true)
  const ref = { projectId: s.projectId, repoId: s.repoId }
  const moved = await s.call('worktree.demote', { ...ref, expectBranch: 'other' })
  assert.deepEqual([moved.error?.code, moved.error?.details?.reason], ['CONFLICT', 'primaryMoved'])
  const movedDry = await s.call('worktree.demote', { ...ref, expectBranch: 'other', dryRun: true })
  assert.deepEqual([movedDry.error?.code, movedDry.error?.details?.reason], ['CONFLICT', 'primaryMoved'])
  assert.equal((await s.call('worktree.demote', { ...ref, carry: 'x' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.demote', { ...ref, carry: [7] })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.demote', { ...ref, carry: Array(1001).fill('s') })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.demote', { ...ref, expectBranch: 7 })).error?.code, 'BAD_REQUEST')
  refusedWith(await s.call('worktree.demote', { ...ref, server: 'wk1' }), 'NOT_FOUND', 'no worker wk1 in this project')
  assert.equal((await s.call('worktree.demote', { ...ref, server: 3 })).error?.code, 'BAD_REQUEST')
  const before = s.repo().worktrees.find((w) => w.isMain).sessions.map((x) => x.id)
  assert.ok(before.length > 0, 'the promote moved sessions to the main checkout')
  const out = await s.call('worktree.demote', { ...ref, server: 'home', expectBranch: 'feat', carry: [] })
  assert.equal(out.ok, true, JSON.stringify(out.error))
  assert.deepEqual(out.result.moved, [], "carry [] moves none of the main checkout's sessions")
  assert.deepEqual(s.repo().worktrees.find((w) => w.isMain).sessions.map((x) => x.id).sort(), [...before].sort())
  assert.equal(git(s.app, 'branch', '--show-current').trim(), 'main')
})

/**
 * A window on the project's topic that listens for promote requests and hands each one to `onRequest`; `handled()`
 * waits for those (the request settles before the window's own promote call has its answer)
 */
async function windowOf(s, onRequest) {
  const events = []
  const handling = []
  const window = {
    send() {},
    event(event, payload) {
      events.push([event, payload])
      if (event === 'promote.request') handling.push(new Promise((resolve) => setImmediate(resolve)).then(() => onRequest(payload, window)))
      return true
    }
  }
  s.hub.subscribe(`project:${s.projectId}`, window)
  assert.equal((await s.callAs(window, 'promote.listen', { projectId: s.projectId })).ok, true)
  return { window, events, handled: () => Promise.all(handling) }
}

/** A hub stand-in: rows whose id starts with `kw` are a worker's; `answer` (or what it returns, if a function) is its outcome */
const fakeWorkers = (sent, answer) => ({
  routeInternal(method, params) {
    if (!String(params.worktreeId).startsWith('kw')) return undefined
    sent.push({ method, params })
    return typeof answer === 'function' ? answer() : answer
  }
})

/** worktree.promote {requestId} from `window`, with the fake hub */
const promoteAs = (s, window, workers, params) => dispatchV2('worktree.promote', { projectId: s.projectId, ...params }, { ...s.ctx, subscriber: window, workers })

test("worktree.promote {requestId} for a worker's row: home binds, forwards a plain promote, settles with the worker's answer", async (t) => {
  const s = await promoteSetup(t)
  const sent = []
  const workers = fakeWorkers(sent, { ok: true, result: { worktreeId: 'kmain', moved: [], notes: [] } })
  let answered
  const w = await windowOf(s, async (payload, window) => {
    const claimed = await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    answered = await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId, claimToken: claimed.result.claimToken, teardown: ['x'] })
  })
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat', server: { id: 'wk1', name: 'mac-mini' } })
  await w.handled()
  assert.deepEqual(asked, { outcome: 'promoted', worktreeId: 'kmain' })
  assert.equal(answered.ok, true, JSON.stringify(answered.error))
  assert.equal(answered.result.worktreeId, 'kmain')
  assert.deepEqual(sent, [{ method: 'worktree.promote', params: { projectId: s.projectId, worktreeId: 'kw', teardown: ['x'] } }], 'no requestId or claimToken sent')
  assert.deepEqual(w.events.find(([e]) => e === 'promote.request')[1].server, { id: 'wk1', name: 'mac-mini' }, 'the event names the worker')
})

test("a worker's refusal settles the request failed and answers the refusal", async (t) => {
  const s = await promoteSetup(t)
  const workers = fakeWorkers([], { ok: false, error: { code: 'CONFLICT', message: 'the main checkout has changes' } })
  let answered
  const w = await windowOf(s, async (payload, window) => {
    const claimed = await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    answered = await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId, claimToken: claimed.result.claimToken })
  })
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat' })
  await w.handled()
  assert.deepEqual(asked, { outcome: 'failed', error: 'the main checkout has changes' })
  assert.deepEqual([answered.error?.code, answered.error?.message], ['CONFLICT', 'the main checkout has changes'])
})

test('a forward that throws settles the request failed with its message', async (t) => {
  const s = await promoteSetup(t)
  const workers = fakeWorkers([], () => Promise.reject(new Error('the link dropped')))
  let answered
  const w = await windowOf(s, async (payload, window) => {
    await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    answered = await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId })
  })
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat' })
  await w.handled()
  assert.deepEqual(asked, { outcome: 'failed', error: 'the link dropped' })
  assert.equal(answered.ok, false)
})

test('a forward that throws synchronously still settles the request failed with its message', async (t) => {
  const s = await promoteSetup(t)
  const workers = { routeInternal() { throw new Error('the hub broke') } }
  let answered
  const w = await windowOf(s, async (payload, window) => {
    await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    answered = await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId })
  })
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat' })
  await w.handled()
  assert.deepEqual(asked, { outcome: 'failed', error: 'the hub broke' })
  assert.equal(answered.ok, false)
})

test("a worker row's request stays bound: another window's promote and another worktree's id are refused, nothing is forwarded", async (t) => {
  const s = await promoteSetup(t)
  const sent = []
  const workers = fakeWorkers(sent, { ok: true, result: { worktreeId: 'kmain', moved: [], notes: [] } })
  // Another window of the project: it hears the request but does not claim it
  const other = { send() {}, event: () => true }
  s.hub.subscribe(`project:${s.projectId}`, other)
  assert.equal((await s.callAs(other, 'promote.listen', { projectId: s.projectId })).ok, true)
  const refusals = {}
  let answered
  const w = await windowOf(s, async (payload, window) => {
    const claimed = await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    assert.equal(claimed.result.accepted, true)
    refusals.otherClaim = await s.callAs(other, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    refusals.otherPromote = await promoteAs(s, other, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId })
    refusals.swapped = await promoteAs(s, window, workers, { worktreeId: 'kw2', requestId: payload.requestId, claimToken: claimed.result.claimToken })
    assert.deepEqual(sent, [], 'nothing forwarded before the real promote')
    answered = await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId, claimToken: claimed.result.claimToken })
  })
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat' })
  await w.handled()
  assert.deepEqual(asked, { outcome: 'promoted', worktreeId: 'kmain' })
  assert.equal(refusals.otherClaim.result.accepted, false)
  assert.equal(refusals.otherPromote.error?.code, 'CONFLICT')
  assert.equal(refusals.swapped.error?.code, 'BAD_REQUEST')
  assert.equal(answered.ok, true)
  assert.deepEqual(sent.map((x) => x.params.worktreeId), ['kw'], 'only the bound worktree is promoted, once')
})

test("M: an agent's request forwarded to a worker records promoted on home's history, naming the agent who asked", async (t) => {
  const s = await promoteSetup(t)
  s.ctx.history = new HistoryStore(join(s.dir, 'history'))
  const workers = {
    ...fakeWorkers([], { ok: true, result: { worktreeId: 'kmain', moved: [], notes: [] } }),
    // The combined view (decoratedFor, as forwardedRow reads it): the worker's row kw on feat/mac in the same repository
    decoratedFor: (project) => ({
      ...project,
      repositories: project.repositories.map((r) => ({ ...r, worktrees: [...r.worktrees, { id: 'kw', name: 'feat/mac', path: '/mac/kw', branch: 'feat/mac', isMain: false, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] }))
    })
  }
  const w = await windowOf(s, async (payload, window) => {
    const claimed = await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId, claimToken: claimed.result.claimToken })
  })
  const attribution = { actor: { kind: 'mcp', terminalId: 't1', sessionTitle: 'Claude' }, reason: 'ship it' }
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat/mac', server: { id: 'wk1', name: 'mac-mini' } }, undefined, attribution)
  await w.handled()
  assert.deepEqual(asked, { outcome: 'promoted', worktreeId: 'kmain' })
  const events = s.ctx.history.list(s.projectId, s.repoId, 'feat/mac').events
  assert.deepEqual(events.map((e) => [e.kind, e.actor, e.reason]), [['promoted', attribution.actor, 'ship it']])
})

test("U: the forwarded promote's history line takes the row's branch from before the worker answered (the row is gone after)", async (t) => {
  const s = await promoteSetup(t)
  s.ctx.history = new HistoryStore(join(s.dir, 'history'))
  let answered = false
  const workers = {
    routeInternal(_method, params) {
      if (!String(params.worktreeId).startsWith('kw')) return undefined
      answered = true
      return { ok: true, result: { worktreeId: 'kmain', moved: [], notes: [] } }
    },
    // The worker's promote moved kw into its main checkout: its next snapshot has no kw row any more
    decoratedFor: (project) => answered ? project : ({
      ...project,
      repositories: project.repositories.map((r) => ({ ...r, worktrees: [...r.worktrees, { id: 'kw', name: 'feat/mac', path: '/mac/kw', branch: 'feat/mac', isMain: false, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] }))
    })
  }
  const w = await windowOf(s, async (payload, window) => {
    const claimed = await s.callAs(window, 'promote.claim', { projectId: s.projectId, requestId: payload.requestId })
    await promoteAs(s, window, workers, { worktreeId: payload.worktreeId, requestId: payload.requestId, claimToken: claimed.result.claimToken })
  })
  const attribution = { actor: { kind: 'mcp', terminalId: 't1', sessionTitle: 'Claude' }, reason: 'ship it' }
  const asked = await s.promoteRequests.ask(s.projectId, { worktreeId: 'kw', branch: 'feat/mac', server: { id: 'wk1', name: 'mac-mini' } }, undefined, attribution)
  await w.handled()
  assert.deepEqual(asked, { outcome: 'promoted', worktreeId: 'kmain' })
  const events = s.ctx.history.list(s.projectId, s.repoId, 'feat/mac').events
  assert.deepEqual(events.map((e) => [e.kind, e.actor, e.reason]), [['promoted', attribution.actor, 'ship it']])
})
