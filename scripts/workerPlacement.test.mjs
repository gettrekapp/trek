// scripts/workerPlacement.test.mjs — the Auto rule and a server's own load.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pickServer, placeWithLabels } from '../server/src/workers/placement.ts'
import { parseRequires } from '../src/shared/serverLabels.ts'
import { publishedLoad, runningAgents, serverLoad } from '../server/src/workers/load.ts'

const c = (id, runningAgents, loadavg1, cpus = 4, ok = true) => ({ id, load: { runningAgents, loadavg1, cpus }, eligible: ok })

test('fewest running agents wins', () => {
  assert.equal(pickServer([c('home', 3, 0.1), c('k1', 1, 3.9), c('k2', 2, 0)]), 'k1')
})
test('then the lowest load per cpu; null counts as 0', () => {
  assert.equal(pickServer([c('home', 1, 2, 4), c('k1', 1, 2, 8)]), 'k1')
  assert.equal(pickServer([c('home', 1, 0.5), c('k1', 1, null)]), 'k1')
})
test('ties go to home (listed first); ineligible and loadless servers are skipped', () => {
  assert.equal(pickServer([c('home', 1, 1), c('k1', 1, 1)]), 'home')
  assert.equal(pickServer([c('home', 5, 1), c('k1', 0, 0, 4, false)]), 'home')
  assert.equal(pickServer([c('home', 5, 1), { id: 'k2', eligible: true }]), 'home')
})

test('runningAgents counts sessions with a live pty, global and worktree', () => {
  const projects = [{ globalSessions: [{ ptyId: 'g', llm: { provider: 'claude' } }], repositories: [{ worktrees: [{ sessions: [
    { ptyId: 'a', llm: { provider: 'claude' } }, { llm: { provider: 'claude' } }
  ] }] }] }]
  assert.equal(runningAgents(projects), 2)
})

test('serverLoad: no load average on win32, at least one cpu', () => {
  const l = serverLoad([], 'win32')
  assert.equal(l.loadavg1, null)
  assert.ok(l.cpus >= 1)
  assert.equal(l.runningAgents, 0)
})

test('publishedLoad rounds the load average to 0.1, so small wobbles publish nothing', () => {
  assert.deepEqual(publishedLoad({ runningAgents: 1, loadavg1: 1.234, cpus: 8 }), { runningAgents: 1, loadavg1: 1.2, cpus: 8 })
  assert.deepEqual(publishedLoad({ runningAgents: 1, loadavg1: 1.26, cpus: 8 }), { runningAgents: 1, loadavg1: 1.3, cpus: 8 })
  assert.deepEqual(publishedLoad({ runningAgents: 0, loadavg1: null, cpus: 2 }), { runningAgents: 0, loadavg1: null, cpus: 2 })
  const l = serverLoad([], 'linux')
  assert.equal(Math.round(l.loadavg1 * 10) / 10, l.loadavg1, 'serverLoad answers it rounded')
})

// ── Server labels (L): placement by `requires` ──

const req = (...r) => parseRequires(r).requires
const cand = (id, name, labels, opts = {}) => ({ id, name, labels, load: { runningAgents: opts.agents ?? 0, loadavg1: 0, cpus: 4 }, eligible: true, ...opts })

test('placeWithLabels: only matching candidates, then the least loaded', () => {
  const out = placeWithLabels([cand('home', 'Home', ['linux']), cand('k1', 'Mac A', ['macos', 'xcode:27.2'], { agents: 3 }), cand('k2', 'Mac B', ['macos', 'xcode:27.0'], { agents: 1 })], req('macos', 'xcode>=27'))
  assert.deepEqual(out, { id: 'k2' })
})

test('placeWithLabels: no match lists every server and why', () => {
  const out = placeWithLabels(
    [cand('home', 'Home', ['linux']), cand('k1', 'Mac A', ['macos'], { eligible: false, why: 'offline' }), cand('k2', 'Box', ['linux', 'docker'])],
    req('macos', 'xcode>=27')
  )
  assert.equal(out.error, 'no server has macos, xcode>=27 (Home: no macos, no xcode>=27; Mac A: offline; Box: no macos, no xcode>=27)')
  assert.deepEqual(out.missing, { home: ['macos', 'xcode>=27'], k1: ['offline'], k2: ['macos', 'xcode>=27'] })
})

test('placeWithLabels: a matching candidate with no load yet still counts', () => {
  assert.deepEqual(placeWithLabels([cand('home', 'Home', ['linux']), { id: 'k1', name: 'Mac', labels: ['macos'], eligible: true }], req('macos')), { id: 'k1' })
})
