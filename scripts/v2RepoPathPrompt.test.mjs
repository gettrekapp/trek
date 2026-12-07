// scripts/v2RepoPathPrompt.test.mjs — the "Add repository" path request of a server window.
import test from 'node:test'
import assert from 'node:assert/strict'
import { answerRepoPath, cancelRepoPath, repoPathRequest, requestRepoPath } from '../src/renderer/src/v2/repoPathPrompt.ts'

test('a second request resolves the first with null', async () => {
  const first = requestRepoPath()
  const second = requestRepoPath()
  assert.equal(await first, null)
  answerRepoPath('/srv/b')
  assert.equal(await second, '/srv/b')
})

test('answers are trimmed', async () => {
  const pending = requestRepoPath()
  answerRepoPath('  /srv/app \n')
  assert.equal(await pending, '/srv/app')
})

test('a whitespace-only answer resolves null', async () => {
  const pending = requestRepoPath()
  answerRepoPath('   ')
  assert.equal(await pending, null)
})

test('answering with nothing pending does nothing', async () => {
  answerRepoPath('/srv/stray')
  cancelRepoPath()
  const next = requestRepoPath()
  answerRepoPath('/srv/next')
  assert.equal(await next, '/srv/next')
})

test('cancel resolves the pending request with null', async () => {
  const pending = requestRepoPath()
  cancelRepoPath()
  assert.equal(await pending, null)
})

test('the request carries the folder browser while it is up', async () => {
  const browse = async () => ({ path: '/srv', parent: null, roots: ['/srv'], entries: [], truncated: false })
  const withBrowser = requestRepoPath(browse)
  assert.equal(repoPathRequest().browse, browse)
  const plain = requestRepoPath()
  assert.equal(await withBrowser, null)
  assert.deepEqual(repoPathRequest(), {})
  answerRepoPath('/srv/app')
  assert.equal(await plain, '/srv/app')
  assert.equal(repoPathRequest(), null)
})
