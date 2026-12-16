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
