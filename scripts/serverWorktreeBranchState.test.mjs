// scripts/serverWorktreeBranchState.test.mjs — W8: branchState against a temp git repository (no network)
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { branchState } from '../server/src/worktreeHandlers.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

test('branchState: local, remote-only, none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'trek-branchstate-'))
  dirs.push(root)
  const origin = join(root, 'origin')
  const repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', origin])
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(origin, 'branch', 'feature/remote-only')
  execFileSync('git', ['clone', '-q', origin, repo])
  git(repo, 'branch', 'feature/local')
  assert.equal(await branchState(repo, 'main'), 'local')
  assert.equal(await branchState(repo, 'feature/local'), 'local')
  assert.equal(await branchState(repo, 'feature/remote-only'), 'remote')
  assert.equal(await branchState(repo, 'feature/nowhere'), 'none')
})
