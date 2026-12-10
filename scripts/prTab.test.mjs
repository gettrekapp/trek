// scripts/prTab.test.mjs — the worktree's Pull request tab: which links it shows, and which
// <webview>s main lets a window attach (and how their pages are locked down).
import test from 'node:test'
import assert from 'node:assert/strict'
import { PR_TAB_PARTITION, prTabUrl } from '../src/shared/prTab.ts'
import { hardenGuestPrefs, webviewAllowed } from '../src/main/navigationRules.ts'

const PR = 'https://github.com/acme/app/pull/12'

test('the tab shows an https pull request link only', () => {
  assert.equal(prTabUrl(PR), PR)
  assert.equal(prTabUrl(undefined), null)
  assert.equal(prTabUrl(''), null)
  assert.equal(prTabUrl('http://github.com/acme/app/pull/12'), null)
  assert.equal(prTabUrl('javascript:alert(1)'), null)
  assert.equal(prTabUrl('file:///etc/passwd'), null)
  assert.equal(prTabUrl('not a url'), null)
})

test('the partition is persisted and is not the default session', () => {
  assert.match(PR_TAB_PARTITION, /^persist:./)
})

test('a webview attaches only on the PR partition at an https page', () => {
  assert.equal(webviewAllowed(PR, PR_TAB_PARTITION, PR_TAB_PARTITION), true)
  assert.equal(webviewAllowed(PR, undefined, PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed(PR, '', PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed(PR, 'persist:other', PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed(undefined, PR_TAB_PARTITION, PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed('http://github.com/', PR_TAB_PARTITION, PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed('file:///Applications/Trek.app/index.html', PR_TAB_PARTITION, PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed('data:text/html,hi', PR_TAB_PARTITION, PR_TAB_PARTITION), false)
  assert.equal(webviewAllowed('javascript:1', PR_TAB_PARTITION, PR_TAB_PARTITION), false)
})

test('a guest page gets no preload and no Node, whatever it asked for', () => {
  const prefs = {
    preload: '/evil.js',
    preloadURL: 'file:///evil.js',
    nodeIntegration: true,
    nodeIntegrationInSubFrames: true,
    nodeIntegrationInWorker: true,
    contextIsolation: false,
    sandbox: false,
    webSecurity: false,
    allowRunningInsecureContent: true,
    experimentalFeatures: true
  }
  hardenGuestPrefs(prefs)
  assert.deepEqual(prefs, {
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false
  })
})
