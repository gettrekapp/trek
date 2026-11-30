// scripts/simSmoke.mjs (npm run sim:smoke): macOS + Xcode 27 only, not part of npm test.
// Boots a throwaway iPhone with the real trek-sim through the plugin's helper client, streams 3 s, deletes the device.
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { spawnCommand } from '../server/src/plugins/run.ts'
import { createHelper } from '../plugins/sim/server/helper.ts'

if (process.platform !== 'darwin') { console.log('skip: not macOS'); process.exit(0) }
const bin = join(import.meta.dirname, '..', 'native', 'trek-sim', '.build', 'release', 'trek-sim')
const udid = execFileSync('xcrun', ['simctl', 'create', `trek-smoke-${process.pid}`, 'iPhone 17 Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-27-2']).toString().trim()
const helper = createHelper({ command: bin, cwd: mkdtempSync(join(tmpdir(), 'trek-simsmoke-')), spawn: spawnCommand, log: console })
try {
  const hello = await helper.ready()
  assert.equal(hello.ok, true, hello.problem)
  await helper.request('boot', { udid })
  let frames = 0
  let firstKey
  helper.onVideo((f) => { if (frames++ === 0) firstKey = f.key })
  const size = await helper.request('streamStart', { udid, streamId: 1, scale: 0.5, fps: 30 })
  await new Promise((r) => setTimeout(r, 3000))
  await helper.request('streamStop', { streamId: 1 })
  console.log({ hello, size, frames, firstKey })
  assert.ok(frames >= 30, `only ${frames} frames`)
  assert.equal(firstKey, true)
  await helper.request('shutdown', { udid })
} finally {
  helper.stop()
  execFileSync('xcrun', ['simctl', 'delete', udid])
}
console.log('sim smoke ok')
