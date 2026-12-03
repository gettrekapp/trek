// scripts/serverWorkflowEnv.test.mjs — the real WorkflowEnv (server/src/workflows/env.ts): shell commands
// through a real /bin/sh (fixed, harmless commands only, in a temp dir), and v2 calls, sessions,
// tickets and pull request links against fakes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_SHELL_OUTPUT } from '../src/shared/model/workflows.ts'
import { createWorkflowEnv, shellRunner } from '../server/src/workflows/env.ts'

const posix = process.platform !== 'win32'
const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfenv-')); dirs.push(d); return d }

test('shell: exit code, stdout and stderr, run in cwd', { skip: !posix }, async () => {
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

test('shell: env values are added to the inherited environment, never replace it', { skip: !posix }, async () => {
  const run = shellRunner()
  const r = await run('printf "%s|%s" "$TREK_WF_0" "${PATH:+set}"', tempDir(), 10_000, { TREK_WF_0: 'a value; $(not run)' })
  assert.equal(r.stdout, 'a value; $(not run)|set')
  assert.equal(r.exitCode, 0)
})

test('shell: stdout and stderr each stop at MAX_SHELL_OUTPUT, and the command still finishes', { skip: !posix }, async () => {
  const run = shellRunner()
  const r = await run('head -c 200000 /dev/zero | tr "\\0" a; head -c 200000 /dev/zero | tr "\\0" b >&2; printf done >&2; exit 4', tempDir(), 10_000, {})
  assert.equal(r.stdout.length, MAX_SHELL_OUTPUT)
  assert.equal(r.stderr.length, MAX_SHELL_OUTPUT)
  assert.match(r.stdout, /^a+$/)
  assert.equal(r.exitCode, 4, 'not blocked on a full pipe')
})

test('shell: a timeout kills the command and says so', { skip: !posix }, async () => {
  const run = shellRunner()
  const started = Date.now()
  const r = await run('printf before; sleep 2; printf after', tempDir(), 300, {})
  assert.equal(r.timedOut, true)
  assert.equal(r.stdout, 'before')
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`)
  assert.notEqual(r.exitCode, 0)
})

test("shell: a timeout ends what the command started too (its process group)", { skip: !posix }, async () => {
  const r = await shellRunner()('sleep 2 & echo $!; wait', tempDir(), 300, {})
  assert.equal(r.timedOut, true)
  const pid = Number(r.stdout.trim())
  assert.ok(pid > 1, r.stdout)
  // Signal 0 only asks whether it is still there (a moment for init to reap it)
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(alive(), false, 'the background sleep was killed with its group')
})

test('shell: a cwd that does not exist fails the command, not the server', { skip: !posix }, async () => {
  const r = await shellRunner()('echo hi', join(tempDir(), 'gone'), 10_000, {})
  assert.notEqual(r.exitCode, 0)
  assert.equal(r.timedOut, false)
  assert.ok(r.stderr.length > 0)
})

// ---- the rest of the env, against fakes ----

const project = {
  id: 'p1', name: 'Demo', settings: {},
  globalSessions: [{ id: 'g1', status: 'working', queue: [] }],
  repositories: [{
    id: 'r1', name: 'app', path: '/repo',
    branchData: { other: { pr: 'https://github.com/o/r/pull/1' } },
    worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [{ id: 's1', status: 'done', queue: [] }] }]
  }]
}

function fakes({ ticketProviders = [], prProviders = [] } = {}) {
  const starts = []
  const records = []
  const ctx = {
    projects: { require: (id) => { if (id !== 'p1') throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' }); return project } },
    sessions: { start: (p, options) => { starts.push([p, options]); return { sessionId: 'new1', ptyId: 'pty1' } } },
    plugins: { ticketProviders: () => ticketProviders, prProviders: () => prProviders },
    history: { record: (projectId, event) => records.push([projectId, event]) },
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
  const { ctx, starts } = fakes()
  const env = createWorkflowEnv(ctx)
  const context = { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'a' }
  assert.equal(env.startSession({ projectId: 'p1', worktreeId: 'wt1', title: 'Ship · a', prompt: 'do it', llm: { provider: 'claude' }, context }), 'new1')
  assert.equal(env.startSession({ projectId: 'p1', worktreeId: null, title: 'T', prompt: 'p', context }), 'new1')
  assert.deepEqual(starts[0], [{ projectId: 'p1', worktreeId: 'wt1', title: 'Ship · a', initialMessage: 'do it', llm: { provider: 'claude' }, cols: 120, rows: 32 }, { context }])
  assert.deepEqual(starts[1][0], { projectId: 'p1', worktreeId: null, title: 'T', initialMessage: 'p', cols: 120, rows: 32 })
  assert.equal(env.sessionStatus('p1', 'g1'), 'working')
  assert.equal(env.sessionStatus('p1', 's1'), 'done')
  assert.equal(env.sessionStatus('p1', 'gone'), undefined)
  assert.equal(env.sessionStatus('nope', 's1'), undefined)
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
