// scripts/campsiteScales.test.mjs — the strip holds together whatever each sheet's `scale` in
// sprites.json: campsite-scale-checks.mjs runs in a child process with today's sprites.json, then with
// sets of bumped scales (the shared modules read sizes at load, so the child gets a spriteMeta.gen.ts
// made from the bumped sprites.json in place of the real one, through a resolve hook).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { renderMeta } from './campsite-sprites.mjs'
import { META } from '../plugins/campsite/shared/spriteMeta.gen.ts'
import { scaleGroups } from '../plugins/campsite/shared/sprites.ts'

const CHECKS = new URL('./campsite-scale-checks.mjs', import.meta.url).href

/** sprites.json with the sheets whose names start with each prefix (or are named) at that scale */
function bumped(bumps) {
  const meta = structuredClone(META)
  for (const [prefix, scale] of Object.entries(bumps)) {
    const names = Object.keys(meta.sheets).filter((n) => n === prefix || n.startsWith(prefix))
    assert.ok(names.length > 0, prefix)
    for (const n of names) meta.sheets[n].scale = scale
  }
  return meta
}

/** Runs `code` (an ES module's body) in a child with `meta` in place of spriteMeta.gen.ts: its status and output */
function runWith(meta, code) {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-scales-'))
  try {
    const file = join(dir, 'spriteMeta.gen.ts')
    writeFileSync(file, renderMeta({ meta }))
    const hook = [
      "import { registerHooks } from 'node:module'",
      `const to = ${JSON.stringify(pathToFileURL(file).href)}`,
      "registerHooks({ resolve(spec, ctx, next) { const r = next(spec, ctx); return r.url.endsWith('/plugins/campsite/shared/spriteMeta.gen.ts') ? { ...r, url: to } : r } })"
    ].join('\n')
    const run = spawnSync(process.execPath, ['--no-warnings', '--import', `data:text/javascript,${encodeURIComponent(hook)}`, '--input-type=module', '-e', code], { encoding: 'utf8' })
    return { status: run.status, stdout: run.stdout, out: `${run.stdout}${run.stderr}` }
  } finally {
    rmSync(dir, { recursive: true })
  }
}

const SETS = {
  'today': {},
  'larger hikers, buildings, an otter, the ridge and the ground, the widest fire ring; a smaller heart': {
    'hikers/': 4,
    'buildings/cabins-': 3,
    'buildings/lake-': 3,
    'buildings/garden-': 3,
    'buildings/shed-': 3,
    'buildings/signpost-': 3,
    'buildings/tower-': 3,
    'buildings/board': 3,
    'animals/otter': 4,
    'ui/heart': 1,
    'scenery/ridge': 2,
    'scenery/ground': 2,
    'buildings/fire-ring-3': 2
  },
  'smaller hikers and buildings; larger animals, tents, the log, the hearth, flames, pines, flowers, the moon, both rings, flags, the cairn and the mountains': {
    'hikers/': 2,
    'buildings/cabins-': 1,
    'buildings/lake-': 1,
    'buildings/board': 1,
    'animals/': 4,
    'scenery/tent': 2,
    'scenery/log': 2,
    'scenery/hearth': 2,
    'scenery/flame-': 2,
    'scenery/ember-': 2,
    'scenery/pine-': 2,
    'scenery/flower': 2,
    'scenery/moon': 2,
    'buildings/fire-ring-': 2,
    'buildings/bulb': 2,
    'trails/flag': 2,
    'trails/cairn-': 2,
    'trails/mountain-': 2,
    'dog/': 3
  },
  'a non-integer scale': { 'hikers/': 2.5, 'buildings/shed-': 1.5, 'scenery/tent': 1.5 }
}

test('the bumped sets keep the sheets drawn as one at one scale', () => {
  for (const [name, bumps] of Object.entries(SETS)) {
    const meta = bumped(bumps)
    for (const [group, sheets] of scaleGroups(meta)) assert.equal(new Set(sheets.map((n) => meta.sheets[n].scale ?? 1)).size, 1, `${name}: ${group}`)
  }
})

for (const [name, bumps] of Object.entries(SETS)) {
  test(`the strip holds together at ${name === 'today' ? "today's scales" : name}: nothing over what it must clear, everything whole on the strip and the lake`, async (t) => {
    const { registerHooks } = await import('node:module')
    if (typeof registerHooks !== 'function') return t.skip('module.registerHooks needs Node 22.15+')
    const run = runWith(bumped(bumps), `await import(${JSON.stringify(CHECKS)})`)
    assert.equal(run.status, 0, run.out)
    assert.match(run.out, /campsite scale checks: ok/)
  })
}

test('the hook does swap the sizes in: a bumped hiker scale shows in HIKER_W', async (t) => {
  const { registerHooks } = await import('node:module')
  if (typeof registerHooks !== 'function') return t.skip('module.registerHooks needs Node 22.15+')
  const layout = new URL('../plugins/campsite/shared/layout.ts', import.meta.url).href
  const run = runWith(bumped({ 'hikers/': 5 }), `const { HIKER_W } = await import(${JSON.stringify(layout)}); console.log(HIKER_W)`)
  assert.equal(run.status, 0, run.out)
  assert.equal(run.stdout.trim(), '60')
})
