// scripts/serverTunnelPortsMethod.test.mjs — the tunnel.ports wire method and the portForward capability
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { machineHandlers } from '../server/src/integrations/machineHandlers.ts'
import { STATIC_CAPABILITIES } from '../server/src/capabilities.ts'
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { removeDir } from './testPlatform.mjs'

test('tunnel.ports answers the main checkout\'s compose ports; portForward is a capability', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-tunnel-ports-')))
  t.after(() => removeDir(dir))
  const a = join(dir, 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a])
  execFileSync('git', ['-C', a, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [{ id: 'a', name: 'a', path: a }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  t.after(() => { poller.stop(); store.close() })
  const projectId = projects.create('P', [{ registered: { id: 'a', name: 'a', path: a }, name: undefined }])
  await poller.refresh(a)
  const worktreeId = projects.require(projectId).repositories[0].worktrees.find((w) => w.isMain).id
  const machine = {
    stacks: { status: async () => ({ available: false, containers: 0, upRunning: false, stopping: false, hasAdmin: false, created: false }) },
    publishedContainers: async () => [{ workingDir: a, service: 'web', ports: [3000] }]
  }
  const result = await machineHandlers['tunnel.ports']({ projectId, worktreeId }, { projects, store, machine })
  assert.deepEqual(result, { ports: [{ port: 3000, label: 'web' }] })
  assert.ok(STATIC_CAPABILITIES.includes(CAPABILITY.portForward))
})
