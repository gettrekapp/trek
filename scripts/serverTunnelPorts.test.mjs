// scripts/serverTunnelPorts.test.mjs — allowedTunnelPorts (server/src/tunnel/ports.ts) with fake deps
import test from 'node:test'
import assert from 'node:assert/strict'
import { allowedTunnelPorts } from '../server/src/tunnel/ports.ts'

const stopped = { available: true, slug: 'x', port: 41000, containers: 0, upRunning: false, stopping: false, hasAdmin: false, created: true }
const running = { ...stopped, containers: 1, upRunning: true }
const deps = (status, containers, real = (p) => p) => ({
  stackStatus: async () => status,
  publishedContainers: async () => containers,
  realpath: async (p) => real(p)
})

test('a running stack gives its block; docker ports under the worktree are added once', async () => {
  const ports = await allowedTunnelPorts(
    deps(running, [
      { workingDir: '/w/a/docker/stack', service: 'web', ports: [41000] },
      { workingDir: '/w/a', service: 'mail', ports: [8025] },
      { workingDir: '/w/ab', service: 'other', ports: [9000] },
      { workingDir: '/w/b', service: 'other', ports: [9001] },
      { workingDir: undefined, service: undefined, ports: [9002] }
    ]),
    '/w/a'
  )
  assert.deepEqual(ports.map((p) => p.port), [41000, 41001, 41002, 41003, 41004, 41005, 8025])
  assert.equal(ports.find((p) => p.port === 8025).label, 'mail')
})

test('a stopped stack gives nothing; the main checkout gets its compose ports', async () => {
  assert.deepEqual(await allowedTunnelPorts(deps(stopped, []), '/w/a'), [])
  const main = await allowedTunnelPorts(deps({ available: false, containers: 0, upRunning: false, stopping: false, hasAdmin: false, created: false }, [{ workingDir: '/repo', service: 'web', ports: [3000, 8080] }]), '/repo')
  assert.deepEqual(main, [{ port: 3000, label: 'web' }, { port: 8080, label: 'web' }])
})

test('paths compare by their physical spelling; a failing dep counts as no ports', async () => {
  const real = (p) => p.replace(/^\/var\//, '/private/var/')
  const ports = await allowedTunnelPorts(deps(stopped, [{ workingDir: '/private/var/r', service: 's', ports: [5000] }], real), '/var/r')
  assert.deepEqual(ports.map((p) => p.port), [5000])
  const failing = { stackStatus: async () => { throw new Error('no docker') }, publishedContainers: async () => { throw new Error('no docker') }, realpath: async (p) => p }
  assert.deepEqual(await allowedTunnelPorts(failing, '/w/a'), [])
})

test('a worktree that resolves to / allows no docker ports', async () => {
  const containers = [{ workingDir: '/srv/a', service: 'web', ports: [3000] }]
  assert.deepEqual(await allowedTunnelPorts(deps(stopped, containers), '/'), [])
  assert.deepEqual(await allowedTunnelPorts(deps(stopped, containers, () => ''), '/w/a'), [])
})
