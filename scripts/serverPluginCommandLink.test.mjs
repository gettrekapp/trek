// scripts/serverPluginCommandLink.test.mjs — `trek-server plugin link <folder>` and `plugin list`
// with feature plugins (installable feature plugins 0a).
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from '../server/src/cli.ts'
import { runPluginCommand } from '../server/src/plugins/command.ts'
import { removeDir } from './testPlatform.mjs'

const MANIFEST = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'Test envs.', type: 'feature', contract: 1 }

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'trek-plugin-link-'))
  t.after(() => removeDir(root))
  const dataDir = join(root, 'data')
  const configPath = join(root, 'config.json')
  writeFileSync(configPath, JSON.stringify({ repos: [], dataDir }))
  const places = { home: join(root, 'home'), dataDir: join(root, 'platform-data') }
  const run = async (argv) => {
    const out = []
    const err = []
    const code = await runPluginCommand(parseArgs([...argv, '--config', configPath]), { log: (l) => out.push(l), error: (l) => err.push(l), fetch }, places)
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const folder = join(root, 'prapps')
  mkdirSync(folder)
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify(MANIFEST))
  writeFileSync(join(folder, 'server.js'), 'module.exports = 1')
  return { root, dataDir, folder, run }
}

test('plugin link records the folder; list says feature and linked; remove unlinks and keeps the folder', async (t) => {
  const s = setup(t)
  const linked = await s.run(['plugin', 'link', s.folder])
  assert.equal(linked.code, 0, linked.err)
  assert.match(linked.out, /Linked PR Apps \(prapps 1\.0\.0\) to .*prapps/)
  assert.match(linked.out, /reloads it when its files change/)
  assert.deepEqual(JSON.parse(readFileSync(join(s.dataDir, 'plugins-installed', 'prapps', 'link.json'), 'utf8')), { folder: s.folder })

  const list = await s.run(['plugin', 'list'])
  assert.match(list.out, /prapps {2}1\.0\.0 {2}feature {2}PR Apps {2}\(linked: .*prapps\)/)

  assert.equal((await s.run(['plugin', 'remove', 'prapps'])).code, 0)
  assert.ok(existsSync(join(s.folder, 'server.js')), 'the folder is the developer\'s')
})

test('plugin link takes a relative folder as relative to where it runs, and needs one', async (t) => {
  const s = setup(t)
  // A usage error exits the process: run it as the command line does.
  const noFolder = spawnSync(process.execPath, ['server/src/index.ts', 'plugin', 'link', '--config', join(s.root, 'config.json')], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, HOME: s.root, USERPROFILE: s.root }, encoding: 'utf8', timeout: 60_000 })
  assert.equal(noFolder.status, 2)
  assert.match(noFolder.stderr, /plugin link needs a folder/)
  const res = await s.run(['plugin', 'link', join(s.root, 'missing')])
  assert.equal(res.code, 1)
  assert.match(res.err, /cannot be read/)
})

test('plugin add of a feature folder copies server.js', async (t) => {
  const s = setup(t)
  const res = await s.run(['plugin', 'add', s.folder])
  assert.equal(res.code, 0, res.err)
  assert.equal(readFileSync(join(s.dataDir, 'plugins-installed', 'prapps', 'server.js'), 'utf8'), 'module.exports = 1')
})
