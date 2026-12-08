import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSessionAccess } from '../server/src/plugins/sessionAccess.ts'

// History events' `at` is epoch ms (HistoryEvent); the host answers ISO times
const project = {
  id: 'p1',
  globalSessions: [],
  repositories: [{
    id: 'r1', path: '/repo',
    worktrees: [{ id: 'w1', path: '/repo-wt', branch: 'feat/x', sessions: [
      { id: 't-live', title: 'Live one', agentSessionId: 'a-live', llm: { provider: 'claude' } }
    ] }]
  }]
}
const projects = { require: (id) => { if (id !== 'p1') throw new Error('no'); return project } }
const history = {
  feed: (_projectId, opts) => {
    assert.deepEqual([opts.types, opts.repoId, opts.branch], [['session'], 'r1', 'feat/x'])
    return { events: [
      { id: 'e3', at: Date.parse('2026-12-08T03:00:00Z'), kind: 'session.started', subject: { type: 'session', id: 't-live', name: 'Live one' } },
      { id: 'e2', at: Date.parse('2026-12-08T02:00:00Z'), kind: 'session.closed', subject: { type: 'session', id: 't-old', name: 'Old' } },
      { id: 'e1', at: Date.parse('2026-12-08T01:00:00Z'), kind: 'session.started', subject: { type: 'session', id: 't-old', name: 'Old' } }
    ], more: false }
  }
}

test('worktreeSessions: live ones (with agent id and provider), then ended ones from history, no duplicates', () => {
  const access = createSessionAccess({ projects, history, sessions: () => undefined, providers: () => [] })
  assert.deepEqual(access.worktreeSessions('p1', 'w1'), [
    { terminalId: 't-live', agentSessionId: 'a-live', provider: 'claude', title: 'Live one', startedAt: '2026-12-08T03:00:00.000Z', live: true },
    { terminalId: 't-old', agentSessionId: null, provider: null, title: 'Old', startedAt: '2026-12-08T01:00:00.000Z', live: false }
  ])
})

test('worktreeSessions without history: live ones only', () => {
  const access = createSessionAccess({ projects, history: undefined, sessions: () => undefined, providers: () => [] })
  assert.equal(access.worktreeSessions('p1', 'w1').length, 1)
})

test('agentTranscript: the named provider, else each provider in order; null when none finds it', async () => {
  const providers = [
    { id: 'codex' },
    { id: 'claude', transcript: { file: async (cwd, id) => (id === 'a1' ? `${cwd}/${id}.jsonl` : null), digest: (t) => `D:${t}` } }
  ]
  const access = createSessionAccess({ projects, history: undefined, sessions: () => undefined, providers: () => providers })
  const found = await access.agentTranscript(null, '/repo-wt', 'a1')
  assert.deepEqual([found.provider, found.file, found.digest('x')], ['claude', '/repo-wt/a1.jsonl', 'D:x'])
  assert.equal(await access.agentTranscript('codex', '/repo-wt', 'a1'), null)
  assert.equal(await access.agentTranscript(null, '/repo-wt', 'nope'), null)
})

test('startGlobalSession: starts a Global session with title + first message, records it; NOT_CONFIGURED without sessions', () => {
  const calls = []
  const sessions = { start: (p, o) => { calls.push([p, o]); return { sessionId: 't-new', ptyId: 'x' } }, agentFor: () => ({ provider: 'claude' }) }
  const recorded = []
  const access = createSessionAccess({ projects, history: { feed: history.feed, record: () => {} }, sessions: () => sessions, providers: () => [{ id: 'claude', capabilities: { mcp: true } }], agentOn: () => true, recordStarted: (id) => recorded.push(id) })
  assert.deepEqual(access.startGlobalSession('p1', { title: 'Learn: feat/x', prompt: 'Go' }), { terminalId: 't-new' })
  assert.deepEqual(calls[0][0], { projectId: 'p1', worktreeId: null, title: 'Learn: feat/x', initialMessage: 'Go', cols: 120, rows: 32 })
  assert.deepEqual(calls[0][1], { addDirs: [] })
  assert.deepEqual(recorded, ['t-new'])
  const none = createSessionAccess({ projects, history: undefined, sessions: () => undefined, providers: () => [] })
  assert.throws(() => none.startGlobalSession('p1', { title: 't', prompt: 'p' }), (e) => e.code === 'NOT_CONFIGURED')
})

const at = (h) => Date.parse(`2026-12-08T${h}:00:00Z`)
const started = (id, h, name, sid) => ({ id, at: at(h), kind: 'session.started', subject: { type: 'session', id: sid, name } })

test('worktreeSessions: reads every page through `before`; a restarted session keeps its oldest start and newest name', () => {
  const pages = {
    '': { events: [started('e4', '04', 'Renamed', 't-old'), started('e3', '03', 'Other', 't-b')], more: true },
    e3: { events: [started('e1', '01', 'Old', 't-old')], more: false }
  }
  const befores = []
  const paged = { feed: (_p, opts) => { befores.push(opts.before); return pages[opts.before ?? ''] } }
  const access = createSessionAccess({ projects, history: paged, sessions: () => undefined, providers: () => [] })
  const ended = access.worktreeSessions('p1', 'w1').filter((s) => !s.live)
  assert.deepEqual(befores, [undefined, 'e3'])
  assert.deepEqual(ended.map((s) => [s.terminalId, s.title, s.startedAt]), [
    ['t-b', 'Other', '2026-12-08T03:00:00.000Z'],
    ['t-old', 'Renamed', '2026-12-08T01:00:00.000Z']
  ])
})

test('worktreeSessions: live sessions newest first, unknown starts last, before the ended ones', () => {
  const many = {
    id: 'p1', globalSessions: [],
    repositories: [{ id: 'r1', path: '/repo', worktrees: [{ id: 'w1', path: '/repo-wt', branch: 'feat/x', sessions: [
      { id: 't-a', title: 'A', llm: { provider: 'claude' } },
      { id: 't-b', title: 'B', llm: { provider: 'claude' } },
      { id: 't-c', title: 'C', llm: { provider: 'claude' } }
    ] }] }]
  }
  const feed = () => ({ events: [started('e3', '03', 'B', 't-b'), started('e2', '02', 'Gone', 't-gone'), started('e1', '01', 'A', 't-a')], more: false })
  const access = createSessionAccess({ projects: { require: () => many }, history: { feed }, sessions: () => undefined, providers: () => [] })
  assert.deepEqual(access.worktreeSessions('p1', 'w1').map((s) => s.terminalId), ['t-b', 't-a', 't-c', 't-gone'])
})

test('agentTranscript: a provider whose transcript.file throws is skipped', async () => {
  const providers = [
    { id: 'broken', transcript: { file: async () => { throw new Error('boom') }, digest: (t) => t } },
    { id: 'claude', transcript: { file: async (cwd, id) => `${cwd}/${id}.jsonl`, digest: (t) => t } }
  ]
  const access = createSessionAccess({ projects, history: undefined, sessions: () => undefined, providers: () => providers })
  assert.equal((await access.agentTranscript(null, '/w', 'a1')).provider, 'claude')
  assert.equal(await access.agentTranscript('broken', '/w', 'a1'), null)
})

// I2: the agent a plugin's Global session runs: the asked provider when it has MCP and is on, else the default
// Global agent only when it has MCP, else TOOL_ERROR. I1: server-given addDirs go to start's server options.
const agent = (id, mcp) => ({ id, capabilities: { mcp } })
function globalAccess({ defaultProvider = 'claude', on = () => true, agents = [agent('claude', true), agent('codex', true), agent('grok', false)] } = {}) {
  const calls = []
  const sessions = {
    start: (p, o) => { calls.push([p, o]); return { sessionId: 't-new', ptyId: 'x' } },
    agentFor: () => ({ provider: defaultProvider })
  }
  const access = createSessionAccess({ projects, history: undefined, sessions: () => sessions, providers: () => agents, agentOn: (_p, id) => on(id) })
  return { access, calls }
}

test('startGlobalSession: provider with MCP and on is used; addDirs reach start as server options', () => {
  const { access, calls } = globalAccess({ defaultProvider: 'claude' })
  access.startGlobalSession('p1', { title: 't', prompt: 'p', provider: 'codex', addDirs: ['/data/learn/digests/p1/pass1', '/repo-wt'] })
  assert.deepEqual(calls[0][0].llm, { provider: 'codex' })
  assert.deepEqual(calls[0][1], { addDirs: ['/data/learn/digests/p1/pass1', '/repo-wt'] })
})

test('startGlobalSession: the provider equal to the default Global agent keeps the default (its model/effort)', () => {
  const { access, calls } = globalAccess({ defaultProvider: 'claude' })
  access.startGlobalSession('p1', { title: 't', prompt: 'p', provider: 'claude' })
  assert.equal(calls[0][0].llm, undefined)
})

test('startGlobalSession: a provider without MCP, off or unknown falls back to the default Global agent when it has MCP', () => {
  for (const provider of ['grok', 'codex', 'nope']) {
    const { access, calls } = globalAccess({ defaultProvider: 'claude', on: (id) => id !== 'codex' })
    access.startGlobalSession('p1', { title: 't', prompt: 'p', provider })
    assert.equal(calls[0][0].llm, undefined, provider)
  }
})

test('startGlobalSession: TOOL_ERROR when neither the provider nor the default Global agent has MCP', () => {
  const { access, calls } = globalAccess({ defaultProvider: 'grok' })
  assert.throws(() => access.startGlobalSession('p1', { title: 't', prompt: 'p', provider: 'grok' }), (e) => e.code === 'TOOL_ERROR' && /MCP/.test(e.message))
  assert.throws(() => access.startGlobalSession('p1', { title: 't', prompt: 'p' }), (e) => e.code === 'TOOL_ERROR')
  assert.equal(calls.length, 0)
})
