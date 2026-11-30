// scripts/simPlugin.test.mjs — the built-in iOS Simulator plugin's skeleton (iOS Simulator S1a): registration,
// macOS-only manifest, and not-available elsewhere.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { MCP_TOOLS } from '../server/src/mcp/tools.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { SIM_MANIFEST } from '../plugins/sim/manifest.ts'
import { removeDir } from './testPlatform.mjs'

test('sim is built in, macOS only, before env and campsite', () => {
  const ids = BUILTIN_SERVER_PLUGINS.map((p) => p.manifest.id)
  assert.ok(ids.includes('sim'))
  assert.ok(ids.indexOf('sim') < ids.indexOf('env'))
  assert.equal(ids.at(-1), 'campsite')
  assert.deepEqual(SIM_MANIFEST.platforms, ['darwin'])
  assert.equal(SIM_MANIFEST.repoSettings.projectDevice, 'string')
})

function setup(t, platform) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-sim-plugin-'))
  t.after(() => removeDir(dir))
  const projects = { p1: { id: 'p1', settings: {}, globalSessions: [], repositories: [] } }
  return createPluginRegistry({
    plugins: BUILTIN_SERVER_PLUGINS.filter((p) => p.manifest.id === 'sim'),
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: {
      require: (id) => {
        if (!projects[id]) throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
        return projects[id]
      },
      all: () => Object.values(projects)
    },
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((tool) => tool.name),
    env: {},
    warn: () => {},
    platform
  })
}

test('sim is not available on linux: listed available: false and answers nothing', (t) => {
  const registry = setup(t, 'linux')
  assert.deepEqual(registry.presence(), [{ id: 'sim', version: '1.0.0', defaultEnabled: true, available: false }])
  assert.equal(registry.handler('sim.status'), undefined)
})

test('sim is available on darwin', (t) => {
  const registry = setup(t, 'darwin')
  assert.deepEqual(registry.presence(), [{ id: 'sim', version: '1.0.0', defaultEnabled: true }])
})
