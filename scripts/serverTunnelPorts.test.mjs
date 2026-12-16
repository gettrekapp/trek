// scripts/serverTunnelPorts.test.mjs — allowedTunnelPorts (server/src/tunnel/ports.ts) with fake deps
import test from 'node:test'
import assert from 'node:assert/strict'
import { allowedTunnelPorts, TunnelPortsUnavailable } from '../server/src/tunnel/ports.ts'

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

test('paths compare by their physical spelling', async () => {
  const real = (p) => p.replace(/^\/var\//, '/private/var/')
  const ports = await allowedTunnelPorts(deps(stopped, [{ workingDir: '/private/var/r', service: 's', ports: [5000] }], real), '/var/r')
  assert.deepEqual(ports.map((p) => p.port), [5000])
})

test('a failing stack status or docker ps makes the list unknown (TunnelPortsUnavailable), never empty', async () => {
  const boom = new Error('no docker')
  const failingDocker = { ...deps(running, []), publishedContainers: async () => { throw boom } }
  await assert.rejects(allowedTunnelPorts(failingDocker, '/w/a'), (err) => err instanceof TunnelPortsUnavailable && err.cause === boom && err.message === 'no docker')
  const failingStack = { ...deps(running, []), stackStatus: async () => { throw boom } }
  await assert.rejects(allowedTunnelPorts(failingStack, '/w/a'), TunnelPortsUnavailable)
})

test('a server with no stacks (status null, Windows) still gets its compose ports', async () => {
  assert.deepEqual(await allowedTunnelPorts(deps(null, [{ workingDir: '/w/a', service: 'web', ports: [3000] }]), '/w/a'), [{ port: 3000, label: 'web' }])
})

test('a worktree that resolves to / allows no docker ports', async () => {
  const containers = [{ workingDir: '/srv/a', service: 'web', ports: [3000] }]
  assert.deepEqual(await allowedTunnelPorts(deps(stopped, containers), '/'), [])
  assert.deepEqual(await allowedTunnelPorts(deps(stopped, containers, () => ''), '/w/a'), [])
})
