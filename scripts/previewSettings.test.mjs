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

import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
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
  writeFileSync(join(dir, 'a.yml'), 'services: {}\n')
  mkdirSync(join(dir, 'ops'))
  writeFileSync(join(dir, 'ops', 'b.yml'), 'services: {}\n')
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

test("compose file names: trek-cloud's rule; backslashes refused with a hint; a listed file must exist", (t) => {
  const dir = tempDir(t)
  writeFileSync(join(dir, 'a.yml'), 'services: {}\n')
  const missing = codeOf(() => composeFilesFor('a.yml, ops/missing.yml', dir))
  assert.equal(missing.code, 'BAD_REQUEST')
  assert.match(missing.message, /ops\/missing\.yml/)
  const slash = codeOf(() => composeFilesFor('ops\\b.yml', dir))
  assert.equal(slash.code, 'BAD_REQUEST')
  assert.match(slash.message, /use \//)
  for (const name of ['my compose.yml', 'dé.yml', 'a:b.yml', 'x'.repeat(201)]) {
    assert.equal(codeOf(() => composeFilesFor(name, dir))?.code, 'BAD_REQUEST', name)
  }
  mkdirSync(join(dir, 'dir.yml'))
  assert.equal(codeOf(() => composeFilesFor('dir.yml', dir))?.code, 'BAD_REQUEST', 'a folder is not a compose file')
})

test("env: trek-cloud's limits (key length, control characters, total size)", () => {
  const k128 = 'K' + 'x'.repeat(127)
  assert.deepEqual(parseEnvLines(`${k128}=1`, 'repo'), { [k128]: '1' })
  assert.match(codeOf(() => parseEnvLines(`${k128}y=1`, 'repo')).message, /repo env, line 1/)
  assert.deepEqual(parseEnvLines('TAB=a\tb', 'repo'), { TAB: 'a\tb' })
  for (const v of ['a\x01b', 'a\rb', 'a\x00b', 'a\x1bb', 'a\ud800b', 'a\ufffeb']) {
    const e = codeOf(() => parseEnvLines(`A=1\nV=${v}`, 'branch'))
    assert.equal(e?.code, 'BAD_REQUEST', JSON.stringify(v))
    assert.match(e.message, /branch env, line 2/)
  }
  const big = 'x'.repeat(40 * 1024)
  assert.equal(Object.keys(mergedEnv(`A=${big}`, '')).length, 1)
  const over = codeOf(() => mergedEnv(`A=${big}`, `B=${big}`))
  assert.equal(over?.code, 'BAD_REQUEST')
  assert.match(over.message, /64 KB|65536/)
})

test('env: a leading BOM is dropped; __proto__ and friends are ordinary own keys', () => {
  assert.deepEqual(parseEnvLines('\ufeffA=1\nB=2', 'repo'), { A: '1', B: '2' })
  const env = parseEnvLines('__proto__=x\nconstructor=y', 'repo')
  assert.ok(Object.hasOwn(env, '__proto__'))
  assert.equal(Object.getPrototypeOf(env), Object.prototype)
  assert.equal(JSON.stringify(env), '{"__proto__":"x","constructor":"y"}')
  const merged = mergedEnv('__proto__=x\nA=1', '__proto__=z\nhasOwnProperty=h')
  assert.equal(JSON.stringify(merged), '{"__proto__":"z","A":"1","hasOwnProperty":"h"}')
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

test('compose services: list items at the ports key indent; ports only as a direct child; quoted keys', () => {
  assert.deepEqual(composeServices('services:\n  web:\n    ports:\n    - "8080:80"\n    - 81\n    command:\n    - "9999"\n'), [{ name: 'web', ports: [80, 81] }])
  assert.deepEqual(composeServices('services:\n  web:\n    ports:\n    - target: 5000\n      published: 5001\n'), [{ name: 'web', ports: [5000] }])
  assert.deepEqual(
    composeServices('services:\n  web:\n    environment:\n      ports: 5\n    deploy:\n      x:\n        ports:\n          - 1234\n    ports:\n      - 80\n'),
    [{ name: 'web', ports: [80] }],
    'a ports key below another key is not the service\'s'
  )
  assert.deepEqual(composeServices('services:\n  "web":\n    ports: ["1"]\n  \'api\':\n    ports:\n      - 2\n'), [
    { name: 'web', ports: [1] },
    { name: 'api', ports: [2] }
  ])
  assert.deepEqual(composeServices('\ufeffservices:\n  web:\n    ports: ["3"]\n'), [{ name: 'web', ports: [3] }], 'a leading BOM')
})

test('deploy overrides: service and port given on the deploy win over the settings, checked the same way', (t) => {
  const dir = tempDir(t)
  writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n')
  assert.deepEqual(resolveDeploySettings({ env: 'A=1' }, {}, dir, { service: 'web', port: 3000 }).service, 'web')
  assert.equal(resolveDeploySettings({ service: 'api', port: 1 }, {}, dir, { port: 8080 }).port, 8080)
  assert.equal(resolveDeploySettings({ service: 'api', port: 1 }, {}, dir, { port: 8080 }).service, 'api')
  assert.equal(codeOf(() => resolveDeploySettings({}, {}, dir, { service: 'bad name', port: 80 })).code, 'BAD_REQUEST')
})
