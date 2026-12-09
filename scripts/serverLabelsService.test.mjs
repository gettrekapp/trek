// scripts/serverLabelsService.test.mjs — detected labels in memory, custom tags in the config, change events.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigStore, validateConfig } from '../server/src/configStore.ts'
import { ServerLabelsService } from '../server/src/serverLabels/service.ts'
import { removeDir } from './testPlatform.mjs'

function store(t, config = { repos: [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-labels-'))
  t.after(() => removeDir(dir))
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(config))
  return new ConfigStore(path)
}

test('validateConfig: tags must be an array of strings', () => {
  assert.throws(() => validateConfig({ repos: [], tags: 'gpu' }), /config.tags must be an array of strings/)
  assert.doesNotThrow(() => validateConfig({ repos: [], tags: ['gpu'] }))
})

test('before the first pass: detected is [] and ready is false; after: the probes and a change event', async (t) => {
  let release
  const s = new ServerLabelsService(store(t), { detect: () => new Promise((r) => (release = r)) })
  const seen = []
  s.onChange((l) => seen.push(l))
  assert.deepEqual(s.current(), { detected: [], custom: [] })
  assert.equal(s.ready, false)
  const first = s.detect()
  release(['macos', 'arm64'])
  assert.deepEqual(await first, { detected: ['macos', 'arm64'], custom: [] })
  assert.equal(s.ready, true)
  assert.deepEqual(seen, [{ detected: ['macos', 'arm64'], custom: [] }])
})

test('a re-detect that finds the same labels sends nothing; concurrent detects share one pass', async (t) => {
  let runs = 0
  const s = new ServerLabelsService(store(t), { detect: async () => (runs++, ['linux']) })
  await s.detect()
  const seen = []
  s.onChange((l) => seen.push(l))
  await Promise.all([s.detect(), s.detect()])
  assert.equal(runs, 2, 'the first pass, then one shared pass')
  assert.deepEqual(seen, [])
})

test('setTags normalizes, saves to the config and notifies; a bad tag is BAD_REQUEST and saves nothing', async (t) => {
  const st = store(t, { repos: [], tags: ['old'] })
  const s = new ServerLabelsService(st, { detect: async () => [] })
  assert.deepEqual(s.current().custom, ['old'])
  const seen = []
  s.onChange((l) => seen.push(l.custom))
  assert.deepEqual(s.setTags([' GPU ', 'gpu', 'team:ios']).custom, ['gpu', 'team:ios'])
  assert.deepEqual(st.config.tags, ['gpu', 'team:ios'])
  assert.deepEqual(seen, [['gpu', 'team:ios']])
  assert.throws(() => s.setTags(['not ok']), (err) => err.code === 'BAD_REQUEST' && /"not ok"/.test(err.message))
  assert.deepEqual(st.config.tags, ['gpu', 'team:ios'])
  s.setTags([])
  assert.equal(st.config.tags, undefined, 'no tags: the key goes')
})

test('a config edited on disk (the CLI) changes the custom tags and notifies', async (t) => {
  const st = store(t)
  const s = new ServerLabelsService(st, { detect: async () => [] })
  const seen = []
  s.onChange((l) => seen.push(l.custom))
  st.update((c) => { c.tags = ['edited'] })
  assert.deepEqual(s.current().custom, ['edited'])
  assert.deepEqual(seen, [['edited']])
})

test('tags on disk that are not valid labels are dropped from what is served', (t) => {
  const s = new ServerLabelsService(store(t, { repos: [], tags: ['ok', 'Not OK'] }), { detect: async () => [] })
  assert.deepEqual(s.current().custom, ['ok'])
})

test('a detect that rejects warns, keeps the old labels, resolves, ends the first pass (ready), and the next pass can succeed', async (t) => {
  let runs = 0
  const warn = t.mock.method(console, 'warn', () => {})
  const s = new ServerLabelsService(store(t), { detect: async () => { if (++runs === 1) throw new Error('boom'); return ['linux'] } })
  assert.equal(s.ready, false)
  assert.deepEqual(await s.detect(), { detected: [], custom: [] })
  assert.equal(s.ready, true)
  assert.match(String(warn.mock.calls[0].arguments[0]), /^\[labels\]/)
  assert.deepEqual(await s.detect(), { detected: ['linux'], custom: [] })
  assert.equal(s.ready, true)
})
