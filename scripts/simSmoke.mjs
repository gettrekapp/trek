// scripts/simSmoke.mjs (npm run sim:smoke): macOS + Xcode 27 only, not part of npm test.
// Boots a throwaway iPhone with the real trek-sim through the plugin's helper client, streams 3 s, deletes the device.
// TREK_SIM_SMOKE_DEVICE and TREK_SIM_SMOKE_RUNTIME override the device type and runtime.
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { spawnCommand } from '../server/src/plugins/run.ts'
import { createHelper } from '../plugins/sim/server/helper.ts'

if (process.platform !== 'darwin') { console.log('skip: not macOS'); process.exit(0) }
const bin = join(import.meta.dirname, '..', 'native', 'trek-sim', '.build', 'release', 'trek-sim')
const deviceType = process.env.TREK_SIM_SMOKE_DEVICE || 'iPhone 17 Pro'
const runtime = process.env.TREK_SIM_SMOKE_RUNTIME || 'com.apple.CoreSimulator.SimRuntime.iOS-27-2'
const udid = execFileSync('xcrun', ['simctl', 'create', `trek-smoke-${process.pid}`, deviceType, runtime]).toString().trim()
let helper
let cleaned = false
const cleanup = () => {
  if (cleaned) return
  cleaned = true
  try { helper?.stop() } catch {}
  try { execFileSync('xcrun', ['simctl', 'shutdown', udid], { stdio: 'ignore' }) } catch {}
  try { execFileSync('xcrun', ['simctl', 'delete', udid]) } catch (err) { console.error(`could not delete the smoke device ${udid}: ${err.message}`) }
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1) })
try {
  helper = createHelper({ command: bin, cwd: mkdtempSync(join(tmpdir(), 'trek-simsmoke-')), spawn: spawnCommand, log: console })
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
  cleanup()
}
console.log('sim smoke ok')
