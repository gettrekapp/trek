// scripts/workerExec.test.mjs — 2c-2a: worktree.exec / worktree.execCancel on a worker (Run command for home's run)
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realPath } from '../src/host/pathContainment.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { WorktreeExecs } from '../server/src/workers/exec.ts'
import { EXEC_MAX_MS } from '../server/src/workers/forward.ts'
import { posixOnly } from './testPlatform.mjs'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = realPath(mkdtempSync(join(tmpdir(), 'trek-wexec-'))); dirs.push(d); return d }
const POSIX = { skip: posixOnly('a POSIX sh, process groups and signals') }

const LINK = 'worker-Home-0123abcd'
/** A worker server's dispatch context: one hidden worker project `wp` whose worktree `kw` is a temp folder */
function setup({ tokenName = LINK, caller = 'conn-1', workerOf = { serverId: 'S', projectId: 'HP' } } = {}) {
  const dir = tempDir()
  const hub = new TopicHub()
  const project = {
    id: 'wp', name: 'P · worker', settings: {}, globalSessions: [], ...(workerOf ? { workerOf } : {}),
    repositories: [{ id: 'wr', name: 'app', path: '/w/app', branchData: {}, worktrees: [
      { id: 'kw', name: 'feat', path: dir, branch: 'feat', isMain: false, loaded: true, sessions: [] },
      { id: 'gone', name: 'gone', path: join(dir, 'nope'), branch: 'gone', isMain: false, loaded: false, missing: true, sessions: [] }
    ] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const execs = new WorktreeExecs()
  const store = { config: { tokens: [{ name: LINK, hash: 'h', createdAt: 'x', homeLink: true }, { name: 'laptop', hash: 'h2', createdAt: 'x' }] } }
  const ctx = { store, projects, execs, caller, ...(tokenName ? { tokenName } : {}) }
  const exec = (p, over = {}) => dispatchV2('worktree.exec', { projectId: 'wp', worktreeId: 'kw', env: {}, timeoutMs: 10_000, callId: 'c1', ...p }, { ...ctx, ...over })
  const cancel = (p, over = {}) => dispatchV2('worktree.execCancel', { projectId: 'wp', worktreeId: 'kw', callId: 'c1', ...p }, { ...ctx, ...over })
  return { dir, ctx, execs, exec, cancel }
}

test('worktree.exec: output, exit code, cwd and TREK_WF values; no TREK session variables', POSIX, async () => {
  const s = setup()
  process.env.TREK_TERMINAL_ID = 'home-term'
  try {
    const out = await s.exec({ command: 'pwd -P; printf "%s|%s" "$TREK_WF_1" "${TREK_TERMINAL_ID:-none}"; printf e >&2; exit 3', env: { TREK_WF_1: 'feat/mac' } })
    assert.deepEqual(out, { ok: true, result: { exitCode: 3, stdout: `${s.dir}\nfeat/mac|none`, stderr: 'e', timedOut: false, stopped: false } })
  } finally {
    delete process.env.TREK_TERMINAL_ID
  }
})

test('worktree.exec: stdin is written then closed; a timeout says so', POSIX, async () => {
  const s = setup()
  assert.equal((await s.exec({ command: 'cat', stdin: 'from home' })).result.stdout, 'from home')
  const slow = await s.exec({ command: 'printf a; sleep 5', timeoutMs: 300, callId: 'c2' })
  assert.deepEqual([slow.result.timedOut, slow.result.stdout, slow.result.exitCode !== 0], [true, 'a', true])
  assert.equal(s.execs.size(), 0, 'finished calls are forgotten')
})

test('worktree.execCancel stops the call (stopped, 130); an unknown or finished call is ignored; another connection can\'t', POSIX, async () => {
  const s = setup()
  const running = s.exec({ command: 'sleep 5' })
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual(await s.cancel({}, { caller: 'conn-2' }), { ok: true, result: null }, "another connection's cancel is ignored")
  assert.equal(s.execs.size(), 1)
  assert.deepEqual(await s.cancel({}), { ok: true, result: null })
  const out = await running
  assert.deepEqual([out.result.stopped, out.result.exitCode !== 0], [true, true])
  assert.deepEqual(await s.cancel({ callId: 'never' }), { ok: true, result: null })
})

test("a connection's calls stop when it closes (drop), and every call at shutdown (stopAll)", POSIX, async () => {
  const s = setup()
  const a = s.exec({ command: 'sleep 5', callId: 'a' })
  const b = s.exec({ command: 'sleep 5', callId: 'b' }, { caller: 'conn-2' })
  await new Promise((r) => setTimeout(r, 200))
  s.execs.drop('conn-1')
  assert.equal((await a).result.stopped, true)
  assert.equal(s.execs.size(), 1, "conn-2's call is still running")
  s.execs.stopAll()
  assert.equal((await b).result.stopped, true)
})

test('worktree.exec: only the home link token (UNAUTHORIZED otherwise, before anything runs)', async () => {
  // null: no token at all (a default parameter would replace undefined)
  for (const tokenName of ['laptop', null]) {
    const s = setup({ tokenName })
    const out = await s.exec({ command: 'touch ran' })
    assert.deepEqual(out, { ok: false, error: { code: 'UNAUTHORIZED', message: 'only the home server this worker is attached to can run commands here' } }, String(tokenName))
    assert.equal((await s.cancel({})).error.code, 'UNAUTHORIZED')
  }
})

test('worktree.exec: bad params are BAD_REQUEST; a running callId is CONFLICT; a non-worker project or missing worktree is refused', POSIX, async () => {
  const s = setup()
  const bad = async (p) => (await s.exec(p)).error
  assert.equal((await bad({ command: '' })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'x'.repeat(64 * 1024 + 1) })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'true', env: { PATH: '/x' } })).message, 'env may only hold TREK_WF_<n> values: PATH is not one')
  assert.equal((await bad({ command: 'true', env: { TREK_WF_1: 7 } })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'true', timeoutMs: 0 })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'true', timeoutMs: EXEC_MAX_MS + 1 })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'true', callId: '' })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'true', worktreeId: 'gone' })).code, 'BAD_REQUEST')
  assert.equal((await bad({ command: 'true', worktreeId: 'nope' })).code, 'NOT_FOUND')
  const first = s.exec({ command: 'sleep 1', callId: 'dup' })
  assert.equal((await bad({ command: 'true', callId: 'dup' })).code, 'CONFLICT')
  await first
  const home = setup({ workerOf: null })
  assert.equal((await home.exec({ command: 'true' })).error.code, 'NOT_FOUND', "a home project's worktree: not a worker project")
})
