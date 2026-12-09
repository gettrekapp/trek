import assert from 'node:assert/strict'
import test from 'node:test'
import { ghLabels, parseGhLabels } from '../plugins/github/server/labels.ts'

test('parseGhLabels: version, noise-tolerant, name only when unparseable', () => {
  assert.deepEqual(parseGhLabels('gh version 2.63.0 (2024-11-27)\nhttps://github.com/cli/cli/releases/tag/v2.63.0\n'), ['gh', 'gh:2.63.0'])
  assert.deepEqual(parseGhLabels('Last login: today\nnvm is ready\ngh version 2.63.0 (2024-11-27)\n'), ['gh', 'gh:2.63.0'])
  assert.deepEqual(parseGhLabels('something else'), ['gh'])
})

test('ghLabels: runs gh --version; [] when it fails', async () => {
  let args
  assert.deepEqual(await ghLabels(async (a) => ((args = a), 'gh version 2.63.0 (x)')), ['gh', 'gh:2.63.0'])
  assert.deepEqual(args, ['--version'])
  assert.deepEqual(await ghLabels(() => Promise.reject(new Error('gh is not installed on the server'))), [])
})
