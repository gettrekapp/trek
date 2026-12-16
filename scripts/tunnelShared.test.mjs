// scripts/tunnelShared.test.mjs — the shared tunnel helpers (src/shared/tunnel.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePublishedPorts, labelValue, stackBlockPorts, tunnelQuery, parseTunnelQuery } from '../src/shared/tunnel.ts'

test('parsePublishedPorts keeps published TCP ports once, drops unpublished and UDP', () => {
  assert.deepEqual(parsePublishedPorts('0.0.0.0:3000->3000/tcp, :::3000->3000/tcp, 5432/tcp, 0.0.0.0:8080->80/tcp, 0.0.0.0:53->53/udp'), [3000, 8080])
  assert.deepEqual(parsePublishedPorts('127.0.0.1:9000-9001->9000-9001/tcp'), [9000, 9001])
  assert.deepEqual(parsePublishedPorts(''), [])
})

test('labelValue reads one label from docker ps Labels', () => {
  const labels = 'com.docker.compose.project=app,com.docker.compose.project.working_dir=/srv/a,com.docker.compose.service=web'
  assert.equal(labelValue(labels, 'com.docker.compose.project.working_dir'), '/srv/a')
  assert.equal(labelValue(labels, 'com.docker.compose.service'), 'web')
  assert.equal(labelValue(labels, 'missing'), undefined)
})

test('stackBlockPorts: the six ports of a running or starting stack, none when stopped', () => {
  const running = { available: true, slug: 'x', port: 41000, containers: 2, upRunning: true, stopping: false, hasAdmin: false, created: true }
  assert.deepEqual(stackBlockPorts(running).map((p) => p.port), [41000, 41001, 41002, 41003, 41004, 41005])
  assert.equal(stackBlockPorts(running)[0].label, 'App')
  assert.deepEqual(stackBlockPorts({ ...running, containers: 0, upRunning: false }), [])
  assert.deepEqual(stackBlockPorts({ ...running, port: undefined }), [])
})

test('tunnel query round-trips and rejects bad values', () => {
  const q = tunnelQuery({ projectId: 'p1', worktreeId: 'w1', port: 3000 })
  assert.deepEqual(parseTunnelQuery(new URLSearchParams(q)), { projectId: 'p1', worktreeId: 'w1', port: 3000 })
  assert.equal(parseTunnelQuery(new URLSearchParams('projectId=p&worktreeId=w&port=0')), null)
  assert.equal(parseTunnelQuery(new URLSearchParams('projectId=p&worktreeId=w&port=70000')), null)
  assert.equal(parseTunnelQuery(new URLSearchParams('projectId=p&port=80')), null)
})
