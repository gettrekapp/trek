// scripts/tunnelShared.test.mjs — the shared tunnel helpers (src/shared/tunnel.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePublishedPorts, stackBlockPorts, tunnelQuery, parseTunnelQuery } from '../src/shared/tunnel.ts'

test('parsePublishedPorts keeps published TCP ports once, drops unpublished and UDP', () => {
  assert.deepEqual(parsePublishedPorts('0.0.0.0:3000->3000/tcp, :::3000->3000/tcp, 5432/tcp, 0.0.0.0:8080->80/tcp, 0.0.0.0:53->53/udp'), [3000, 8080])
  assert.deepEqual(parsePublishedPorts('127.0.0.1:9000-9001->9000-9001/tcp'), [9000, 9001])
  assert.deepEqual(parsePublishedPorts(''), [])
})

test('parsePublishedPorts keeps only binds the tunnel can reach on loopback', () => {
  assert.deepEqual(parsePublishedPorts('[::]:3000->3000/tcp'), [3000])
  assert.deepEqual(parsePublishedPorts('127.0.0.1:3001->3001/tcp, [::1]:3002->3002/tcp, 3003->3003/tcp'), [3001, 3002])
  assert.deepEqual(parsePublishedPorts('192.168.1.5:7345->80/tcp'), [])
  assert.deepEqual(parsePublishedPorts('192.168.1.5:7345->80/tcp, 0.0.0.0:8080->80/tcp, :::8080->80/tcp'), [8080])
})

test('parsePublishedPorts caps one range at 100 ports', () => {
  assert.equal(parsePublishedPorts('0.0.0.0:10000-10500->10000-10500/tcp').length, 100)
})

test('stackBlockPorts: the six ports of a running or starting stack, none when stopped', () => {
  const running = { available: true, slug: 'x', port: 41000, containers: 2, upRunning: true, stopping: false, hasAdmin: false, created: true }
  assert.deepEqual(stackBlockPorts(running).map((p) => p.port), [41000, 41001, 41002, 41003, 41004, 41005])
  assert.equal(stackBlockPorts(running)[0].label, 'App')
  assert.deepEqual(stackBlockPorts({ ...running, containers: 0, upRunning: false }), [])
  assert.deepEqual(stackBlockPorts({ ...running, port: undefined }), [])
})

test('stackBlockPorts drops ports past 65535', () => {
  const s = { available: true, slug: 'x', port: 65534, containers: 1, upRunning: true, stopping: false, hasAdmin: false, created: true }
  assert.deepEqual(stackBlockPorts(s).map((p) => p.port), [65534, 65535])
})

test('tunnel query round-trips and rejects bad values', () => {
  const q = tunnelQuery({ projectId: 'p1', worktreeId: 'w1', port: 3000 })
  assert.deepEqual(parseTunnelQuery(new URLSearchParams(q)), { projectId: 'p1', worktreeId: 'w1', port: 3000 })
  assert.equal(parseTunnelQuery(new URLSearchParams('projectId=p&worktreeId=w&port=0')), null)
  assert.equal(parseTunnelQuery(new URLSearchParams('projectId=p&worktreeId=w&port=70000')), null)
  assert.equal(parseTunnelQuery(new URLSearchParams('projectId=p&port=80')), null)
})
