// scripts/dockerPublished.test.mjs — parsePublishedContainers (src/host/dockerService.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePublishedContainers } from '../src/host/dockerService.ts'

// Lines of docker ps --format '{{.State}}\t{{.Ports}}\t{{.Label working_dir}}\t{{.Label service}}'
test('parsePublishedContainers: running containers with their compose dir, service and published ports', () => {
  const lines = [
    'running\t0.0.0.0:3000->3000/tcp, :::3000->3000/tcp\t/srv/a\tweb',
    'running\t5432/tcp\t/srv/a\tdb',
    'exited\t0.0.0.0:4000->4000/tcp\t/srv/a\t',
    'running\t0.0.0.0:9999->9999/tcp\t\t',
    '\t0.0.0.0:7000->7000/tcp\t/srv/b\tapi',
    'running\t0.0.0.0:6000->6000/tcp\t/w/a,b\tx=y'
  ].join('\n')
  assert.deepEqual(parsePublishedContainers(lines), [
    { workingDir: '/srv/a', service: 'web', ports: [3000] },
    { workingDir: undefined, service: undefined, ports: [9999] },
    { workingDir: '/srv/b', service: 'api', ports: [7000] },
    { workingDir: '/w/a,b', service: 'x=y', ports: [6000] }
  ])
  assert.deepEqual(parsePublishedContainers('not a row\n'), [])
})
