// scripts/v2TerminalLinks.test.mjs — clicking a link (OSC 8) in a terminal, then OK, opens it.
//
// xterm's own handler confirms, then calls window.open() with no URL and sets the new
// window's location afterwards. The Electron window hands only http(s) URLs to the browser
// (setWindowOpenHandler sees about:blank and denies it), so OK opened nothing. The handler
// here gives window.open the link's URL itself.
import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalLinkHandler } from '../src/renderer/src/v2/terminalLinks.ts'
import { isExternalUrl } from '../src/main/navigationRules.ts'

function fakeWindow(answer) {
  const calls = { confirm: [], open: [] }
  const win = {
    confirm: (message) => {
      calls.confirm.push(message)
      return answer
    },
    open: (...args) => {
      calls.open.push(args)
      return null
    }
  }
  return { win, calls }
}

const URL_ = 'https://github.com/example/repo/pull/12'

test('OK on the confirmation opens the link by its own URL', () => {
  const { win, calls } = fakeWindow(true)
  terminalLinkHandler(win).activate({}, URL_)
  assert.equal(calls.confirm.length, 1)
  assert.match(calls.confirm[0], /github\.com\/example\/repo\/pull\/12/)
  assert.equal(calls.open.length, 1)
  const [opened, target, features] = calls.open[0]
  assert.equal(opened, URL_)
  assert.equal(target, '_blank')
  assert.match(features, /noopener/)
  // The URL window.open is given is one the Electron window passes on to the browser.
  assert.equal(isExternalUrl(opened), true)
  // What xterm's default handler gave it instead, which the window drops.
  assert.equal(isExternalUrl('about:blank'), false)
})

test('Cancel on the confirmation opens nothing', () => {
  const { win, calls } = fakeWindow(false)
  terminalLinkHandler(win).activate({}, URL_)
  assert.equal(calls.confirm.length, 1)
  assert.equal(calls.open.length, 0)
})

test('a link that is not http(s) is neither confirmed nor opened', () => {
  for (const uri of ['file:///etc/passwd', 'javascript:alert(1)', 'not a url']) {
    const { win, calls } = fakeWindow(true)
    terminalLinkHandler(win).activate({}, uri)
    assert.equal(calls.confirm.length, 0, uri)
    assert.equal(calls.open.length, 0, uri)
  }
})

test('only http(s) links are made clickable', () => {
  assert.equal(terminalLinkHandler(fakeWindow(true).win).allowNonHttpProtocols, false)
})
