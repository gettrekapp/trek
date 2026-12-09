// scripts/serverWorkflowEnv.test.mjs — the real WorkflowEnv (server/src/workflows/env.ts): shell commands
// through a real /bin/sh (fixed, harmless commands only, in a temp dir), and v2 calls, sessions,
// tickets and pull request links against fakes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { posixOnly } from './testPlatform.mjs'
import { MAX_SHELL_OUTPUT } from '../src/shared/model/workflows.ts'
import { createWorkflowEnv, shellRunner } from '../server/src/workflows/env.ts'
import { loginCommand } from '../server/src/workflows/env.ts'
import { builtinAgents } from './agentsHarness.mjs'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfenv-')); dirs.push(d); return d }

test('shell: exit code, stdout and stderr, run in cwd', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  const run = shellRunner()
  const r = await run('printf hi; printf err >&2; pwd -P >&2; exit 3', dir, 10_000, {})
  assert.equal(r.exitCode, 3)
  assert.equal(r.stdout, 'hi')
  assert.match(r.stderr, /^err/)
  assert.ok(r.stderr.trim().endsWith(dir.split('/').at(-1)), r.stderr)
  assert.equal(r.timedOut, false)
  assert.deepEqual(await run('exit 0', dir, 10_000, {}), { exitCode: 0, stdout: '', stderr: '', timedOut: false })
})

test('shell: env values are added to the inherited environment, never replace it', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const run = shellRunner()
  const r = await run('printf "%s|%s" "$TREK_WF_0" "${PATH:+set}"', tempDir(), 10_000, { TREK_WF_0: 'a value; $(not run)' })
  assert.equal(r.stdout, 'a value; $(not run)|set')
  assert.equal(r.exitCode, 0)
})

test('shell: stdout and stderr each stop at MAX_SHELL_OUTPUT, and the command still finishes', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const run = shellRunner()
  const r = await run('head -c 200000 /dev/zero | tr "\\0" a; head -c 200000 /dev/zero | tr "\\0" b >&2; printf done >&2; exit 4', tempDir(), 10_000, {})
  assert.equal(r.stdout.length, MAX_SHELL_OUTPUT)
  assert.equal(r.stderr.length, MAX_SHELL_OUTPUT)
  assert.match(r.stdout, /^a+$/)
  assert.equal(r.exitCode, 4, 'not blocked on a full pipe')
})

test('shell: a timeout kills the command and says so', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const run = shellRunner()
  const started = Date.now()
  const r = await run('printf before; sleep 2; printf after', tempDir(), 300, {})
  assert.equal(r.timedOut, true)
  assert.equal(r.stdout, 'before')
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`)
  assert.notEqual(r.exitCode, 0)
})

test("shell: a timeout ends what the command started too (its process group)", { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const r = await shellRunner()('sleep 2 & echo $!; wait', tempDir(), 300, {})
  assert.equal(r.timedOut, true)
  const pid = Number(r.stdout.trim())
  assert.ok(pid > 1, r.stdout)
  // Signal 0 only asks whether it is still there (a moment for init to reap it)
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(alive(), false, 'the background sleep was killed with its group')
})

test("shell: a cwd that does not exist is exit 127 and says so, without starting sh", { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const gone = join(tempDir(), 'gone')
  const r = await shellRunner()('echo hi', gone, 10_000, {})
  assert.deepEqual(r, { exitCode: 127, stdout: '', stderr: `the folder ${gone} doesn't exist`, timedOut: false })
})

/** Polls until `pid` is gone (signal 0 only asks), at most `ms` */
async function goneWithin(pid, ms = 1000) {
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let waited = 0; waited < ms && alive(); waited += 25) await new Promise((r) => setTimeout(r, 25))
  return !alive()
}
async function pidFrom(file) {
  for (let i = 0; i < 200; i++) {
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, 'utf8').trim())
      if (pid > 1) return pid
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`no pid in ${file}`)
}

test('shell: a step owns its process group: background jobs end when sh does', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const r = await shellRunner()('sleep 30 & echo $!', tempDir(), 10_000, {})
  assert.equal(r.exitCode, 0)
  const pid = Number(r.stdout.trim())
  assert.ok(pid > 1, r.stdout)
  assert.equal(await goneWithin(pid), true, 'the background sleep ended with the step')
})

test('shell: an abort kills the command and resolves as stopped', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  const pidFile = join(dir, 'pid')
  const ac = new AbortController()
  const pending = shellRunner()(`echo $$ > "${pidFile}"; exec sleep 5`, dir, 60_000, {}, ac.signal)
  const pid = await pidFrom(pidFile)
  const started = Date.now()
  ac.abort()
  const r = await pending
  assert.equal(r.stopped, true)
  assert.equal(r.timedOut, false)
  assert.notEqual(r.exitCode, 0)
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`)
  assert.equal(await goneWithin(pid), true)
  const before = new AbortController()
  before.abort()
  assert.equal((await shellRunner()('echo never', dir, 1000, {}, before.signal)).stopped, true, 'already aborted: not started')
})

test('shell: stopAll kills every command still running', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  const pidFile = join(dir, 'pid')
  const run = shellRunner()
  const pending = run(`echo $$ > "${pidFile}"; exec sleep 5`, dir, 60_000, {})
  const pid = await pidFrom(pidFile)
  run.stopAll()
  const r = await pending
  assert.notEqual(r.exitCode, 0)
  assert.equal(await goneWithin(pid), true)
})

test("shell: the server's own session variables are not inherited", { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const keys = ['TREK_TERMINAL_ID', 'TREK_SESSION_ID', 'TREK_WORKTREE_PATH', 'TREK_WORKTREE_ID']
  const saved = keys.map((k) => process.env[k])
  for (const k of keys) process.env[k] = 'leaked'
  try {
    const r = await shellRunner()('printf "%s|%s|%s|%s|%s" "${TREK_TERMINAL_ID-unset}" "${TREK_SESSION_ID-unset}" "${TREK_WORKTREE_PATH-unset}" "${TREK_WORKTREE_ID-unset}" "$TREK_WF_0"', tempDir(), 10_000, { TREK_WF_0: 'mine' })
    assert.equal(r.stdout, 'unset|unset|unset|unset|mine')
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i] })
  }
})

test('engine: cancelling a run during a shell step kills the command', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  const pidFile = join(dir, 'pid')
  const hub = new TopicHub()
  const p = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [{ id: 'r1', name: 'app', path: dir, branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: dir, branch: 'x', isMain: false, loaded: true, sessions: [] }] }] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [p])
  const shell = shellRunner()
  const engine = new WorkflowEngine({ projects, runs: new WorkflowRunStore(tempDir()), env: { now: Date.now, call: async () => null, startSession: () => 's', sessionStatus: () => undefined, parseTicket: (_p, t) => t, pullRequestUrl: (_p, _r, t) => t, shell }, log: () => {} })
  const nodeOf = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
  projects.apply('p1', (d) => {
    d.workflows = [{
      id: 'w1', name: 'Slow', enabled: true, version: 1, inputs: [], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1,
      nodes: [nodeOf('t', 'trigger.manual'), nodeOf('sh', 'action.shell', { command: `echo $$ > "${pidFile}"; exec sleep 5`, timeoutMinutes: 5 }), nodeOf('end', 'logic.end')],
      edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'sh' } }, { id: 'e2', from: { node: 'sh', port: 'next' }, to: { node: 'end' } }]
    }]
  })
  const run = engine.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId: 'wt1' }, inputs: {}, by: 'user' })
  const pid = await pidFrom(pidFile)
  const started = Date.now()
  assert.equal(engine.cancel('p1', run.id).status, 'cancelled')
  assert.equal(await goneWithin(pid), true, 'the command was killed with the run')
  assert.ok(Date.now() - started < 1000)
  const ended = await engine.settled('p1', run.id)
  assert.equal(ended.status, 'cancelled')

  // The project deleted, and then the engine stopped: each stops the step's command too
  for (const end of [() => engine.forgetProject('p1'), () => engine.stop()]) {
    rmSync(pidFile, { force: true })
    engine.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId: 'wt1' }, inputs: {}, by: 'user' })
    const next = await pidFrom(pidFile)
    end()
    assert.equal(await goneWithin(next), true)
  }
})

// ---- the rest of the env, against fakes ----

const project = {
  id: 'p1', name: 'Demo', settings: {},
  globalSessions: [{ id: 'g1', status: 'working', ptyId: 'pty-g1', queue: [] }, { id: 'g2', status: 'idle', queue: [] }, { id: 'g3', status: 'complete', queue: [] }, { id: 'new1', title: 'Ship · a', status: 'working', ptyId: 'pty1', queue: [] }],
  repositories: [{
    id: 'r1', name: 'app', path: '/repo',
    branchData: { other: { pr: 'https://github.com/o/r/pull/1' } },
    worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [{ id: 's1', status: 'done', ptyId: 'pty-s1', queue: [] }] }]
  }]
}

function fakes({ ticketProviders = [], prProviders = [] } = {}) {
  const starts = []
  const records = []
  const ctx = {
    projects: { require: (id) => { if (id !== 'p1') throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' }); return project } },
    sessions: { start: (p, options) => { starts.push([p, options]); return { sessionId: 'new1', ptyId: 'pty1' } }, agentFor: () => ({ provider: 'claude' }) },
    plugins: { ticketProviders: () => ticketProviders, prProviders: () => prProviders },
    history: { record: (projectId, event) => records.push([projectId, event]), latestOf: () => undefined },
    subscriber: { send() {} },
    terminal: { send() {}, bufferedAmount: () => 0 }
  }
  return { ctx, starts, records }
}

test('call: dispatches the v2 method on the project as Trek, with the reason; a refusal throws its code', async () => {
  const seen = []
  const dispatch = (method, params, ctx) => {
    seen.push([method, params, ctx.attribution])
    return method === 'bad.method' ? { ok: false, error: { code: 'CONFLICT', message: 'nope' } } : Promise.resolve({ ok: true, result: { fine: 1 } })
  }
  const env = createWorkflowEnv(fakes().ctx, { dispatch })
  assert.deepEqual(await env.call('p1', 'branch.setTag', { repoId: 'r1', branch: 'x', tag: null }, 'workflow Ship run 9'), { fine: 1 })
  assert.deepEqual(seen[0], ['branch.setTag', { repoId: 'r1', branch: 'x', tag: null, projectId: 'p1' }, { actor: { kind: 'trek' }, reason: 'workflow Ship run 9' }])
  await assert.rejects(env.call('p1', 'bad.method', {}, 'r'), (err) => err.code === 'CONFLICT' && err.message === 'nope')
})

test('startSession: the server-only workflow context, the prompt as the first message; sessionStatus finds global and worktree sessions', () => {
  const { ctx, starts, records } = fakes()
  const env = createWorkflowEnv(ctx)
  const context = { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'a' }
  assert.equal(env.startSession({ projectId: 'p1', worktreeId: 'wt1', title: 'Ship · a', prompt: 'do it', llm: { provider: 'claude' }, context, reason: 'workflow Ship run run1' }), 'new1')
  assert.equal(env.startSession({ projectId: 'p1', worktreeId: null, title: 'T', prompt: 'p', context, reason: 'workflow Ship run run1' }), 'new1')
  assert.deepEqual(starts[0], [{ projectId: 'p1', worktreeId: 'wt1', title: 'Ship · a', initialMessage: 'do it', llm: { provider: 'claude' }, cols: 120, rows: 32 }, { context }])
  assert.deepEqual(starts[1][0], { projectId: 'p1', worktreeId: null, title: 'T', initialMessage: 'p', cols: 120, rows: 32 })
  assert.deepEqual(env.sessionStatus('p1', 'g1'), { status: 'working', running: true, decision: false })
  assert.deepEqual(env.sessionStatus('p1', 's1'), { status: 'done', running: true, decision: false })
  assert.equal(env.sessionStatus('p1', 'gone'), undefined)
  assert.equal(env.sessionStatus('nope', 's1'), undefined)
  assert.deepEqual(env.sessionStatus('p1', 'g2'), { status: 'idle', running: false, decision: false }, 'no agent runs it (stopped, or not resumed since a restart)')
  assert.deepEqual(env.sessionStatus('p1', 'g3'), { status: 'complete', running: false, decision: false })
  assert.equal(records[0]?.[1].reason, 'workflow Ship run run1', 'the session start is recorded with the run as the reason')
})

test('startSession (W6a): a session type passes through; an absent title or prompt is left to the manager (the type\'s name and first message)', () => {
  const { ctx, starts } = fakes()
  const env = createWorkflowEnv(ctx)
  const context = { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'a' }
  env.startSession({ projectId: 'p1', worktreeId: null, sessionTypeId: 'st1', context, reason: 'r' })
  assert.deepEqual(starts[0], [{ projectId: 'p1', worktreeId: null, sessionTypeId: 'st1', cols: 120, rows: 32 }, { context }])
})

test('ticketUrl (W6a): the owning tracker\'s link from the project\'s settings; null when none owns it', () => {
  const provider = { id: 'linear', owns: (id) => id.startsWith('ENG-'), label: (id) => id, url: (settings, id) => `https://linear.app/${settings.ws ?? 'none'}/issue/${id}` }
  const env = createWorkflowEnv(fakes({ ticketProviders: [provider] }).ctx)
  assert.equal(env.ticketUrl('p1', 'ENG-7'), 'https://linear.app/none/issue/ENG-7')
  assert.equal(env.ticketUrl('p1', 'OTHER-1'), null)
  assert.equal(env.ticketUrl('nope', 'ENG-7'), null)
})

test('speak (W6a): through the project\'s speaker with the text, source and signal; undefined when none speaks', async () => {
  const calls = []
  const speaker = { speak: async (...args) => { calls.push(args); return { played: true, windows: 1 } } }
  const { ctx } = fakes()
  const env = createWorkflowEnv({ ...ctx, plugins: { ...ctx.plugins, speaker: (projectId) => (projectId === 'p1' ? speaker : null) } })
  const signal = new AbortController().signal
  assert.deepEqual(await env.speak('p1', 'Done', 'Workflow: Ship', signal), { played: true, windows: 1 })
  assert.deepEqual(calls, [['p1', 'Done', 'Workflow: Ship', signal]])
  assert.equal(env.speak('p2', 'Done', 'Workflow: Ship'), undefined)
  assert.equal(createWorkflowEnv({ ...ctx, plugins: undefined }).speak('p1', 'Done', 'Workflow: Ship'), undefined)
})

test('agentLabel (W6a): a session\'s own agent, or the one a new session would get; empty when unknown', () => {
  const agents = builtinAgents({})
  const { ctx } = fakes()
  const env = createWorkflowEnv({ ...ctx, sessions: { ...ctx.sessions, agentRegistry: agents, agentFor: (_p, global, llm) => llm ?? { provider: global ? 'codex' : 'claude' } } })
  assert.equal(env.agentLabel('p1', { provider: 'claude' }), 'Claude')
  assert.equal(env.agentLabel('p1', { provider: 'nope' }), '')
  assert.equal(env.agentLabel('p1', { global: false }), 'Claude')
  assert.equal(env.agentLabel('p1', { global: true }), 'Codex')
  const refusing = createWorkflowEnv({ ...ctx, sessions: { ...ctx.sessions, agentRegistry: agents, agentFor: () => { throw new Error('off') } } })
  assert.equal(refusing.agentLabel('p1', { global: true, llm: { provider: 'codex' } }), '')
  assert.equal(createWorkflowEnv(ctx).agentLabel('p1', { provider: 'claude' }), '', 'no agent registry')
})

test("parseTicket: the project's ticket providers read the text; none that does refuses", () => {
  const provider = { id: 'jira', hint: 'a Jira key', parse: (t) => (/^[A-Z]+-\d+$/.test(t) ? { ticketId: t } : null), owns: () => true }
  const env = createWorkflowEnv(fakes({ ticketProviders: [provider] }).ctx)
  assert.equal(env.parseTicket('p1', ' TOW-9 '), 'TOW-9')
  assert.throws(() => env.parseTicket('p1', 'what'), /Unrecognised ticket "what"\. Use a Jira key\./)
  assert.throws(() => createWorkflowEnv(fakes().ctx).parseTicket('p1', 'TOW-9'), /No ticket tracker is on in this project/)
})

test("pullRequestUrl: the project's PR providers resolve a link or a number in the repository", () => {
  const provider = {
    id: 'github', hint: 'a GitHub pull request link', signInName: 'gh',
    parse: (text) => {
      const m = /^https:\/\/github\.com\/(\w+\/\w+)\/pull\/(\d+)$/.exec(text)
      return m ? { url: text, number: Number(m[2]), label: `#${m[2]}` } : null
    },
    owns: (url) => url.startsWith('https://github.com/'),
    fromNumber: (n, linked) => {
      const m = linked.length ? /^(https:\/\/github\.com\/\w+\/\w+)\/pull\//.exec(linked[0]) : null
      return m ? { url: `${m[1]}/pull/${n}`, number: n, label: `#${n}` } : null
    }
  }
  const env = createWorkflowEnv(fakes({ prProviders: [provider] }).ctx)
  assert.equal(env.pullRequestUrl('p1', 'r1', ' https://github.com/o/r/pull/7 '), 'https://github.com/o/r/pull/7')
  assert.equal(env.pullRequestUrl('p1', 'r1', '#8'), 'https://github.com/o/r/pull/8', 'a number, from the links stored in the repository')
  assert.throws(() => env.pullRequestUrl('p1', 'r1', 'nope'), /Enter a GitHub pull request link/)
  assert.throws(() => env.pullRequestUrl('p1', 'gone', '7'), /No repository with id "gone"/)
  assert.throws(() => createWorkflowEnv(fakes().ctx).pullRequestUrl('p1', 'r1', '7'), /No pull request provider is on/)
})

test('recordWorktree (W3b): a worktree history line as Trek, with the run as the reason', () => {
  const { ctx, records } = fakes()
  const env = createWorkflowEnv(ctx, { now: () => 5_000 })
  env.recordWorktree('p1', { repoId: 'r1', branch: 'x', kind: 'ticket.status', from: { text: 'Todo' }, to: { text: 'In Review' } }, 'workflow Ship run run1')
  env.recordWorktree('p1', { repoId: 'r1', branch: 'x', kind: 'pr.comment', to: { text: 'Moved to In Review' } }, 'workflow Ship run run1')
  assert.deepEqual(records.map(([projectId, { id, ...event }]) => [projectId, typeof id, event]), [
    ['p1', 'string', { at: 5_000, repoId: 'r1', branch: 'x', kind: 'ticket.status', actor: { kind: 'trek' }, reason: 'workflow Ship run run1', from: { text: 'Todo' }, to: { text: 'In Review' } }],
    ['p1', 'string', { at: 5_000, repoId: 'r1', branch: 'x', kind: 'pr.comment', actor: { kind: 'trek' }, reason: 'workflow Ship run run1', to: { text: 'Moved to In Review' } }]
  ])
})

test('engine: a stop during a shell step leaves the step running for recovery to interrupt; no error branch is taken', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  const runsDir = tempDir()
  const pidFile = join(dir, 'pid')
  const hub = new TopicHub()
  const p = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [{ id: 'r1', name: 'app', path: dir, branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: dir, branch: 'x', isMain: false, loaded: true, sessions: [] }] }] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [p])
  const nodeOf = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
  projects.apply('p1', (d) => {
    d.workflows = [{
      id: 'w1', name: 'Slow', enabled: true, version: 1, inputs: [], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1,
      nodes: [
        nodeOf('t', 'trigger.manual'),
        nodeOf('sh', 'action.shell', { command: `echo $$ > "${pidFile}"; exec sleep 5`, timeoutMinutes: 5 }, { onError: 'route' }),
        nodeOf('end', 'logic.end'),
        nodeOf('oops', 'logic.end', { outcome: 'failed' })
      ],
      edges: [
        { id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'sh' } },
        { id: 'e2', from: { node: 'sh', port: 'next' }, to: { node: 'end' } },
        { id: 'e3', from: { node: 'sh', port: 'error' }, to: { node: 'oops' } }
      ]
    }]
  })
  const envOf = () => ({ now: Date.now, call: async () => null, startSession: () => 's', sessionStatus: () => undefined, parseTicket: (_p, t) => t, pullRequestUrl: (_p, _r, t) => t, shell: shellRunner() })
  const first = new WorkflowEngine({ projects, runs: new WorkflowRunStore(runsDir), env: envOf(), log: () => {} })
  const run = first.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId: 'wt1' }, inputs: {}, by: 'user' })
  const pid = await pidFrom(pidFile)
  first.stop()
  assert.equal(await goneWithin(pid), true)
  await new Promise((r) => setTimeout(r, 100))
  const stored = new WorkflowRunStore(runsDir).get('p1', run.id)
  assert.equal(stored.status, 'running')
  assert.deepEqual(stored.steps.map((s) => [s.nodeId, s.status]), [['t', 'succeeded'], ['sh', 'running']])

  const second = new WorkflowEngine({ projects, runs: new WorkflowRunStore(runsDir), env: envOf(), log: () => {} })
  second.recover()
  const after = await second.settled('p1', run.id)
  assert.equal(after.status, 'failed')
  assert.match(after.error, /the server stopped during this step/)
  assert.deepEqual(after.steps.map((s) => [s.nodeId, s.status]), [['t', 'succeeded'], ['sh', 'interrupted']], 'the error branch was not taken')
  second.stop()
})

test('shell: stdin reaches the command, and closes', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const r = await shellRunner()('cat; printf "|done"', tempDir(), 10_000, {}, undefined, 'the prompt\nline 2')
  assert.deepEqual([r.exitCode, r.stdout], [0, 'the prompt\nline 2|done'])
  const none = await shellRunner()('cat; printf "|done"', tempDir(), 10_000, {})
  assert.equal(none.stdout, '|done', 'no stdin: the command reads end of file at once')
})

test('loginCommand: POSIX runs the agent in the login shell, as sessions do; Windows runs the line as it is', () => {
  assert.equal(loginCommand("claude -p --tools ''", 'darwin', { SHELL: '/bin/zsh' }), `exec '/bin/zsh' '-ilc' 'set +m; claude -p --tools '\\'''\\'''`)
  assert.equal(loginCommand('claude -p', 'linux', {}), `exec '/bin/sh' '-ilc' 'set +m; claude -p'`)
  assert.equal(loginCommand('claude -p', 'win32', { SHELL: '/bin/zsh' }), 'claude -p')
})

/** A fake claude for decide: records its args, cwd and stdin, answers with a JSON envelope (or, for "FAIL", exits 2 with the reason as stderr's last line) */
function fakeClaude(dir) {
  const script = join(dir, 'fake-claude.sh')
  writeFileSync(script, `#!/bin/sh
printf '%s\\n' "$@" > '${dir}/args'
pwd -P > '${dir}/cwd'
cat > '${dir}/stdin'
if grep -q FAIL '${dir}/stdin'; then echo 'rc noise' >&2; echo 'boom' >&2; echo >&2; exit 2; fi
printf '{"type":"result","is_error":false,"result":"{\\\\"answer\\\\":\\\\"bug\\\\",\\\\"confidence\\\\":0.9,\\\\"reason\\\\":\\\\"r\\\\"}"}'
`, { mode: 0o755 })
  return script
}

function decideEnv({ dir, provider = null, enabled = () => true, settings = {} }) {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings, globalSessions: [], repositories: [] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const script = fakeClaude(dir)
  const agents = builtinAgents({ serverConfig: (id) => (id === 'claude' ? { command: script } : {}), enabled })
  const plugins = { decisionProvider: () => provider, ticketProviders: () => [], prProviders: () => [] }
  const store = { llmDefault: () => ({ provider: 'claude' }) }
  // The fake agent runs straight in sh: no login shell (the user's rc files) in a test
  return createWorkflowEnv({ projects, plugins, store, sessions: { agentRegistry: agents, agentFor: () => ({ provider: 'claude' }) } }, { shell: shellRunner(), agentCommand: (command) => command })
}

test('decide.status: Jev while a provider has a key; the agents with the hook that are on; the default agent when it has the hook', () => {
  const dir = tempDir()
  const keyed = { id: 'typesafe', available: () => true, ask: async () => ({}) }
  assert.deepEqual(decideEnv({ dir }).decide.status('p1'), { jev: false, agents: ['claude'], defaultAgent: 'claude' })
  assert.deepEqual(decideEnv({ dir, provider: keyed }).decide.status('p1').jev, true)
  assert.deepEqual(decideEnv({ dir, provider: { ...keyed, available: () => false } }).decide.status('p1').jev, false)
  // The project's default agent can't decide: none is the default (the step picks Claude)
  assert.deepEqual(decideEnv({ dir, settings: { llmDefault: { provider: 'codex' } } }).decide.status('p1'), { jev: false, agents: ['claude'], defaultAgent: null })
  // Claude's plugin off for the project: no agent can decide
  assert.deepEqual(decideEnv({ dir, enabled: (_p, plugin) => plugin !== 'claude' }).decide.status('p1'), { jev: false, agents: [], defaultAgent: null })
})

test('decide.jev: through the project\'s decision provider; none, or none with a key, throws', async () => {
  const dir = tempDir()
  const seen = []
  const provider = { id: 'typesafe', available: () => true, ask: async (req, signal) => { seen.push([req, signal]); return { answer: { choice: 'bug' }, usage: { inputTokens: 3, outputTokens: 1 } } } }
  const req = { state: { a: 1 }, question: { type: 'choice', instructions: 'Q', criteria: { bug: null } } }
  const ac = new AbortController()
  assert.deepEqual(await decideEnv({ dir, provider }).decide.jev('p1', req, ac.signal), { answer: { choice: 'bug' }, usage: { inputTokens: 3, outputTokens: 1 } })
  assert.deepEqual(seen, [[req, ac.signal]])
  await assert.rejects(decideEnv({ dir }).decide.jev('p1', req), /^Error: Jev needs a TypeSafe key \(Settings → Plugins → TypeSafe\)$/)
  await assert.rejects(decideEnv({ dir, provider: { ...provider, available: () => false } }).decide.jev('p1', req), /Jev needs a TypeSafe key/)
})

test('decide.agent: runs the hook\'s command with the prompt on stdin, in cwd, and returns the reply text', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  const work = tempDir()
  const text = await decideEnv({ dir }).decide.agent('p1', 'claude', 'Which is it?', work, undefined)
  assert.equal(text, '{"answer":"bug","confidence":0.9,"reason":"r"}')
  assert.equal(readFileSync(join(dir, 'stdin'), 'utf8'), 'Which is it?')
  assert.deepEqual(readFileSync(join(dir, 'args'), 'utf8').trim().split('\n'), ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config'])
  assert.equal(readFileSync(join(dir, 'cwd'), 'utf8').trim().split('/').at(-1), work.split('/').at(-1))
})

test('decide.agent: no cwd runs in a temp folder that is removed after', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  await decideEnv({ dir }).decide.agent('p1', 'claude', 'Q', null, undefined)
  const ran = readFileSync(join(dir, 'cwd'), 'utf8').trim()
  assert.match(ran.split('/').at(-1), /^trek-decide-/)
  assert.equal(existsSync(ran), false)
})

test('decide.agent: a failing agent, an agent without the hook, one turned off, and a stop throw', { skip: posixOnly('a POSIX sh, process groups and signals') }, async () => {
  const dir = tempDir()
  await assert.rejects(decideEnv({ dir }).decide.agent('p1', 'claude', 'FAIL', tempDir()), /^Error: Claude exited with 2: boom$/)
  await assert.rejects(decideEnv({ dir }).decide.agent('p1', 'codex', 'Q', tempDir()), /^Error: codex can't answer decisions$/)
  await assert.rejects(decideEnv({ dir }).decide.agent('p1', 'nope', 'Q', tempDir()), /^Error: nope can't answer decisions$/)
  await assert.rejects(decideEnv({ dir, enabled: (_p, plugin) => plugin !== 'claude' }).decide.agent('p1', 'claude', 'Q', tempDir()), /^Error: Claude is turned off for this project$/)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(decideEnv({ dir }).decide.agent('p1', 'claude', 'Q', tempDir(), ac.signal), /^Error: Claude was stopped$/)
})

test('loginCommand: POSIX-family shells run the agent with job control off; other shells as they are', () => {
  for (const sh of ['/bin/sh', '/usr/bin/dash', '/bin/ksh', '/bin/mksh']) assert.equal(loginCommand('claude -p', 'linux', { SHELL: sh }), `exec '${sh}' '-ilc' 'set +m; claude -p'`)
  for (const sh of ['/bin/csh', '/bin/tcsh', '/usr/bin/nu', '/opt/odd']) assert.equal(loginCommand('claude -p', 'linux', { SHELL: sh }), `exec '${sh}' '-ilc' 'claude -p'`)
  assert.equal(loginCommand('claude -p', 'darwin', { SHELL: '/bin/bash' }), `exec '/bin/bash' '-ilc' 'set +m; claude -p'`)
  assert.equal(loginCommand('claude -p', 'linux', { SHELL: '/usr/bin/zsh' }), `exec '/usr/bin/zsh' '-ilc' 'set +m; claude -p'`)
  assert.equal(loginCommand('claude -p', 'linux', { SHELL: '/usr/bin/fish' }), `exec '/usr/bin/fish' '-ilc' 'claude -p'`)
})

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code !== 'ESRCH'
  }
}

for (const loginShell of ['/bin/bash', '/bin/sh', '/bin/zsh']) test(`a stopped login-shell command leaves no child behind (${loginShell}: job control would put it in its own group)`, { skip: posixOnly('a POSIX sh, process groups and signals') || (existsSync(loginShell) ? false : `no ${loginShell}`) }, async () => {
  const dir = tempDir()
  const home = tempDir()
  const pidFile = join(dir, 'pid')
  // The child records its pid, then becomes `sleep 30`; `echo after` makes the command compound
  const inner = `/bin/sh -c 'echo $$ > ${pidFile}; exec sleep 30'; echo after`
  const run = shellRunner()
  // No abort: the compound command still runs to its end
  const quick = await run(loginCommand('/bin/sh -c "exit 0"; echo after', process.platform, { SHELL: loginShell }), dir, 10_000, { HOME: home }, undefined, 'prompt')
  assert.deepEqual([quick.exitCode, quick.stdout.trim().split('\n').at(-1)], [0, 'after'])
  let pid
  try {
    const ac = new AbortController()
    const p = run(loginCommand(inner, process.platform, { SHELL: loginShell }), dir, 20_000, { HOME: home }, ac.signal, 'prompt')
    const started = Date.now()
    while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') {
      if (Date.now() - started > 10_000) throw new Error('the child never started')
      await new Promise((r) => setTimeout(r, 50))
    }
    pid = Number(readFileSync(pidFile, 'utf8').trim())
    await new Promise((r) => setTimeout(r, 200))
    ac.abort()
    const r = await p
    assert.equal(r.stopped, true)
    const until = Date.now() + 2_000
    while (alive(pid) && Date.now() < until) await new Promise((res) => setTimeout(res, 50))
    assert.equal(alive(pid), false, `child ${pid} outlived the stop`)
  } finally {
    if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGKILL')
  }
})

test('call (2c-1): the hub answers first (a worker\'s call), home\'s dispatch otherwise; worktree.create on home says server home', async () => {
  const seen = []
  const route = (method, params) => {
    seen.push(['route', method, params.projectId])
    return params.sessionId === 'ks' ? Promise.resolve({ ok: true, result: { onWorker: true } }) : undefined
  }
  const dispatch = (method) => { seen.push(['dispatch', method]); return { ok: true, result: method === 'worktree.create' ? { worktreeId: 'wt9' } : null } }
  const env = createWorkflowEnv(fakes().ctx, { dispatch, route })
  assert.deepEqual(await env.call('p1', 'session.close', { sessionId: 'ks' }, 'r'), { onWorker: true })
  assert.deepEqual(await env.call('p1', 'session.close', { sessionId: 's1' }, 'r'), null)
  assert.deepEqual(await env.call('p1', 'worktree.create', { repoId: 'r1', branch: 'b', createBranch: true, server: 'home' }, 'r'), { worktreeId: 'wt9', server: 'home' }, 'homeCreateAnswer: a create naming a server says where it landed')
  assert.deepEqual(seen.slice(0, 3), [['route', 'session.close', 'p1'], ['route', 'session.close', 'p1'], ['dispatch', 'session.close']])
})

test('startSession (2c-1): on a worker row it is session.start through the hub, with no context and no home history', async () => {
  const { ctx, starts, records } = fakes()
  const view = (id) => ({ ...ctx.projects.require(id), repositories: [{ ...project.repositories[0], worktrees: [...project.repositories[0].worktrees, { id: 'kw', name: 'k', path: '/mac/k', branch: 'feat/mac', isMain: false, loaded: true, sessions: [{ id: 'ks', status: 'working', ptyId: 'w1:p9' }], server: { id: 'wk1', name: 'mac-mini' } }] }] })
  const routed = []
  const route = (method, params) => { routed.push([method, params]); return Promise.resolve({ ok: true, result: { sessionId: 'ks', ptyId: 'w1:p9' } }) }
  const env = createWorkflowEnv(ctx, { route, view })
  const context = { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'a' }
  const started = await env.startSession({ projectId: 'p1', worktreeId: 'kw', title: 'Ship · a', prompt: 'do it', llm: { provider: 'claude' }, context, reason: 'r' })
  assert.deepEqual(started, { sessionId: 'ks', server: { id: 'wk1', name: 'mac-mini' } })
  assert.deepEqual(routed, [['session.start', { projectId: 'p1', worktreeId: 'kw', title: 'Ship · a', initialMessage: 'do it', llm: { provider: 'claude' }, cols: 120, rows: 32 }]])
  assert.deepEqual([starts.length, records.length], [0, 0])
  assert.deepEqual(env.sessionStatus('p1', 'ks'), { status: 'working', running: true, decision: false }, 'sessionStatus reads the view')
})

test('startSession (2c-1): a worker answer without a string sessionId throws INTERNAL', async () => {
  const { ctx } = fakes()
  const view = (id) => ({ ...ctx.projects.require(id), repositories: [{ ...project.repositories[0], worktrees: [{ id: 'kw', name: 'k', path: '/k', branch: 'b', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] }] })
  for (const result of [{ ptyId: 'w1:p9' }, { sessionId: 7 }, null]) {
    const env = createWorkflowEnv(ctx, { route: () => Promise.resolve({ ok: true, result }), view })
    await assert.rejects(env.startSession({ projectId: 'p1', worktreeId: 'kw', context: { kind: 'workflow', workflowId: 'w', runId: 'r', nodeId: 'n' }, reason: 'r' }),
      (err) => err.code === 'INTERNAL' && err.message === 'the worker did not answer with a session id', JSON.stringify(result))
  }
})

test('startSession (2c-1): a refusal from the worker throws its code (an offline worker: NOT_CONNECTED)', async () => {
  const { ctx } = fakes()
  const view = (id) => ({ ...ctx.projects.require(id), repositories: [{ ...project.repositories[0], worktrees: [{ id: 'kw', name: 'k', path: '/k', branch: 'b', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' }, serverOffline: true }] }] })
  const route = () => ({ ok: false, error: { code: 'NOT_CONNECTED', message: 'worker mac-mini is not connected' } })
  const env = createWorkflowEnv(ctx, { route, view })
  await assert.rejects(env.startSession({ projectId: 'p1', worktreeId: 'kw', context: { kind: 'workflow', workflowId: 'w', runId: 'r', nodeId: 'n' }, reason: 'r' }), (err) => err.code === 'NOT_CONNECTED' && /mac-mini/.test(err.message))
})

const onMac = { projectId: 'p1', worktreeId: 'kw', workerName: 'mac-mini', command: 'pwd', timeoutMs: 60_000, env: { TREK_WF_1: 'x' } }

test('2c-2a: workerShell sends worktree.exec through route with a fresh callId; an abort sends execCancel for it', async () => {
  const sent = []
  let answer
  const route = (method, params) => {
    sent.push([method, params])
    if (method === 'worktree.execCancel') return Promise.resolve({ ok: true, result: null })
    return new Promise((resolve) => { answer = resolve })
  }
  const env = createWorkflowEnv(fakes().ctx, { route })
  const controller = new AbortController()
  const running = env.workerShell({ ...onMac, signal: controller.signal })
  const [method, params] = sent[0]
  assert.equal(method, 'worktree.exec')
  assert.match(params.callId, /^[0-9a-f-]{36}$/)
  assert.deepEqual({ ...params, callId: 'id' }, { projectId: 'p1', worktreeId: 'kw', command: 'pwd', env: { TREK_WF_1: 'x' }, timeoutMs: 60_000, callId: 'id' })
  controller.abort()
  assert.deepEqual(sent[1], ['worktree.execCancel', { projectId: 'p1', worktreeId: 'kw', callId: params.callId }])
  answer({ ok: true, result: { exitCode: 130, stdout: '', stderr: '', timedOut: false, stopped: true } })
  assert.deepEqual(await running, { exitCode: 130, stdout: '', stderr: '', timedOut: false, stopped: true })
  const again = createWorkflowEnv(fakes().ctx, { route })
  void again.workerShell(onMac)
  assert.notEqual(sent.at(-1)[1].callId, params.callId, 'each call has its own id')
})

test('2c-2a: workerShell: NOT_CONNECTED says the worker went offline; other refusals keep their code; a stop before it starts sends nothing', async () => {
  const answering = (outcome) => createWorkflowEnv(fakes().ctx, { route: () => Promise.resolve(outcome) })
  await assert.rejects(answering({ ok: false, error: { code: 'NOT_CONNECTED', message: 'the connection closed' } }).workerShell(onMac),
    (err) => err.code === 'NOT_CONNECTED' && err.message === 'mac-mini went offline while the command ran')
  await assert.rejects(answering({ ok: false, error: { code: 'BAD_REQUEST', message: 'mac-mini needs an update to run commands' } }).workerShell(onMac),
    (err) => err.code === 'BAD_REQUEST' && err.message === 'mac-mini needs an update to run commands')
  const ok = await answering({ ok: true, result: { exitCode: 0, stdout: 'hi', stderr: '', timedOut: false, stopped: false } }).workerShell(onMac)
  assert.deepEqual(ok, { exitCode: 0, stdout: 'hi', stderr: '', timedOut: false })
  let called = false
  const stopped = createWorkflowEnv(fakes().ctx, { route: () => { called = true } })
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await stopped.workerShell({ ...onMac, signal: controller.signal }), { exitCode: 130, stdout: '', stderr: 'stopped before it started', timedOut: false, stopped: true })
  assert.equal(called, false)
})

test("2c-2a: workerShell: home's own wait timing out also sends execCancel for the call, and the step fails TIMEOUT", async () => {
  const sent = []
  const route = (method, params) => {
    sent.push([method, params])
    if (method === 'worktree.execCancel') return Promise.reject(new Error('ignored'))
    return Promise.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'request timed out' } })
  }
  const env = createWorkflowEnv(fakes().ctx, { route })
  await assert.rejects(env.workerShell(onMac), (err) => err.code === 'TIMEOUT')
  assert.deepEqual(sent.map(([m]) => m), ['worktree.exec', 'worktree.execCancel'])
  assert.deepEqual(sent[1][1], { projectId: 'p1', worktreeId: 'kw', callId: sent[0][1].callId })
})

// ---- 2c-2b: Promote and Return on a worker's main checkout ----

const MAC_ROW = { name: 'k', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }
/** The combined view: home's rows plus the worker's main checkout `kmain`, its row `kw` and (after a return) `kn` */
const macView = (ctx, extra = []) => (id) => ({
  ...ctx.projects.require(id),
  repositories: [{
    ...project.repositories[0],
    worktrees: [...project.repositories[0].worktrees,
      { ...MAC_ROW, id: 'kmain', path: '/mac/app', branch: 'main', isMain: true },
      { ...MAC_ROW, id: 'kw', path: '/mac/app-feat', branch: 'feat/mac' }, ...extra]
  }]
})

test("2c-2b: primaryFree on a worker asks worktree.primaryFree through route; a refusal or no hub is 'not free'", async () => {
  const { ctx } = fakes()
  const sent = []
  const env = createWorkflowEnv(ctx, { route: (method, params) => { sent.push([method, params]); return Promise.resolve({ ok: true, result: { free: true } }) } })
  assert.equal(await env.primaryFree('p1', 'r1', 'wk1'), true)
  assert.deepEqual(sent, [['worktree.primaryFree', { projectId: 'p1', repoId: 'r1', server: 'wk1' }]])
  const refused = createWorkflowEnv(ctx, { route: () => Promise.resolve({ ok: false, error: { code: 'NOT_CONNECTED', message: 'x' } }) })
  assert.equal(await refused.primaryFree('p1', 'r1', 'wk1'), false)
  const rejected = createWorkflowEnv(ctx, { route: () => Promise.reject(new Error('boom')) })
  assert.equal(await rejected.primaryFree('p1', 'r1', 'wk1'), false, 'a rejection is not free, never a throw')
  assert.equal(await createWorkflowEnv(ctx).primaryFree('p1', 'r1', 'wk1'), false, 'no hub: home cannot tell')
  const thrown = createWorkflowEnv(ctx, { route: () => { throw new Error('sync boom') } })
  assert.equal(await thrown.primaryFree('p1', 'r1', 'wk1'), false, 'a route that throws at once is not free, never a throw')
})

test("2c-2b: promote on a worker row is worktree.promote {strict, teardown: 'default'} through route; the branch is the row's", async () => {
  const { ctx } = fakes()
  const sent = []
  const route = (method, params) => { sent.push([method, params]); return Promise.resolve({ ok: true, result: { worktreeId: 'kmain', moved: ['ks'], notes: ['n'], ignoredCount: 2 } }) }
  const env = createWorkflowEnv(ctx, { route, view: macView(ctx) })
  assert.deepEqual(await env.promote('p1', 'kw', 'r'), { mainWorktreeId: 'kmain', branch: 'feat/mac', moved: ['ks'], notes: ['n'], ignoredCount: 2 })
  assert.deepEqual(sent, [['worktree.promote', { projectId: 'p1', worktreeId: 'kw', strict: true, teardown: 'default' }]])
  const refused = createWorkflowEnv(ctx, { route: () => Promise.resolve({ ok: false, error: { code: 'CONFLICT', message: 'not on main' } }), view: macView(ctx) })
  await assert.rejects(refused.promote('p1', 'kw', 'r'), (err) => err.code === 'CONFLICT' && /not on main/.test(err.message))
})

test('2c-2b: demote on a worker is worktree.demote {server, expectBranch, carry} through route; the new path from the view', async () => {
  const { ctx } = fakes()
  const sent = []
  const route = (method, params) => { sent.push([method, params]); return Promise.resolve({ ok: true, result: { worktreeId: 'kn', moved: ['ks'], notes: [] } }) }
  const env = createWorkflowEnv(ctx, { route, view: macView(ctx, [{ ...MAC_ROW, id: 'kn', path: '/mac/app-feat-2', branch: 'feat/mac' }]) })
  const out = await env.demote('p1', 'r1', 'feat/mac', 'r', undefined, { runId: 'run1', moved: ['ks'], started: ['k2'] }, { id: 'wk1', name: 'mac-mini' })
  assert.deepEqual(out, { worktreeId: 'kn', path: '/mac/app-feat-2', moved: ['ks'], notes: [] })
  assert.deepEqual(sent, [['worktree.demote', { projectId: 'p1', repoId: 'r1', server: 'wk1', expectBranch: 'feat/mac', carry: ['ks', 'k2'] }]])
  const moved = createWorkflowEnv(ctx, { route: () => Promise.resolve({ ok: false, error: { code: 'CONFLICT', message: 'moved', details: { reason: 'primaryMoved' } } }), view: macView(ctx) })
  await assert.rejects(moved.demote('p1', 'r1', 'feat/mac', 'r', undefined, undefined, { id: 'wk1', name: 'mac-mini' }), (err) => err.details?.reason === 'primaryMoved')
})
