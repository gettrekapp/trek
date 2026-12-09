// scripts/shellPlugin.test.mjs — the shell plugin's server half (shell terminals): its title rule, which shell it
// runs, terminals.json, and its handlers over a fake host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nextTitle } from '../plugins/shell/shared/terminals.ts'
import { shellCommand } from '../plugins/shell/server/command.ts'
import { openShellStore } from '../plugins/shell/server/store.ts'
import { removeDir } from './testPlatform.mjs'

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-shell-'))
  t.after(() => removeDir(dir))
  return dir
}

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
