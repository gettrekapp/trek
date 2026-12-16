// scripts/previewSettings.test.mjs — the preview plugin's manifest and settings (hosted previews P2).
import test from 'node:test'
import assert from 'node:assert/strict'
import { PREVIEW_MANIFEST } from '../plugins/preview/manifest.ts'
import { DEFAULT_CLOUD_URL, PREVIEW_SIZES, MAX_SNAPSHOT_BYTES } from '../plugins/preview/shared/types.ts'
import { pluginFieldsProblem } from '../src/shared/plugins/manifest.ts'

test('the manifest: id preview, off by default, one secret, repo and branch settings', () => {
  assert.equal(PREVIEW_MANIFEST.id, 'preview')
  assert.equal(PREVIEW_MANIFEST.defaultEnabled, false)
  assert.deepEqual(PREVIEW_MANIFEST.secrets, ['preview'])
  assert.deepEqual(PREVIEW_MANIFEST.repoSettings, { composeFiles: 'string', service: 'string', port: 'number', size: 'string', env: 'text' })
  assert.deepEqual(PREVIEW_MANIFEST.branchSettings, { env: 'text' })
  assert.equal(pluginFieldsProblem(PREVIEW_MANIFEST.repoSettings), null)
  assert.equal(pluginFieldsProblem(PREVIEW_MANIFEST.branchSettings), null)
})

test('shared constants', () => {
  assert.deepEqual(PREVIEW_SIZES, ['shared-1x', 'shared-2x', 'performance-2x'])
  assert.equal(MAX_SNAPSHOT_BYTES, 500 * 1024 * 1024)
  assert.equal(DEFAULT_CLOUD_URL, 'https://trek-cloud-api.fly.dev')
})

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnvLines, mergedEnv, composeFilesFor, resolveDeploySettings } from '../plugins/preview/server/settings.ts'

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-preview-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const codeOf = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return { code: e.code, reason: e.reason ?? e.details?.reason, message: e.message }
  }
}

test('env lines: KEY=value kept as typed; blanks and # lines skipped; bad lines name their line', () => {
  assert.deepEqual(parseEnvLines('A=1\n\n# note\nURL=postgres://u:p@h/db?x=1#frag\nQ="quoted"\nEMPTY=\r\n', 'repo'), {
    A: '1', URL: 'postgres://u:p@h/db?x=1#frag', Q: '"quoted"', EMPTY: ''
  })
  assert.deepEqual(parseEnvLines(undefined, 'repo'), {})
  const noEq = codeOf(() => parseEnvLines('A=1\nnope\n', 'branch'))
  assert.equal(noEq.code, 'BAD_REQUEST')
  assert.match(noEq.message, /branch env, line 2/)
  assert.match(codeOf(() => parseEnvLines('1A=x', 'repo')).message, /repo env, line 1: "1A" is not a variable name/)
  assert.match(codeOf(() => parseEnvLines('B =x', 'repo')).message, /"B " is not a variable name/)
})

test('branch env lines override or add to the repo ones', () => {
  assert.deepEqual(mergedEnv('A=1\nB=2', 'B=3\nC=4'), { A: '1', B: '3', C: '4' })
})

test('compose files: the setting, comma separated; else the first default that exists', (t) => {
  const dir = tempDir(t)
  assert.deepEqual(composeFilesFor(' a.yml, ops/b.yml ,', dir), ['a.yml', 'ops/b.yml'])
  assert.equal(codeOf(() => composeFilesFor('', dir)).reason, 'not-configured')
  writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n')
  assert.deepEqual(composeFilesFor(undefined, dir), ['compose.yaml'])
  writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n')
  assert.deepEqual(composeFilesFor('', dir), ['docker-compose.yml'])
  assert.equal(codeOf(() => composeFilesFor('../x.yml', dir)).code, 'BAD_REQUEST')
  assert.equal(codeOf(() => composeFilesFor('/abs.yml', dir)).code, 'BAD_REQUEST')
})

test('the deploy settings: service and port required, size defaults, env merged', (t) => {
  const dir = tempDir(t)
  writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n')
  assert.deepEqual(resolveDeploySettings({ service: 'web', port: 3000, env: 'A=1' }, { env: 'B=2' }, dir), {
    composeFiles: ['docker-compose.yml'], service: 'web', port: 3000, size: 'shared-1x', env: { A: '1', B: '2' }
  })
  assert.equal(resolveDeploySettings({ service: 'web', port: 80, size: 'shared-2x' }, {}, dir).size, 'shared-2x')
  const noService = codeOf(() => resolveDeploySettings({ port: 80 }, {}, dir))
  assert.deepEqual([noService.code, noService.reason], ['BAD_REQUEST', 'not-configured'])
  assert.equal(codeOf(() => resolveDeploySettings({ service: 'web' }, {}, dir)).reason, 'not-configured')
  assert.equal(codeOf(() => resolveDeploySettings({ service: 'web', port: 70000 }, {}, dir)).code, 'BAD_REQUEST')
  assert.equal(codeOf(() => resolveDeploySettings({ service: 'bad name', port: 80 }, {}, dir)).code, 'BAD_REQUEST')
  assert.equal(codeOf(() => resolveDeploySettings({ service: 'web', port: 80, size: 'huge' }, {}, dir)).code, 'BAD_REQUEST')
})

import { composeServices } from '../plugins/preview/server/compose.ts'

test('compose services: names and the container ports they publish; [] when it cannot tell', () => {
  const yaml = [
    'version: "3.8"',
    'services:',
    '  web:',
    '    build: ./web',
    '    ports:',
    '      - "8080:80"',
    '      - 127.0.0.1:9229:9229/tcp',
    '  api:',
    '    image: api',
    '    ports: ["3000"]',
    '  long:',
    '    ports:',
    '      - target: 5000',
    '        published: 5001',
    '  db:',
    '    image: postgres:16',
    '    # ports:',
    '    #   - "5432:5432"',
    'volumes:',
    '  data: {}',
    ''
  ].join('\n')
  assert.deepEqual(composeServices(yaml), [
    { name: 'web', ports: [80, 9229] },
    { name: 'api', ports: [3000] },
    { name: 'long', ports: [5000] },
    { name: 'db', ports: [] }
  ])
  assert.deepEqual(composeServices('not: compose\n'), [])
  assert.deepEqual(composeServices('services:\n\tweb: {}\n'), [], 'tabs: not YAML, nothing guessed')
})
