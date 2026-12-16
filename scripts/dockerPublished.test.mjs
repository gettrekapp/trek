// scripts/dockerPublished.test.mjs — parsePublishedContainers (src/host/dockerService.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePublishedContainers } from '../src/host/dockerService.ts'

test('parsePublishedContainers: running containers with their compose dir, service and published ports', () => {
  const lines = [
    { State: 'running', Ports: '0.0.0.0:3000->3000/tcp, :::3000->3000/tcp', Labels: 'com.docker.compose.project.working_dir=/srv/a,com.docker.compose.service=web' },
    { State: 'running', Ports: '5432/tcp', Labels: 'com.docker.compose.project.working_dir=/srv/a,com.docker.compose.service=db' },
    { State: 'exited', Ports: '0.0.0.0:4000->4000/tcp', Labels: 'com.docker.compose.project.working_dir=/srv/a' },
    { State: 'running', Ports: '0.0.0.0:9999->9999/tcp', Labels: '' }
  ].map((o) => JSON.stringify(o)).join('\n')
  assert.deepEqual(parsePublishedContainers(lines), [
    { workingDir: '/srv/a', service: 'web', ports: [3000] },
    { workingDir: undefined, service: undefined, ports: [9999] }
  ])
  assert.deepEqual(parsePublishedContainers('not json\n'), [])
})
