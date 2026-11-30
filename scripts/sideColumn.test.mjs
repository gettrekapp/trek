// scripts/sideColumn.test.mjs — the worktreeSide column's state (S1b-1): open/closed and width per
// project and plugin in the window's storage, the width clamped so the terminal keeps 320 px, and
// the store whose changes re-render the column when the chip toggles it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sideState, clampWidth, sideStore, TERMINAL_RESERVE } from '../src/renderer/src/plugins/sideColumn.ts'

function memoryStorage() { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m } }
const slot = { defaultWidth: 380, minWidth: 260, maxWidth: 720 }

test('defaults: closed, default width; persists per project and plugin', () => {
  const storage = memoryStorage()
  const s = sideState(storage, 'sim', 'p1', slot)
  assert.deepEqual(s.read(), { open: false, width: 380 })
  s.setOpen(true); s.setWidth(500)
  assert.deepEqual(sideState(storage, 'sim', 'p1', slot).read(), { open: true, width: 500 })
  assert.deepEqual(sideState(storage, 'sim', 'p2', slot).read(), { open: false, width: 380 })
  assert.equal(storage.m.get('trek.worktreeSide.sim.p1.open'), '1')
  assert.equal(storage.m.get('trek.worktreeSide.sim.p1.width'), '500')
})

test('clampWidth honours min/max and keeps 320 px for the terminal and the gutters', () => {
  assert.equal(TERMINAL_RESERVE, 320 + 24 + 12 + 24)
  assert.equal(clampWidth(100, slot, 2000), 260)
  assert.equal(clampWidth(900, slot, 2000), 720)
  assert.equal(clampWidth(700, slot, 900), 520)
  assert.equal(clampWidth(300, slot, 200), 0)
})

test('broken storage falls back to defaults and never throws', () => {
  const s = sideState({ getItem() { throw new Error('no') }, setItem() { throw new Error('no') } }, 'sim', 'p', slot)
  assert.deepEqual(s.read(), { open: false, width: 380 })
  s.setOpen(true)
  s.setWidth(400)
})

test('a stored width that is not a number falls back to the default', () => {
  const storage = memoryStorage()
  storage.setItem('trek.worktreeSide.sim.p.width', 'wide')
  assert.deepEqual(sideState(storage, 'sim', 'p', slot).read(), { open: false, width: 380 })
})

test('sideStore: a change notifies subscribers and bumps the version; unsubscribe stops it', () => {
  const store = sideStore(memoryStorage())
  let calls = 0
  const off = store.subscribe(() => calls++)
  const v0 = store.version()
  const s = store.state('sim', 'p1', slot)
  s.setOpen(true)
  assert.equal(calls, 1)
  assert.notEqual(store.version(), v0)
  assert.deepEqual(store.state('sim', 'p1', slot).read(), { open: true, width: 380 })
  s.toggle()
  assert.equal(calls, 2)
  assert.equal(store.state('sim', 'p1', slot).read().open, false)
  s.setWidth(450)
  assert.equal(calls, 3)
  off()
  s.setOpen(true)
  assert.equal(calls, 3)
})

test("sideStore: another window's change to a column key notifies; the listener is held only while subscribed", () => {
  let fire = null
  let watching = 0
  const watch = (onKey) => { watching++; fire = onKey; return () => { watching--; fire = null } }
  const store = sideStore(memoryStorage(), watch)
  assert.equal(watching, 0)
  let calls = 0
  const off1 = store.subscribe(() => calls++)
  const off2 = store.subscribe(() => calls++)
  assert.equal(watching, 1)
  const v0 = store.version()
  fire('trek.worktreeSide.sim.p1.open')
  assert.equal(calls, 2)
  assert.notEqual(store.version(), v0)
  fire('trek.campsite.collapsed.p1')
  assert.equal(calls, 2)
  fire(null) // storage cleared
  assert.equal(calls, 4)
  off1()
  assert.equal(watching, 1)
  off2()
  assert.equal(watching, 0)
})
