// scripts/shellPlugin.test.mjs — the shell plugin's server half (shell terminals): its title rule, which shell it
// runs, terminals.json, and its handlers over a fake host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nextTitle } from '../plugins/shell/shared/terminals.ts'
import { shellCommand } from '../plugins/shell/server/command.ts'
import { openShellStore } from '../plugins/shell/server/store.ts'
import { createShellServer } from '../plugins/shell/server/index.ts'
import { removeDir } from './testPlatform.mjs'

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-shell-'))
  t.after(() => removeDir(dir))
  return dir
}

test('the store: skips saved entries without string ids', (t) => {
  const file = join(tempDir(t), 'terminals.json')
  const good = { id: 't1', projectId: 'p', worktreeId: null, title: 'Terminal', status: 'stopped', createdAt: 1 }
  writeFileSync(file, JSON.stringify({ version: 1, terminals: [null, 7, 'x', { id: 2, projectId: 'p' }, { id: 't0' }, good] }))
  assert.deepEqual(openShellStore(file, () => {}).list('p').map((x) => x.id), ['t1'])
  writeFileSync(file, JSON.stringify({ version: 1, terminals: { t1: good } }))
  assert.deepEqual(openShellStore(file, () => {}).list('p'), [])
})

test('the store: terminals.json is the owner\'s only (0600)', { skip: process.platform === 'win32' && 'POSIX modes' }, (t) => {
  const file = join(tempDir(t), 'terminals.json')
  openShellStore(file, () => {}).put({ id: 't1', projectId: 'p', worktreeId: null, title: 'Terminal', status: 'stopped', createdAt: 1 })
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('nextTitle', () => {
  assert.equal(nextTitle([]), 'Terminal')
  assert.equal(nextTitle(['Terminal']), 'Terminal 2')
  assert.equal(nextTitle(['Terminal', 'Terminal 2', 'Terminal 4']), 'Terminal 3')
})

test('shellCommand: POSIX $SHELL as an interactive login shell, /bin/sh without one; an override wins', () => {
  const none = () => false
  assert.deepEqual(shellCommand('darwin', { SHELL: '/bin/zsh' }, '', none), { file: '/bin/zsh', args: ['-il'] })
  assert.deepEqual(shellCommand('linux', {}, undefined, none), { file: '/bin/sh', args: ['-il'] })
  assert.deepEqual(shellCommand('linux', { SHELL: '/bin/bash' }, '  /usr/bin/fish ', none), { file: '/usr/bin/fish', args: ['-il'] })
})

test('shellCommand: Windows pwsh on PATH, else powershell.exe; an override runs with no args', () => {
  const env = { Path: 'C:\\a;C:\\pwsh' }
  const isFile = (p) => p === 'C:\\pwsh\\pwsh.exe'
  assert.deepEqual(shellCommand('win32', env, '', isFile), { file: 'C:\\pwsh\\pwsh.exe', args: ['-NoLogo'] })
  assert.deepEqual(shellCommand('win32', env, '', () => false), { file: 'powershell.exe', args: ['-NoLogo'] })
  assert.deepEqual(shellCommand('win32', env, 'cmd.exe', isFile), { file: 'cmd.exe', args: [] })
})

test('the store: saves atomically, loads running as stopped without a ptyId, survives a bad file', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'terminals.json')
  const a = openShellStore(file, () => {})
  a.put({ id: 't1', projectId: 'p', worktreeId: null, title: 'Terminal', status: 'running', ptyId: 'pty1', createdAt: 1 })
  a.put({ id: 't2', projectId: 'p', worktreeId: 'w', title: 'Terminal', status: 'exited', exitCode: 2, createdAt: 2 })
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.version, 1)
  assert.equal(saved.terminals[0].ptyId, undefined, 'a ptyId is never saved')
  const b = openShellStore(file, () => {})
  assert.deepEqual(b.list('p').map((x) => [x.id, x.status, x.ptyId]), [['t1', 'stopped', undefined], ['t2', 'exited', undefined]])
  b.remove('t1')
  assert.deepEqual(openShellStore(file, () => {}).list('p').map((x) => x.id), ['t2'])
  writeFileSync(file, '{nope')
  const warnings = []
  assert.deepEqual(openShellStore(file, (m) => warnings.push(m)).list('p'), [])
  assert.equal(warnings.length, 1)
})

/** A fake ServerPluginHost: one project 'p' with worktree 'w'; ptys recorded; activity driven by the test */
function fakeHost(t, { enabled = true, settings = {}, endAtSpawn, onSpawn } = {}) {
  const dir = tempDir(t)
  const emitted = []
  const ptys = new Map()
  let n = 0
  let activity = () => {}
  const host = {
    id: 'shell',
    enabled,
    dataFile: (name) => join(dir, name),
    isEnabled: () => host.enabled,
    emit: (projectId, event, data) => { emitted.push([projectId, event, data]); return 1 },
    onActivity: (l) => { activity = l; return () => {} },
    projectSettings: () => settings,
    worktree: (projectId, id) => { if (id !== 'w') throw Object.assign(new Error('no'), { code: 'NOT_FOUND' }); return { id: 'w' } },
    log: { info: () => {}, warn: () => {} },
    terminals: {
      spawn: (projectId, start, onEnd) => {
        const id = `pty${++n}`
        ptys.set(id, { start, onEnd, killed: false })
        if (endAtSpawn) onEnd(endAtSpawn)
        onSpawn?.()
        return id
      },
      kill: (id) => { const p = ptys.get(id); if (!p || p.killed) return; p.killed = true; p.onEnd({ killed: true }) },
      has: (id) => ptys.has(id) && !ptys.get(id).killed
    }
  }
  const server = createShellServer(host, { platform: 'linux', env: { SHELL: '/bin/zsh' }, isFile: () => false, now: () => 1000, newId: () => `t${++n}` })
  return { host, server, emitted, ptys, dir, fireActivity: (e) => activity(e), call: (name, params, projectId = 'p') => server.handlers[name]({ projectId, ...params }, { projectId, caller: 'c1' }) }
}

test('open: a worktree terminal runs $SHELL -il, is listed running with its ptyId, and says changed', (t) => {
  const s = fakeHost(t)
  const opened = s.call('open', { worktreeId: 'w', cols: 100, rows: 40 })
  assert.equal(opened.title, 'Terminal')
  assert.equal(opened.status, 'running')
  assert.equal(opened.worktreeId, 'w')
  const pty = s.ptys.get(opened.ptyId)
  assert.deepEqual(pty.start, { worktreeId: 'w', file: '/bin/zsh', args: ['-il'], cols: 100, rows: 40 })
  assert.deepEqual(s.call('list', {}).terminals.map((x) => x.title), ['Terminal'])
  assert.deepEqual(s.emitted.at(-1), ['p', 'changed', { projectId: 'p' }])
  assert.equal(s.call('open', { worktreeId: 'w' }).title, 'Terminal 2')
  assert.equal(s.call('open', { worktreeId: null }).title, 'Terminal', 'Global titles are counted apart')
})

test('the shellPath setting picks the shell', (t) => {
  const s = fakeHost(t, { settings: { shellPath: '/usr/bin/fish' } })
  const opened = s.call('open', { worktreeId: null })
  assert.equal(s.ptys.get(opened.ptyId).start.file, '/usr/bin/fish')
})

test('off in the project: every handler is BAD_REQUEST', (t) => {
  const s = fakeHost(t, { enabled: false })
  for (const [name, params] of [['list', {}], ['open', { worktreeId: null }], ['start', { id: 'x' }], ['close', { id: 'x' }], ['rename', { id: 'x', title: 'y' }]]) {
    assert.throws(() => s.call(name, params), (e) => e.code === 'BAD_REQUEST', name)
  }
})

test('bad params: unknown worktree NOT_FOUND, unknown id NOT_FOUND, bad title BAD_REQUEST', (t) => {
  const s = fakeHost(t)
  assert.throws(() => s.call('open', { worktreeId: 'nope' }), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => s.call('close', { id: 'nope' }), (e) => e.code === 'NOT_FOUND')
  const { id } = s.call('open', { worktreeId: null })
  assert.throws(() => s.call('rename', { id, title: '   ' }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.call('rename', { id, title: 'x'.repeat(101) }), (e) => e.code === 'BAD_REQUEST')
})

test('rename trims; close kills the pty and drops the record', (t) => {
  const s = fakeHost(t)
  const { id, ptyId } = s.call('open', { worktreeId: 'w' })
  assert.equal(s.call('rename', { id, title: '  build  ' }).title, 'build')
  s.call('close', { id })
  assert.equal(s.ptys.get(ptyId).killed, true)
  assert.deepEqual(s.call('list', {}).terminals, [])
})

test('an exit marks it exited with the code; a kill marks it stopped; start brings either back', (t) => {
  const s = fakeHost(t)
  const a = s.call('open', { worktreeId: 'w' })
  s.ptys.get(a.ptyId).onEnd({ exitCode: 2 })
  assert.deepEqual(pick(s.call('list', {}).terminals[0]), { status: 'exited', exitCode: 2, ptyId: undefined })
  const again = s.call('start', { id: a.id, cols: 90, rows: 20 })
  assert.equal(again.status, 'running')
  assert.notEqual(again.ptyId, a.ptyId)
  s.host.terminals.kill(again.ptyId)
  assert.deepEqual(pick(s.call('list', {}).terminals[0]), { status: 'stopped', exitCode: undefined, ptyId: undefined })
  // start on a running one returns it unchanged
  const running = s.call('start', { id: a.id })
  assert.equal(s.call('start', { id: a.id }).ptyId, running.ptyId)
})

test('a removed worktree takes its terminals (pty killed) with it; another project\'s same worktree id untouched', (t) => {
  const s = fakeHost(t)
  const w = s.call('open', { worktreeId: 'w' })
  const g = s.call('open', { worktreeId: null })
  const other = s.call('open', { worktreeId: 'w' }, 'q')
  s.fireActivity({ kind: 'worktree.removed', projectId: 'p', worktreeId: 'w', repoId: 'r', branch: 'x', at: 1, merged: false })
  assert.equal(s.ptys.get(w.ptyId).killed, true)
  assert.deepEqual(s.call('list', {}).terminals.map((x) => x.id), [g.id])
  assert.equal(s.ptys.get(other.ptyId).killed, false)
  assert.deepEqual(s.call('list', {}, 'q').terminals.map((x) => [x.id, x.status]), [[other.id, 'running']])
})

test('at most MAX_TERMINALS per project', (t) => {
  const s = fakeHost(t)
  for (let i = 0; i < 50; i++) s.call('open', { worktreeId: null })
  assert.throws(() => s.call('open', { worktreeId: null }), (e) => e.code === 'BAD_REQUEST')
})

test('a shell that ends before spawn returns is recorded on its own pty, not lost', (t) => {
  const s = fakeHost(t, { endAtSpawn: { exitCode: 127 } })
  const opened = s.call('open', { worktreeId: 'w' })
  assert.deepEqual(pick(opened), { status: 'exited', exitCode: 127, ptyId: undefined })
  assert.deepEqual(pick(s.call('list', {}).terminals[0]), { status: 'exited', exitCode: 127, ptyId: undefined })
  assert.equal(s.emitted.filter(([, event]) => event === 'changed').length, 1, 'one changed for the call')
})

test('open checks cols and rows before it records anything', (t) => {
  const s = fakeHost(t)
  assert.throws(() => s.call('open', { worktreeId: null, cols: 0 }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.call('open', { worktreeId: null, rows: 1.5 }), (e) => e.code === 'BAD_REQUEST')
  assert.deepEqual(s.call('list', {}).terminals, [])
  assert.equal(s.ptys.size, 0)
})

test('a save that fails after the spawn kills the pty and keeps no record', { skip: process.platform === 'win32' && 'renaming over a directory retries for seconds there' }, (t) => {
  const at = {}
  // terminals.json turned into a non-empty directory once the pty is up: the save that names the pty fails
  const s = fakeHost(t, {
    onSpawn: () => {
      const file = join(at.dir, 'terminals.json')
      rmSync(file, { force: true })
      mkdirSync(file)
      writeFileSync(join(file, 'x'), '')
    }
  })
  at.dir = s.dir
  assert.throws(() => s.call('open', { worktreeId: 'w' }))
  assert.equal(s.ptys.size, 1)
  assert.equal([...s.ptys.values()][0].killed, true)
  assert.equal(s.call('list', {}).terminals.find((x) => x.status === 'running'), undefined, 'no running record names a dead pty')
})

test("an old pty's late end leaves the terminal's new pty alone", (t) => {
  const s = fakeHost(t)
  const a = s.call('open', { worktreeId: 'w' })
  const old = s.ptys.get(a.ptyId)
  old.onEnd({ killed: true })
  const again = s.call('start', { id: a.id })
  old.onEnd({ exitCode: 1 })
  assert.deepEqual(pick(s.call('list', {}).terminals[0]), { status: 'running', exitCode: undefined, ptyId: again.ptyId })
})

const pick = (x) => ({ status: x.status, exitCode: x.exitCode, ptyId: x.ptyId })
