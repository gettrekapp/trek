// The phone's demo server (apps/mobile/src/demo): a Trek server inside the app for Try the demo.
// These tests drive it through the real client SDK (ServerRegistry, TopicMirror, PtyStream), the
// way the phone does, and check that every request the phone can send is either handled by the
// demo or listed as not in it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initialDemoState, DEMO_PROJECT_ID, DEMO_REPO_ID } from '../apps/mobile/src/demo/demoData.ts'
import { parseCron, slotsBetween } from '../src/shared/cron.ts'
import { numberedLines, patchBody } from '../src/shared/changes.ts'
import { ServerRegistry, globalSocketFactory } from '../src/shared/client/index.ts'
import { DemoServer, DEMO_URL, createDemoSocketFactory } from '../apps/mobile/src/demo/index.ts'
import { DEMO_CAPABILITIES } from '../apps/mobile/src/demo/demoServer.ts'
import { DEMO_METHODS, NOT_IN_DEMO } from '../apps/mobile/src/demo/demoHandlers.ts'

test('demo data: a project with three worktrees, sessions, automations and history', () => {
  const state = initialDemoState(1_000_000_000_000)
  const project = state.project
  assert.equal(project.id, DEMO_PROJECT_ID)
  const repo = project.repositories[0]
  assert.equal(repo.id, DEMO_REPO_ID)
  assert.deepEqual(repo.worktrees.map((w) => w.branch), ['main', 'feature/checkout-redesign', 'fix/login-timeout'])
  assert.equal(project.automations.length, 2)
  assert.ok(state.history.length >= 10)
  // Newest first
  for (let i = 1; i < state.history.length; i++) assert.ok(state.history[i - 1].at >= state.history[i].at)
  // Automation times fall on their cron slots
  for (const auto of project.automations) {
    const spec = parseCron(auto.schedule.cron)
    const onSlot = (t) => slotsBetween(spec, auto.schedule.tz, t - 1, t).length === 1
    assert.ok(onSlot(auto.lastSlot), `${auto.name}: lastSlot`)
    for (const h of auto.history) if (h.slot !== undefined) assert.ok(onSlot(h.slot), `${auto.name}: history slot`)
  }
  const nightly = project.automations.find((a) => a.enabled)
  assert.equal(new Date(nightly.lastSlot).getUTCHours(), 2)
  assert.equal(nightly.missed.since, nightly.lastSlot)
})

test('demo data: each review comment sits on the line it quotes', () => {
  const state = initialDemoState(1_000_000_000_000)
  const checkout = state.project.repositories[0].worktrees.find((w) => w.id === 'wt-checkout')
  for (const c of checkout.review.comments) {
    const patch = state.changes['wt-checkout'].files.find((f) => f.file.path === c.path).patch
    const line = numberedLines(patchBody(patch)).find((l) => l.side === c.side && l.line === c.line)
    assert.ok(line, `line ${c.line} of ${c.path}`)
    assert.equal(line.text, c.lineText)
  }
})

/** A demo server and a real SDK connection to it, as the phone makes one */
function harness(options = {}) {
  const server = new DemoServer({ stepMs: 1, tickMs: 1_000_000, ...options })
  const registry = new ServerRegistry({ createSocket: createDemoSocketFactory(globalSocketFactory, () => server), client: 'test', clientVersion: '0' })
  const reg = registry.add({ id: 'demo', url: DEMO_URL, token: 'demo' })
  return {
    server,
    registry,
    reg,
    conn: reg.connection,
    close() {
      registry.remove('demo')
      server.dispose()
    }
  }
}

async function until(check, ms = 2000) {
  const end = Date.now() + ms
  for (;;) {
    const v = check()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** The topic's latest snapshot, kept up to date */
function watch(reg, topic) {
  const box = { snapshot: null }
  box.off = reg.mirror.subscribe(topic, (u) => {
    if (!('error' in u)) box.snapshot = u.snapshot
  })
  return box
}

test('demo: welcome with the demo capabilities', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    assert.equal(h.conn.welcome.serverName, 'Demo server')
    assert.ok(h.conn.welcome.capabilities.includes('review'))
    assert.ok(!h.conn.welcome.capabilities.includes('push'))
    // Plugins E1: the phone asks for the teardown plan, not the desktop's blocker.
    assert.ok(h.conn.welcome.capabilities.includes('worktreeTeardown'))
  } finally {
    h.close()
  }
})

test('demo: the server, attention and project topics', async () => {
  const h = harness()
  try {
    const server = watch(h.reg, 'server')
    const attention = watch(h.reg, 'attention')
    const project = watch(h.reg, `project:${DEMO_PROJECT_ID}`)
    await until(() => server.snapshot && attention.snapshot && project.snapshot)
    assert.deepEqual(server.snapshot.projects, [{ id: DEMO_PROJECT_ID, name: 'acme-web' }])
    assert.equal(project.snapshot.repositories[0].worktrees.length, 3)
    const entries = attention.snapshot.entries
    assert.ok(entries.some((e) => e.sessionId === 's-login-claude' && e.decision))
    assert.ok(entries.some((e) => e.pullRequest && e.worktreeId === 'wt-checkout'))
    // Every session in a loaded worktree has a terminal
    for (const w of project.snapshot.repositories[0].worktrees) for (const s of w.sessions) assert.ok(s.ptyId, s.id)
  } finally {
    h.close()
  }
})

test('demo: a request the demo does not have', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    await assert.rejects(h.conn.request('push.status', {}), { message: 'Not available in the demo' })
  } finally {
    h.close()
  }
})

test('demo: a terminal replays its scrollback and echoes what is typed', async () => {
  const h = harness()
  try {
    const project = watch(h.reg, `project:${DEMO_PROJECT_ID}`)
    await until(() => project.snapshot)
    const ptyId = project.snapshot.repositories[0].worktrees[2].sessions[0].ptyId
    let out = ''
    await h.reg.ptys.attach(ptyId, { onData: (d) => (out += d), onExit() {} })
    assert.ok(out.includes('Waiting for you'))
    await h.reg.ptys.write(ptyId, 'hi\r')
    await until(() => out.endsWith('hi\r\n'))
  } finally {
    h.close()
  }
})

test('demo: disposing the server closes its connections for good', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    h.server.dispose()
    await until(() => h.conn.status !== 'connected' && h.conn.status !== 'connecting')
    assert.equal(h.conn.removed, true)
    await new Promise((r) => setTimeout(r, 50))
    assert.notEqual(h.conn.status, 'connecting')
    assert.notEqual(h.conn.status, 'connected')
  } finally {
    h.close()
  }
})

test('demo: a reconnect resubscribes and a terminal re-attach replays', async () => {
  const h = harness()
  try {
    const project = watch(h.reg, `project:${DEMO_PROJECT_ID}`)
    await until(() => project.snapshot)
    const ptyId = project.snapshot.repositories[0].worktrees[2].sessions[0].ptyId
    let out = ''
    let reattached = false
    await h.reg.ptys.attach(ptyId, { onData: (d) => (out += d), onExit() {}, onReset() { out = '' }, onReattach() { reattached = true } })
    assert.ok(out.includes('Waiting for you'))
    project.snapshot = null
    h.conn.reconnect()
    await until(() => project.snapshot)
    await until(() => h.conn.status === 'connected')
    assert.ok(project.snapshot.repositories[0].worktrees.length === 3)
    await until(() => reattached && out.includes('Waiting for you'))
  } finally {
    h.close()
  }
})

test('demo: a change reaches the mirror, and an unsubscribed topic gets nothing', async () => {
  const h = harness()
  try {
    const topic = `project:${DEMO_PROJECT_ID}`
    const project = watch(h.reg, topic)
    await until(() => project.snapshot)
    h.server.state.project.repositories[0].branchData['main'] = { note: 'hello' }
    h.server.changed()
    await until(() => project.snapshot.repositories[0].branchData.main?.note === 'hello')
    project.off()
    await until(() => ![...h.server.connectionTopics()].some((t) => t === topic))
    h.server.state.project.repositories[0].branchData['main'] = { note: 'again' }
    h.server.changed()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(project.snapshot.repositories[0].branchData.main.note, 'hello')
  } finally {
    h.close()
  }
})

test('demo: closing a terminal ends an attached handler', async () => {
  const h = harness()
  try {
    const project = watch(h.reg, `project:${DEMO_PROJECT_ID}`)
    await until(() => project.snapshot)
    const ptyId = project.snapshot.repositories[0].worktrees[2].sessions[0].ptyId
    let exited = false
    await h.reg.ptys.attach(ptyId, { onData() {}, onExit: () => (exited = true) })
    h.server.terminals.close(ptyId)
    await until(() => exited)
  } finally {
    h.close()
  }
})

const REPO = { projectId: DEMO_PROJECT_ID, repoId: 'demo-repo' }

test('demo: a tag change arrives as a patch and adds history', async () => {
  const h = harness()
  try {
    const project = watch(h.reg, `project:${DEMO_PROJECT_ID}`)
    await until(() => project.snapshot)
    const added = []
    h.conn.on('event', ({ event, payload }) => event === 'history.added' && added.push(payload.event))
    await h.conn.request('branch.setTag', { ...REPO, branch: 'fix/login-timeout', tag: 'In Review' })
    await until(() => project.snapshot.repositories[0].branchData['fix/login-timeout'].tag === 'In Review')
    await until(() => added.length === 1)
    assert.equal(added[0].kind, 'status')
    assert.equal(added[0].to.text, 'In Review')
    const page = await h.conn.request('history.list', { ...REPO, branch: 'fix/login-timeout' })
    assert.equal(page.events[0].id, added[0].id)
    assert.equal(page.more, false)
  } finally {
    h.close()
  }
})

test('demo: the note is compare-and-set', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    await assert.rejects(h.conn.request('branch.setNote', { ...REPO, branch: 'fix/login-timeout', note: 'x', expected: 'not the note' }), { code: 'CONFLICT' })
    await h.conn.request('branch.setNote', { ...REPO, branch: 'fix/login-timeout', note: 'New note', expected: 'Users on slow networks get signed out mid-checkout.' })
    assert.equal(h.server.state.project.repositories[0].branchData['fix/login-timeout'].note, 'New note')
  } finally {
    h.close()
  }
})

test('demo: custom tags, ticket, PR and its watch', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const branch = 'fix/login-timeout'
    await h.conn.request('branch.setCustomTags', { ...REPO, branch, customTags: ['needs-design'] })
    await h.conn.request('branch.setTicket', { ...REPO, branch, ticket: 'ACME-120' })
    await assert.rejects(h.conn.request('branch.setPrWatch', { ...REPO, branch, watch: true }), { code: 'BAD_REQUEST' })
    await h.conn.request('branch.setPr', { ...REPO, branch, pr: 'https://github.com/example/acme-web/pull/43' })
    await h.conn.request('branch.setPrWatch', { ...REPO, branch, watch: true })
    const data = () => h.server.state.project.repositories[0].branchData[branch]
    assert.deepEqual(data().customTags, ['needs-design'])
    assert.equal(data().ticket, 'ACME-120')
    assert.deepEqual(data().prWatch, {})
    await h.conn.request('branch.setPr', { ...REPO, branch, pr: null })
    assert.equal(data().prWatch, undefined)
    await h.conn.request('prWatch.dismiss', { projectId: DEMO_PROJECT_ID, worktreeId: 'wt-checkout' })
    assert.equal(h.server.state.project.repositories[0].worktrees[1].prNotice, undefined)
  } finally {
    h.close()
  }
})

test('demo: pr.resolve reads a GitHub link with no head branch, and refuses anything else', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    assert.equal(h.conn.welcome.capabilities.includes('prResolve'), false)
    assert.deepEqual(await h.conn.request('pr.resolve', { ...REPO, input: 'https://www.github.com/example/acme-web/pull/43/files' }), {
      url: 'https://github.com/example/acme-web/pull/43',
      number: 43,
      label: '#43',
      providerId: 'github',
      headBranch: null
    })
    await assert.rejects(h.conn.request('pr.resolve', { ...REPO, input: 'https://example.com/x' }), { code: 'BAD_REQUEST' })
  } finally {
    h.close()
  }
})

test('demo: review comments are added, edited and removed, with the revision going up', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID, worktreeId: 'wt-checkout' }
    const wt = () => h.server.state.project.repositories[0].worktrees[1]
    const { commentId } = await h.conn.request('review.add', { ...ref, source: { kind: 'branch' }, path: 'src/ui/Badge.tsx', side: 'new', line: 4, lineText: '  return <span className="badge">{children}</span>', body: 'Use a <strong>?' })
    assert.equal(wt().review.comments.length, 3)
    assert.equal(wt().review.revision, 3)
    await assert.rejects(h.conn.request('review.edit', { ...ref, commentId, body: 'x', expected: 'other' }), { code: 'CONFLICT' })
    await h.conn.request('review.edit', { ...ref, commentId, body: 'Keep the span.' })
    assert.equal(wt().review.comments[2].body, 'Keep the span.')
    await h.conn.request('review.remove', { ...ref, commentId })
    assert.equal(wt().review.comments.length, 2)
    await assert.rejects(h.conn.request('review.clear', { ...ref, revision: 1 }), { code: 'CONFLICT' })
    await h.conn.request('review.clear', { ...ref, revision: wt().review.revision })
    assert.equal(wt().review, undefined)
    assert.equal(wt().reviewRevision, 5)
  } finally {
    h.close()
  }
})

test('demo: a different pull request ends the watch, and a failed or no-op edit leaves no empty branch data', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const branch = 'feature/checkout-redesign'
    const repo = h.server.state.project.repositories[0]
    assert.ok(repo.branchData[branch].prWatch)
    const before = repo.branchData[branch].pr
    await h.conn.request('branch.setPr', { ...REPO, branch, pr: 'https://github.com/example/acme-web/pull/99' })
    assert.equal(repo.branchData[branch].prWatch, undefined)
    const events = h.server.state.history.filter((e) => e.branch === branch).slice(0, 2)
    assert.deepEqual(events.map((e) => e.kind), ['prWatch.off', 'pr'])
    assert.equal(events[1].from.text, before)
    await h.conn.request('branch.setTag', { ...REPO, branch: 'nothing/here', tag: '' })
    await assert.rejects(h.conn.request('branch.setPrWatch', { ...REPO, branch: 'nothing/here', watch: true }), { code: 'BAD_REQUEST' })
    assert.equal(repo.branchData['nothing/here'], undefined)
  } finally {
    h.close()
  }
})

test('demo: a session that leaves done and returns gets a new since', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const session = h.server.state.project.repositories[0].worktrees[2].sessions[0]
    const sinceKey = session.id
    assert.ok(h.server.state.since[sinceKey] !== undefined)
    const oldSession = session.status
    session.status = 'working'
    h.server.changed()
    assert.equal(h.server.state.since[sinceKey], undefined)
    const t = Date.now()
    session.status = oldSession
    h.server.changed()
    assert.ok(h.server.state.since[sinceKey] >= t)
  } finally {
    h.close()
  }
})
const sessionIn = (h, id) => {
  for (const w of h.server.state.project.repositories[0].worktrees) for (const s of w.sessions) if (s.id === id) return s
  return h.server.state.project.globalSessions.find((s) => s.id === id)
}

test('demo: a prompt plays a reply, clears the decision and ends done', async () => {
  const h = harness()
  try {
    const attention = watch(h.reg, 'attention')
    await until(() => attention.snapshot)
    const session = sessionIn(h, 's-login-claude')
    let out = ''
    await h.reg.ptys.attach(session.ptyId, { onData: (d) => (out += d), onExit() {} })
    await h.conn.request('session.sendPrompt', { projectId: DEMO_PROJECT_ID, sessionId: session.id, text: '1' })
    assert.equal(session.decision, undefined)
    await until(() => out.includes('the idle timeout is 30 minutes') && session.status === 'done')
    await until(() => attention.snapshot.entries.some((e) => e.sessionId === session.id && e.status === 'done' && !e.decision))
  } finally {
    h.close()
  }
})

test('demo: start, queue, dequeue, dismiss and close a session', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { sessionId, ptyId } = await h.conn.request('session.start', { ...ref, worktreeId: 'wt-main', llm: { provider: 'gemini' }, cols: 80, rows: 24 })
    const session = sessionIn(h, sessionId)
    assert.equal(session.title, 'Gemini')
    assert.equal(session.ptyId, ptyId)
    await h.conn.request('session.enqueue', { ...ref, sessionId, text: 'later' })
    await assert.rejects(h.conn.request('session.dequeue', { ...ref, sessionId, index: 0, expected: 'other' }), { code: 'CONFLICT' })
    await h.conn.request('session.dequeue', { ...ref, sessionId, index: 0, expected: 'later' })
    assert.deepEqual(session.queue, [])
    await assert.rejects(h.conn.request('session.enqueue', { ...ref, sessionId, text: '' }), { code: 'BAD_REQUEST' })
    await assert.rejects(h.conn.request('session.enqueue', { ...ref, sessionId, text: 'x'.repeat(100_001) }), { code: 'BAD_REQUEST' })
    for (let i = 0; i < 100; i++) await h.conn.request('session.enqueue', { ...ref, sessionId, text: 'p' })
    await assert.rejects(h.conn.request('session.enqueue', { ...ref, sessionId, text: 'one more' }), { code: 'BAD_REQUEST' })
    await h.conn.request('session.dismissDecision', { ...ref, sessionId: 's-login-claude' })
    assert.equal(sessionIn(h, 's-login-claude').decision, undefined)
    const { ptyId: again } = await h.conn.request('session.restart', { ...ref, sessionId, cols: 80, rows: 24 })
    assert.notEqual(again, ptyId)
    await h.conn.request('session.close', { ...ref, sessionId })
    assert.equal(sessionIn(h, sessionId), undefined)
  } finally {
    h.close()
  }
})

test('demo: a Global session starts with the Global agent, and the seed has one', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const seeded = h.server.state.project.globalSessions.filter((s) => s.context?.kind !== 'automation')
    assert.deepEqual(seeded.map((s) => s.id), ['s-global-claude'])
    assert.ok(seeded[0].ptyId, 'the seeded Global session has a terminal')
    h.server.state.project.settings.globalLlm = { provider: 'codex' }
    const { sessionId } = await h.conn.request('session.start', { projectId: DEMO_PROJECT_ID, worktreeId: null, cols: 80, rows: 24 })
    assert.equal(sessionIn(h, sessionId).llm.provider, 'codex')
    // Grok has no Trek tools: passed over for Claude, as the real server does.
    h.server.state.project.settings.globalLlm = { provider: 'grok' }
    const second = await h.conn.request('session.start', { projectId: DEMO_PROJECT_ID, worktreeId: null, cols: 80, rows: 24 })
    assert.equal(sessionIn(h, second.sessionId).llm.provider, 'claude')
  } finally {
    h.close()
  }
})

test('demo: an answer typed into a terminal and sent with Enter gets the reply', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const session = sessionIn(h, 's-login-claude')
    let out = ''
    await h.reg.ptys.attach(session.ptyId, { onData: (d) => (out += d), onExit() {} })
    assert.ok(session.decision)
    await h.conn.request('pty.write', { ptyId: session.ptyId, data: '1x\u007f' })
    assert.equal(session.decision, undefined)
    assert.notEqual(session.status, 'working')
    await h.conn.request('pty.write', { ptyId: session.ptyId, data: '\r' })
    assert.equal(session.status, 'working')
    await until(() => out.includes('the idle timeout is 30 minutes') && session.status === 'done')
    assert.equal(out.split('> 1').length, 1, 'the typed line is not echoed a second time as a prompt')
    // A blank line gets no reply
    await h.conn.request('pty.write', { ptyId: session.ptyId, data: '  \r' })
    assert.equal(session.status, 'done')
  } finally {
    h.close()
  }
})

test('demo: review.send queues the draft on a session and clears it', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const wt = h.server.state.project.repositories[0].worktrees[1]
    await assert.rejects(h.conn.request('review.send', { projectId: DEMO_PROJECT_ID, worktreeId: wt.id, sessionId: 's-checkout-claude', revision: 1 }), { code: 'CONFLICT' })
    await h.conn.request('review.send', { projectId: DEMO_PROJECT_ID, worktreeId: wt.id, sessionId: 's-checkout-claude', revision: wt.review.revision })
    assert.equal(wt.review, undefined)
    const queued = sessionIn(h, 's-checkout-claude').queue
    // After the PR watch's prompt the notice says is queued
    assert.equal(queued.length, 2)
    assert.match(queued[0], /All checks passed/)
    assert.match(queued[1], /review comments/i)
    assert.match(queued[1], /Clamp the total at zero/)
  } finally {
    h.close()
  }
})

test('demo: worktrees are created, unloaded, loaded and removed', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const branches = await h.conn.request('repo.listBranches', { ...ref, repoId: 'demo-repo' })
    assert.ok(branches.includes('feature/saved-carts'))
    const { worktreeId } = await h.conn.request('worktree.create', { ...ref, repoId: 'demo-repo', branch: 'feature/saved-carts', createBranch: false })
    // Nothing to tear down in the demo
    assert.deepEqual(await h.conn.request('worktree.teardownPlan', { ...ref, worktreeId, op: 'remove' }), { items: [] })
    // Refused as the server refuses them
    await assert.rejects(h.conn.request('worktree.teardownPlan', { ...ref, worktreeId, op: 'delete' }), { code: 'BAD_REQUEST' })
    const main = h.server.state.project.repositories[0].worktrees.find((w) => w.isMain)
    await assert.rejects(h.conn.request('worktree.teardownPlan', { ...ref, worktreeId: main.id, op: 'remove' }), { code: 'BAD_REQUEST' })
    await assert.rejects(h.conn.request('worktree.remove', { ...ref, worktreeId }), { code: 'IN_USE' })
    await h.conn.request('worktree.unload', { ...ref, worktreeId })
    await h.conn.request('worktree.remove', { ...ref, worktreeId })
    assert.ok(!h.server.state.project.repositories[0].worktrees.some((w) => w.id === worktreeId))
    // A dirty worktree needs force; its sessions keep their scrollback across unload and load
    await h.conn.request('worktree.unload', { ...ref, worktreeId: 'wt-login' })
    assert.equal(sessionIn(h, 's-login-claude').ptyId, undefined)
    await h.conn.request('worktree.load', { ...ref, worktreeId: 'wt-login' })
    let out = ''
    await h.reg.ptys.attach(sessionIn(h, 's-login-claude').ptyId, { onData: (d) => (out += d), onExit() {} })
    assert.ok(out.includes('Waiting for you') && out.includes('Resumed.'))
    await h.conn.request('worktree.unload', { ...ref, worktreeId: 'wt-login' })
    await assert.rejects(h.conn.request('worktree.remove', { ...ref, worktreeId: 'wt-login' }), (err) => err.code === 'GIT_ERROR' && err.details?.reason === 'dirty')
    await h.conn.request('worktree.remove', { ...ref, worktreeId: 'wt-login', force: true })
  } finally {
    h.close()
  }
})

test('demo: changes, diffs and commits per source', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID, worktreeId: 'wt-checkout' }
    const all = await h.conn.request('worktree.changes', ref)
    assert.equal(all.base, 'main')
    assert.equal(all.files.length, 3)
    const uncommitted = await h.conn.request('worktree.changes', { ...ref, source: { kind: 'uncommitted' } })
    assert.deepEqual(uncommitted.files.map((f) => f.path), ['src/checkout/order-summary.css'])
    const commits = await h.conn.request('worktree.commits', ref)
    const oneCommit = await h.conn.request('worktree.changes', { ...ref, source: { kind: 'commit', sha: commits[1].sha } })
    assert.deepEqual(oneCommit.files.map((f) => f.path), ['src/checkout/OrderSummary.tsx'])
    const diff = await h.conn.request('worktree.diff', { ...ref, paths: ['src/ui/Badge.tsx'] })
    assert.deepEqual(Object.keys(diff), ['src/ui/Badge.tsx'])
    const agents = await h.conn.request('server.agents', { projectId: DEMO_PROJECT_ID })
    assert.ok(agents.agents.some((a) => a.provider === 'codex' && a.installed))
    // The demo is a current server (plugins A2): its agents carry agentInfo, and every one is on.
    assert.ok(agents.agents.every((a) => a.glyph && a.plugin && a.capabilities && a.on === true))
    assert.deepEqual(agents.agents.find((a) => a.provider === 'local')?.label, 'Local')
  } finally {
    h.close()
  }
})

test('demo: automations run now, resolve missed runs and save edits', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const automations = h.server.state.project.automations
    const { sessionId } = await h.conn.request('automation.runNow', { ...ref, automationId: 'auto-changelog' })
    const run = sessionIn(h, sessionId)
    assert.deepEqual(run.context, { kind: 'automation', automationId: 'auto-changelog' })
    assert.equal(automations[1].history[0].trigger, 'manual')
    await until(() => run.status === 'done')
    const { started } = await h.conn.request('automation.resolveMissed', { ...ref, run: ['auto-nightly'], dismiss: [] })
    assert.equal(started[0].sessionId, 's-nightly')
    assert.equal(automations[0].missed, undefined)
    const a = automations[1]
    await h.conn.request('automation.save', { ...ref, automation: { id: a.id, name: 'Weekly notes', prompt: a.prompt, schedule: a.schedule, enabled: true } })
    assert.equal(a.name, 'Weekly notes')
    assert.equal(a.enabled, true)
    await h.conn.request('automation.runNow', { ...ref, automationId: a.id })
    assert.equal(run.title, 'Weekly notes')
    await until(() => run.status === 'done')
    await assert.rejects(h.conn.request('automation.save', { ...ref, automation: { name: 'New', prompt: 'p', schedule: a.schedule, enabled: true } }), { message: 'Not available in the demo' })
  } finally {
    h.close()
  }
})

test('demo: the working session prints its lines, then is done', async () => {
  const h = harness({ tickMs: 2 })
  try {
    await until(() => h.conn.status === 'connected')
    await until(() => sessionIn(h, 's-login-codex').status === 'done')
  } finally {
    h.close()
  }
})

test('demo: state survives a reconnect; a new demo starts fresh', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    await h.conn.request('branch.setNote', { ...REPO, branch: 'main', note: 'Kept' })
    h.registry.remove('demo')
    const again = h.registry.add({ id: 'demo', url: DEMO_URL, token: 'demo' })
    const project = watch(again, `project:${DEMO_PROJECT_ID}`)
    await until(() => project.snapshot)
    assert.equal(project.snapshot.repositories[0].branchData.main.note, 'Kept')
    const fresh = new DemoServer({ tickMs: 1_000_000 })
    try {
      assert.equal(fresh.state.project.repositories[0].branchData.main, undefined)
    } finally {
      fresh.dispose()
    }
  } finally {
    h.close()
  }
})

test('demo: a prompt past the queue end and an empty review are BAD_REQUEST; a send keeps the revision', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    await assert.rejects(h.conn.request('session.dequeue', { ...ref, sessionId: 's-checkout-claude', index: 5 }), { code: 'BAD_REQUEST' })
    const wt = h.server.state.project.repositories[0].worktrees[1]
    const revision = wt.review.revision
    await h.conn.request('review.send', { ...ref, worktreeId: wt.id, sessionId: 's-checkout-claude', revision })
    assert.ok(wt.reviewRevision >= revision)
    await assert.rejects(h.conn.request('review.send', { ...ref, worktreeId: wt.id, sessionId: 's-checkout-claude', revision: 0 }), { code: 'BAD_REQUEST' })
  } finally {
    h.close()
  }
})

test('demo: a busy run tab skips a run; turning an automation off forgets its missed runs', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const [nightly, changelog] = h.server.state.project.automations
    await h.conn.request('automation.runNow', { ...ref, automationId: changelog.id })
    await assert.rejects(h.conn.request('automation.runNow', { ...ref, automationId: changelog.id }), { code: 'CONFLICT', message: `${changelog.name}: previous run still working` })
    assert.equal(changelog.history[0].outcome, 'skipped')
    const nightlyTab = sessionIn(h, 's-nightly')
    nightlyTab.status = 'working'
    const { started } = await h.conn.request('automation.resolveMissed', { ...ref, run: [nightly.id, nightly.id, changelog.id], dismiss: [] })
    assert.deepEqual(started, [{ automationId: nightly.id, error: 'previous run still working' }])
    nightly.missed = nightly.missed ?? { since: 1, count: 1 }
    await h.conn.request('automation.save', { ...ref, automation: { id: nightly.id, name: nightly.name, prompt: nightly.prompt, schedule: nightly.schedule, enabled: false } })
    assert.equal(nightly.missed, undefined)
  } finally {
    h.close()
  }
})

test('demo: typing in a terminal answers its decision', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const session = sessionIn(h, 's-login-claude')
    assert.ok(session.decision)
    await h.conn.request('pty.write', { ptyId: session.ptyId, data: '1' })
    assert.equal(session.decision, undefined)
  } finally {
    h.close()
  }
})

/** Every request method protocol v2 has: the keys of MethodParamsV2 */
function protocolMethods() {
  const source = readFileSync(fileURLToPath(new URL('../src/shared/protocolV2.ts', import.meta.url)), 'utf8')
  const start = source.indexOf('export interface MethodParamsV2 {')
  assert.ok(start >= 0, 'MethodParamsV2 is in protocolV2.ts')
  const block = source.slice(start).split(/\n}\n/)[0]
  const methods = new Set([...block.matchAll(/^\s*'([a-z][A-Za-z]*\.[a-z][A-Za-z]*)':/gm)].map((m) => m[1]))
  assert.ok(methods.size > 50, 'read the protocol methods')
  return methods
}

function sourceFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      if (name !== 'demo' && name !== 'node_modules') out.push(...sourceFiles(path))
    } else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.generated.ts')) out.push(path)
  }
  return out
}

test('demo: every request the phone sends is answered by the demo or listed as not in it', () => {
  const root = fileURLToPath(new URL('../apps/mobile/', import.meta.url))
  const methods = protocolMethods()
  const seen = new Set()
  for (const file of [...sourceFiles(join(root, 'app')), ...sourceFiles(join(root, 'src'))]) {
    for (const m of readFileSync(file, 'utf8').matchAll(/['"]([a-z][A-Za-z]*)\.([a-z][A-Za-z]*)['"]/g)) {
      if (methods.has(`${m[1]}.${m[2]}`)) seen.add(`${m[1]}.${m[2]}`)
    }
  }
  const missing = [...seen].filter((method) => !DEMO_METHODS.includes(method) && !(method in NOT_IN_DEMO))
  assert.deepEqual(missing, [], 'handle these in apps/mobile/src/demo, or list them in NOT_IN_DEMO with why')
  // And nothing is both
  assert.deepEqual(DEMO_METHODS.filter((m) => m in NOT_IN_DEMO), [])
})

test('demo: it advertises agentInfo, as a current server does (plugins A2)', () => {
  assert.ok(DEMO_CAPABILITIES.includes('agentInfo'))
})

// ── Workflows (W4b) ──────────────────────────────────────────────────────────────────────────
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { DEMO_DONE_RUN_ID, DEMO_WAITING_RUN_ID, DEMO_WORKFLOW_ID } from '../apps/mobile/src/demo/demoWorkflows.ts'

test('demo data: one valid Run by hand workflow, a run that finished and one waiting on "Ship it?"', () => {
  const state = initialDemoState(1_000_000_000_000)
  const [workflow] = state.project.workflows
  assert.equal(state.project.workflows.length, 1)
  assert.equal(workflow.name, 'Review a branch')
  assert.deepEqual(validateWorkflow(workflow), [], 'the phone and the server see no problem')
  assert.equal(workflow.nodes.find((n) => n.kind.startsWith('trigger.')).kind, 'trigger.manual')
  assert.deepEqual(state.runs.map((r) => [r.id, r.status]), [[DEMO_WAITING_RUN_ID, 'waiting'], [DEMO_DONE_RUN_ID, 'succeeded']])
  assert.deepEqual(state.project.workflowRuns.map((r) => r.id), [DEMO_WAITING_RUN_ID])
  assert.equal(workflow.lastRun.id, DEMO_WAITING_RUN_ID)
  assert.deepEqual(state.project.pendingDecisions, [
    { runId: DEMO_WAITING_RUN_ID, workflowId: DEMO_WORKFLOW_ID, workflowName: 'Review a branch', nodeId: 'ask', step: 3, question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Not yet' }], worktreeId: 'wt-login', since: state.runs[0].steps[3].startedAt }
  ])
  assert.ok(DEMO_CAPABILITIES.includes('workflows') && DEMO_CAPABILITIES.includes('workflowRequest'))
})

test('demo: the waiting decision is on the attention list; answering it plays the run to its end and tags the branch', async () => {
  const h = harness({ workflowStepMs: 1 })
  try {
    const attention = watch(h.reg, 'attention')
    await until(() => attention.snapshot)
    const entry = attention.snapshot.entries.find((e) => e.workflowDecision)
    assert.deepEqual(entry.workflowDecision, { runId: DEMO_WAITING_RUN_ID, workflowId: DEMO_WORKFLOW_ID, workflowName: 'Review a branch', nodeId: 'ask', step: 3, question: 'Ship it?' })
    assert.equal(entry.sessionId, '')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { runs } = await h.conn.request('workflowRun.list', { ...ref, workflowId: DEMO_WORKFLOW_ID, limit: 1 })
    assert.deepEqual(runs.map((r) => r.id), [DEMO_WAITING_RUN_ID])
    const { run } = await h.conn.request('workflowRun.get', { ...ref, runId: DEMO_DONE_RUN_ID })
    assert.equal(run.steps.find((s) => s.kind === 'action.shell').outputs.exitCode, 0)
    await assert.rejects(h.conn.request('workflowRun.answer', { ...ref, runId: DEMO_WAITING_RUN_ID, nodeId: 'ask', step: 3, key: 'maybe' }), { code: 'BAD_REQUEST', message: "maybe isn't one of the options" })
    await h.conn.request('workflowRun.answer', { ...ref, runId: DEMO_WAITING_RUN_ID, nodeId: 'ask', step: 3, key: 'ship' })
    await assert.rejects(h.conn.request('workflowRun.answer', { ...ref, runId: DEMO_WAITING_RUN_ID, nodeId: 'ask', step: 3, key: 'ship' }), { code: 'CONFLICT', message: 'already answered' })
    const waiting = h.server.state.runs.find((r) => r.id === DEMO_WAITING_RUN_ID)
    await until(() => waiting.status === 'succeeded')
    assert.deepEqual(waiting.steps.map((s) => [s.nodeId, s.status, s.port]), [['start', 'succeeded', 'next'], ['tests', 'succeeded', 'next'], ['check', 'succeeded', 'true'], ['ask', 'succeeded', 'ship'], ['tag', 'succeeded', 'next'], ['done', 'succeeded', '']])
    assert.deepEqual(waiting.steps[3].outputs, { answer: 'ship', answeredBy: 'phone' })
    assert.equal(h.server.state.project.repositories[0].branchData['fix/login-timeout'].tag, 'In Review')
    assert.equal(h.server.state.project.pendingDecisions, undefined)
    await until(() => !attention.snapshot.entries.some((e) => e.workflowDecision))
  } finally {
    h.close()
  }
})

test('demo: workflow.run checks its worktree and inputs as the server does, then plays the new run', async () => {
  const h = harness({ workflowStepMs: 1 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID, workflowId: DEMO_WORKFLOW_ID }
    await assert.rejects(h.conn.request('workflow.run', { ...ref, inputs: { ask: false } }), { code: 'BAD_REQUEST', message: 'choose a worktree' })
    await assert.rejects(h.conn.request('workflow.run', { ...ref, worktreeId: 'wt-main', inputs: {} }), { code: 'BAD_REQUEST', message: 'input ask is required' })
    await assert.rejects(h.conn.request('workflow.run', { ...ref, worktreeId: 'nope', inputs: { ask: false } }), { code: 'NOT_FOUND' })
    await assert.rejects(h.conn.request('workflow.run', { ...ref, worktreeId: 'wt-main', inputs: { ask: false }, trigger: { kind: 'manual' } }), { message: 'Not available in the demo' })
    const quick = await h.conn.request('workflow.run', { ...ref, worktreeId: 'wt-main', inputs: { ask: false, note: 'hi' } })
    assert.equal(quick.status, 'running')
    const run = h.server.state.runs.find((r) => r.id === quick.runId)
    assert.equal(h.server.state.runs[0], run, 'newest first')
    assert.deepEqual(run.inputs, { ask: false, note: 'hi' })
    await until(() => run.status === 'succeeded')
    assert.deepEqual(run.steps.map((s) => s.nodeId), ['start', 'tests', 'check', 'tag', 'done'])
    assert.equal(run.steps.find((s) => s.nodeId === 'check').reads, undefined, 'main has no PR: nothing read')
    // W5: on a branch with a PR the If reads it (its checks pass, so it still leaves by the input)
    const withPr = await h.conn.request('workflow.run', { ...ref, worktreeId: 'wt-checkout', inputs: { ask: false } })
    const third = h.server.state.runs.find((r) => r.id === withPr.runId)
    await until(() => third.status === 'succeeded')
    const check = third.steps.find((s) => s.nodeId === 'check')
    assert.deepEqual([check.port, typeof check.reads?.pr], ['false', 'number'])
    const doneCheck = h.server.state.runs.find((r) => r.id === DEMO_DONE_RUN_ID).steps.find((s) => s.nodeId === 'check')
    assert.deepEqual(doneCheck.reads, { pr: doneCheck.startedAt }, "the seeded run read feature/checkout-redesign's PR")
    const asking = await h.conn.request('workflow.run', { ...ref, worktreeId: 'wt-main', inputs: { ask: true } })
    const second = h.server.state.runs.find((r) => r.id === asking.runId)
    await until(() => second.status === 'waiting')
    assert.equal(h.server.state.project.pendingDecisions.length, 2)
  } finally {
    h.close()
  }
})

test('demo: a run is cancelled once; a disposed demo leaves no run timer behind', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    await h.conn.request('workflowRun.cancel', { ...ref, runId: DEMO_WAITING_RUN_ID })
    const run = h.server.state.runs.find((r) => r.id === DEMO_WAITING_RUN_ID)
    assert.equal(run.status, 'cancelled')
    assert.equal(run.steps.at(-1).status, 'cancelled')
    assert.equal(h.server.state.project.pendingDecisions, undefined)
    await assert.rejects(h.conn.request('workflowRun.cancel', { ...ref, runId: DEMO_WAITING_RUN_ID }), { code: 'BAD_REQUEST', message: 'the run already cancelled' })
    await assert.rejects(h.conn.request('workflowRun.get', { ...ref, runId: 'nope' }), { code: 'NOT_FOUND' })
  } finally {
    h.close()
  }
  const pending = new Map()
  const cleared = []
  let n = 0
  const clock = { now: () => 1_000_000_000_000, setTimeout: (fn) => (pending.set(++n, fn), n), clearTimeout: (handle) => (cleared.push(handle), pending.delete(handle)) }
  const server = new DemoServer({ clock, tickMs: 1_000_000 })
  server.later(() => assert.fail('ran after dispose'), 5)
  const handle = n
  assert.ok(pending.has(handle))
  server.dispose()
  assert.ok(cleared.includes(handle), "dispose() cleared later()'s timer")
  assert.ok(!pending.has(handle))
  for (const fn of pending.values()) fn()
})

test('demo: cancelling a running run ends it cancelled, and no later step runs', async () => {
  // 200 ms a move: Run command stays running for a whole move, wide enough to cancel in under load
  const h = harness({ workflowStepMs: 200 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { runId } = await h.conn.request('workflow.run', { ...ref, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: false } })
    const run = h.server.state.runs.find((r) => r.id === runId)
    await until(() => run.steps.at(-1)?.status === 'running', 5000)
    assert.equal(run.status, 'running')
    await h.conn.request('workflowRun.cancel', { ...ref, runId })
    assert.equal(run.status, 'cancelled')
    const steps = JSON.stringify(run.steps)
    assert.equal(run.steps.at(-1).status, 'cancelled')
    // Three moves' time: the run would have finished Run command, If and Set tag by now
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(JSON.stringify(run.steps), steps, 'no step moved after the cancel')
    assert.equal(run.status, 'cancelled')
  } finally {
    h.close()
  }
})

test('demo: a step that fails fails its run, as the engine does: Set tag with its worktree gone', async () => {
  const h = harness({ workflowStepMs: 1 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const repo = h.server.state.project.repositories[0]
    repo.worktrees.splice(repo.worktrees.findIndex((w) => w.id === 'wt-login'), 1)
    await h.conn.request('workflowRun.answer', { ...ref, runId: DEMO_WAITING_RUN_ID, nodeId: 'ask', step: 3, key: 'ship' })
    const run = h.server.state.runs.find((r) => r.id === DEMO_WAITING_RUN_ID)
    await until(() => run.status !== 'running')
    assert.equal(run.status, 'failed')
    const tag = run.steps.at(-1)
    assert.deepEqual([tag.nodeId, tag.status, tag.error], ['tag', 'failed', 'this run has no worktree (or its worktree is gone)'])
    assert.equal(typeof tag.endedAt, 'number')
    assert.equal(run.error, 'tag: this run has no worktree (or its worktree is gone)')
    assert.equal(typeof run.endedAt, 'number')
    assert.equal(h.server.state.project.workflowRuns, undefined)
  } finally {
    h.close()
  }
})

test('demo: workflow.run refuses an unknown worktree and a too-long text input in the server\'s words', async () => {
  const h = harness()
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID, workflowId: DEMO_WORKFLOW_ID }
    await assert.rejects(h.conn.request('workflow.run', { ...ref, worktreeId: 'nope', inputs: { ask: false } }), { code: 'NOT_FOUND', message: 'No worktree with id "nope"' })
    await assert.rejects(h.conn.request('workflow.run', { ...ref, worktreeId: 'wt-main', inputs: { ask: false, note: 'x'.repeat(10_001) } }), { code: 'BAD_REQUEST', message: 'input "note" is too long (at most 10000 characters)' })
  } finally {
    h.close()
  }
})

test('demo: an End set to failed ends the run failed with "<node>: ended as failed"', async () => {
  const h = harness({ workflowStepMs: 1 })
  try {
    await until(() => h.conn.status === 'connected')
    const workflow = h.server.state.project.workflows[0]
    workflow.nodes.find((n) => n.id === 'done').config.outcome = 'failed'
    const { runId } = await h.conn.request('workflow.run', { projectId: DEMO_PROJECT_ID, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: false } })
    const run = h.server.state.runs.find((r) => r.id === runId)
    await until(() => run.status !== 'running')
    assert.equal(run.status, 'failed')
    assert.equal(run.error, 'done: ended as failed')
  } finally {
    h.close()
  }
})

// ── Run handling (H3) ────────────────────────────────────────────────────────────────────────
test('demo (run handling): it advertises workflowRunHandling', () => {
  assert.ok(DEMO_CAPABILITIES.includes('workflowRunHandling'))
})

test('demo (run handling): a pause holds the run before its next step; resume plays it on; Mark complete takes a way out', async () => {
  // 200 ms a move: the Run command step stays running for a whole move
  const h = harness({ workflowStepMs: 200 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { runId } = await h.conn.request('workflow.run', { ...ref, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: true } })
    const run = h.server.state.runs.find((r) => r.id === runId)
    await until(() => run.steps.at(-1)?.nodeId === 'tests' && run.steps.at(-1).status === 'running', 5000)
    const paused = await h.conn.request('workflowRun.pause', { ...ref, runId })
    assert.equal(paused.run.paused.by, 'phone')
    assert.equal(paused.run.notes.at(-1), 'Paused by you')
    await assert.rejects(h.conn.request('workflowRun.pause', { ...ref, runId }), { code: 'CONFLICT', message: 'the run is already paused' })
    // Its step finishes; the run then holds before the next one
    await until(() => run.wait?.kind === 'paused', 5000)
    assert.deepEqual([run.status, run.steps.length, run.steps.at(-1).nodeId, run.steps.at(-1).status], ['waiting', 2, 'tests', 'succeeded'])
    assert.equal(h.server.state.project.workflowRuns.find((r) => r.id === runId).paused, true)
    await assert.rejects(h.conn.request('workflowRun.completeStep', { ...ref, runId, step: 1 }), { code: 'CONFLICT', message: 'the run is paused before its next step: resume it first' })
    const resumed = await h.conn.request('workflowRun.resume', { ...ref, runId })
    assert.equal(resumed.run.paused, undefined)
    assert.equal(resumed.run.notes.at(-1), 'Resumed by you')
    await assert.rejects(h.conn.request('workflowRun.resume', { ...ref, runId }), { code: 'CONFLICT', message: "the run isn't paused" })
    await until(() => run.wait?.kind === 'decision', 5000)
    assert.equal(run.steps.length, 4)
    await assert.rejects(h.conn.request('workflowRun.completeStep', { ...ref, runId, step: 2 }), { code: 'CONFLICT', message: 'that step is no longer the one the run is on' })
    await assert.rejects(h.conn.request('workflowRun.completeStep', { ...ref, runId, step: 3 }), { code: 'BAD_REQUEST', message: 'choose how the step goes on: ship, hold' })
    await assert.rejects(h.conn.request('workflowRun.completeStep', { ...ref, runId, step: 3, port: 'maybe' }), { code: 'BAD_REQUEST', message: "maybe isn't one of the step's ways out: ship, hold" })
    const done = await h.conn.request('workflowRun.completeStep', { ...ref, runId, step: 3, port: 'ship' })
    assert.deepEqual([done.run.steps[3].status, done.run.steps[3].port, done.run.steps[3].manual.action, done.run.steps[3].outputs], ['succeeded', 'ship', 'complete', {}])
    assert.equal(done.run.notes.at(-1), 'Marked ask complete (by ship) by you')
    assert.ok(!(h.server.state.project.pendingDecisions ?? []).some((d) => d.runId === runId), 'its decision goes')
    await until(() => run.status === 'succeeded', 5000)
    assert.deepEqual(run.steps.map((s) => s.nodeId), ['start', 'tests', 'check', 'ask', 'tag', 'done'])
    assert.equal(run.paused, undefined)
    await assert.rejects(h.conn.request('workflowRun.runFrom', { ...ref, runId, step: 1 }), { code: 'CONFLICT', message: 'only a failed or cancelled run can run again' })
  } finally {
    h.close()
  }
})

test('demo (run handling): Retry step sets the record aside and runs the node again; Fail step fails the run; Run from here goes again in place', async () => {
  const h = harness({ workflowStepMs: 200 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { runId } = await h.conn.request('workflow.run', { ...ref, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: false } })
    const run = h.server.state.runs.find((r) => r.id === runId)
    await until(() => run.steps.at(-1)?.nodeId === 'tests' && run.steps.at(-1).status === 'running', 5000)
    const retried = await h.conn.request('workflowRun.retryStep', { ...ref, runId, step: 1 })
    assert.deepEqual([retried.run.steps[1].status, retried.run.steps[1].setAside, retried.run.steps[1].manual.action, retried.run.startAt], ['cancelled', true, 'retry', { nodeId: 'tests' }])
    assert.equal(retried.run.notes.at(-1), 'Retried tests by you')
    await until(() => run.steps.length === 3 && run.steps[2].status === 'running', 5000)
    assert.equal(run.steps[2].nodeId, 'tests')
    assert.equal(run.startAt, undefined, 'consumed by the record it made')
    const failed = await h.conn.request('workflowRun.failStep', { ...ref, runId, step: 2 })
    assert.deepEqual([failed.run.status, failed.run.steps[2].status, failed.run.steps[2].error, failed.run.steps[2].manual.action], ['failed', 'failed', 'marked failed by you', 'fail'])
    assert.equal(failed.run.error, 'tests: marked failed by you')
    assert.equal(failed.run.notes.at(-1), 'Marked tests failed by you')
    await assert.rejects(h.conn.request('workflowRun.failStep', { ...ref, runId, step: 2 }), { code: 'CONFLICT', message: 'the run already failed' })
    await assert.rejects(h.conn.request('workflowRun.runFrom', { ...ref, runId, step: 1 }), { code: 'BAD_REQUEST', message: 'choose a step the run reached that is not set aside' })
    const again = await h.conn.request('workflowRun.runFrom', { ...ref, runId, step: 2 })
    assert.equal(again.run.status, 'running')
    assert.equal(again.run.error, undefined)
    assert.equal(again.run.endedAt, undefined)
    assert.deepEqual([again.run.steps[2].setAside, again.run.steps[2].manual.action, again.run.startAt], [true, 'runFrom', { nodeId: 'tests' }])
    assert.equal(again.run.notes.at(-1), 'Ran again from tests (Run command) on version 3 by you')
    await until(() => run.status === 'succeeded', 5000)
    // The set-aside records stay; the run went on from the live ones only, one move at a time
    assert.deepEqual(run.steps.map((s) => [s.nodeId, s.setAside === true]), [['start', false], ['tests', true], ['tests', true], ['tests', false], ['check', false], ['tag', false], ['done', false]])
  } finally {
    h.close()
  }
})

test('demo (run handling): a cancelled run can run again; a paused run cancelled is no longer paused', async () => {
  const h = harness({ workflowStepMs: 1 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    await h.conn.request('workflowRun.pause', { ...ref, runId: DEMO_WAITING_RUN_ID })
    await h.conn.request('workflowRun.cancel', { ...ref, runId: DEMO_WAITING_RUN_ID })
    const run = h.server.state.runs.find((r) => r.id === DEMO_WAITING_RUN_ID)
    assert.equal(run.paused, undefined)
    await h.conn.request('workflowRun.runFrom', { ...ref, runId: DEMO_WAITING_RUN_ID, step: 3 })
    await until(() => run.wait?.kind === 'decision')
    assert.equal(run.steps.at(-1).nodeId, 'ask')
    assert.equal(run.steps[3].setAside, true)
    assert.ok(h.server.state.project.pendingDecisions.some((d) => d.runId === DEMO_WAITING_RUN_ID && d.step === 4), 'the new record waits on it')
  } finally {
    h.close()
  }
})

test('demo (run handling): a pause between a Retry and its new record holds with startAt kept; resume makes the record and consumes it', async () => {
  const h = harness({ workflowStepMs: 100 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { runId } = await h.conn.request('workflow.run', { ...ref, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: false } })
    const run = h.server.state.runs.find((r) => r.id === runId)
    await until(() => run.steps.at(-1)?.nodeId === 'tests' && run.steps.at(-1).status === 'running', 5000)
    await h.conn.request('workflowRun.retryStep', { ...ref, runId, step: 1 })
    await h.conn.request('workflowRun.pause', { ...ref, runId })
    await until(() => run.wait?.kind === 'paused', 5000)
    // Held before the retried step's new record: none made yet, startAt kept
    assert.deepEqual([run.status, run.steps.length, run.startAt], ['waiting', 2, { nodeId: 'tests' }])
    const summary = h.server.state.project.workflowRuns.find((r) => r.id === runId)
    assert.deepEqual([summary.status, summary.paused], ['waiting', true])
    await assert.rejects(h.conn.request('workflowRun.retryStep', { ...ref, runId, step: 1 }), { code: 'CONFLICT', message: 'the run is paused before its next step: resume it first' })
    await h.conn.request('workflowRun.resume', { ...ref, runId })
    await until(() => run.steps.length === 3, 5000)
    assert.deepEqual([run.steps[2].nodeId, run.startAt], ['tests', undefined])
    await until(() => run.status === 'succeeded', 5000)
    assert.deepEqual(run.steps.map((s) => [s.nodeId, s.setAside === true]), [['start', false], ['tests', true], ['tests', false], ['check', false], ['tag', false], ['done', false]])
  } finally {
    h.close()
  }
})

test("demo (run handling): a hand action on a running step doesn't make the run move twice (the step's old timer does nothing)", async () => {
  const h = harness({ workflowStepMs: 100 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const { runId } = await h.conn.request('workflow.run', { ...ref, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: false } })
    const run = h.server.state.runs.find((r) => r.id === runId)
    await until(() => run.steps.at(-1)?.nodeId === 'tests' && run.steps.at(-1).status === 'running', 5000)
    // Paused and resumed before it held: no new timer (its step's own plays it on)
    await h.conn.request('workflowRun.pause', { ...ref, runId })
    await h.conn.request('workflowRun.resume', { ...ref, runId })
    await h.conn.request('workflowRun.completeStep', { ...ref, runId, step: 1 })
    // One record a move: never two new records between two looks 5 ms apart
    let seen = run.steps.length
    await until(() => {
      assert.ok(run.steps.length - seen <= 1, `moved twice at once: ${run.steps.map((s) => s.nodeId).join(' ')}`)
      seen = run.steps.length
      return run.status === 'succeeded'
    }, 5000)
    assert.deepEqual(run.steps.map((s) => s.nodeId), ['start', 'tests', 'check', 'tag', 'done'])
    assert.deepEqual(run.notes, ['Paused by you', 'Resumed by you', 'Marked tests complete by you'])
  } finally {
    h.close()
  }
})

test('demo (run handling): an older run that went again (Run from here) is the workflow last run, and stays it after it ends', async () => {
  const h = harness({ workflowStepMs: 40 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    const start = async () => {
      const { runId } = await h.conn.request('workflow.run', { ...ref, workflowId: DEMO_WORKFLOW_ID, worktreeId: 'wt-main', inputs: { ask: false } })
      const run = h.server.state.runs.find((r) => r.id === runId)
      await until(() => run.steps.at(-1)?.nodeId === 'tests' && run.steps.at(-1).status === 'running')
      await h.conn.request('workflowRun.failStep', { ...ref, runId, step: 1 })
      return run
    }
    const a = await start()
    // B starts later (the demo's clock is real time)
    await new Promise((r) => setTimeout(r, 5))
    const b = await start()
    const card = () => h.server.state.project.workflows.find((w) => w.id === DEMO_WORKFLOW_ID).lastRun
    assert.deepEqual([card().id, card().status], [b.id, 'failed'])
    await h.conn.request('workflowRun.runFrom', { ...ref, runId: a.id, step: 1 })
    assert.equal(card().id, a.id, 'going again: the last run')
    await until(() => a.status === 'succeeded', 5000)
    assert.deepEqual([card().id, card().status], [a.id, 'succeeded'], 'it stays after it ends: the card shows its ✓')
  } finally {
    h.close()
  }
})

test('demo (run handling): notes are capped as the engine caps them', async () => {
  const h = harness({ workflowStepMs: 1 })
  try {
    await until(() => h.conn.status === 'connected')
    const ref = { projectId: DEMO_PROJECT_ID }
    for (let i = 0; i < 12; i++) {
      await h.conn.request('workflowRun.pause', { ...ref, runId: DEMO_WAITING_RUN_ID })
      await h.conn.request('workflowRun.resume', { ...ref, runId: DEMO_WAITING_RUN_ID })
    }
    const run = h.server.state.runs.find((r) => r.id === DEMO_WAITING_RUN_ID)
    assert.equal(run.notes.length, 20)
    assert.equal(run.notes.at(-1), 'Resumed by you')
  } finally {
    h.close()
  }
})
