#!/usr/bin/env node
// A stand-in for trek-sim (iOS Simulator S1a tests). Run it as `node scripts/fixtures/fakeTrekSim.mjs`. Env:
//   FAKE_SIM_HELLO=ok|noxcode   FAKE_SIM_CRASH_AFTER_MS=<n>   FAKE_SIM_DEVICES=<json array>
//   FAKE_SIM_FPS=<n> (default 30)   FAKE_SIM_BOOT_MS=<n> (default 20)   FAKE_SIM_BOOT_NOT_FOUND=1
//   FAKE_SIM_INPUT_LOG=<path>: each `input` request is appended to it as a JSON line (S2), a `tap` event too (S4);
//     events aren't validated (the server's parseInput is)
//   FAKE_SIM_CREATE_FAIL=1 / FAKE_SIM_DELETE_FAIL=1: those ops fail with FAILED (S3)
//   FAKE_SIM_LOG=<path>: every request appended to it as a JSON line (S3)
//   FAKE_SIM_SHUTDOWN_FAIL=1: shutdown fails with FAILED (S3)
//   FAKE_SIM_FORGET=<udid,udid>: devices gone outside Trek: left out of list and missing (NOT_FOUND) for every op,
//     even one the fake has just created (S3)
//   FAKE_SIM_FORGET_FILE=<path>: the same, read from that file (comma-separated) on every request, so a test can
//     make a device go missing partway through (S3)
//   FAKE_SIM_UI=<json array>: describeUi's elements ({role, label, value, frame: {x, y, width, height}}); the default
//     is a home-screen-like list with one "Settings" button and two "OK" buttons (S4)
// Agent ops (S4), all BAD_STATE "not booted" for a device that isn't booted and NOT_FOUND for a missing one:
//   screenInfo → {width: 402, height: 874} points (swapped while rotated to landscape); screenshot {maxWidth?} → a real
//   2×2 PNG with width/height as trek-sim gives them (the point size, or maxWidth 64–4096 when narrower, aspect kept);
//   describeUi → {width, height, elements}; openUrl {url} → {} (an absolute URL, else FAILED; see FAKE_SIM_LOG for what
//   was opened); install {path} → {bundleId: 'com.example.app'} for a path ending .app (not checked on disk), else
//   FAILED; launch {bundleId, relaunch?} → {pid: 4242} (any valid id counts as installed); logs {seconds?, lines?,
//   process?, bundleId?} → {text, truncated}: the last `lines` (default 100) of 150 canned lines from the process
//   (the bundle id's last part for bundleId), truncated when some were left out. Bad fields are FAILED as in trek-sim.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { encodeJson, encodeVideo, FrameDecoder, KIND_JSON } from '../../plugins/sim/shared/frames.ts'

const out = (buf) => process.stdout.write(buf)
const send = (obj) => out(encodeJson(obj))
const devices = JSON.parse(process.env.FAKE_SIM_DEVICES ?? '[{"udid":"U1","name":"iPhone 17 Pro","state":"shutdown","runtime":"iOS 27.2","deviceType":"iPhone 17 Pro"}]')
const forgottenFromEnv = (process.env.FAKE_SIM_FORGET ?? '').split(',').filter(Boolean)
let forgotten = new Set(forgottenFromEnv)
const readForgotten = () => {
  const file = process.env.FAKE_SIM_FORGET_FILE
  if (!file || !existsSync(file)) return
  forgotten = new Set([...forgottenFromEnv, ...readFileSync(file, 'utf8').trim().split(',').filter(Boolean)])
}
const streams = new Map()
let made = 0
const SPS_PPS_IDR = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x32, 0, 0, 0, 1, 0x68, 1, 0, 0, 0, 1, 0x65, 0xaa])
const P_SLICE = Buffer.from([0, 0, 0, 1, 0x41, 0xbb])
// A valid 2×2 RGB PNG (red, blue / black, white).
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM/////w8AH+4F+7C4l8kAAAAASUVORK5CYII='
const rect = (x, y, width, height) => ({ x, y, width, height })
const DEFAULT_UI = [
  { role: 'Application', label: ' ', value: '', frame: rect(0, 0, 402, 874) },
  { role: 'Button', label: 'Photos', value: '', frame: rect(120.7, 288.7, 68, 90.7) },
  { role: 'Button', label: 'Settings', value: '', frame: rect(305.7, 389, 68.3, 90.7) },
  { role: 'Button', label: 'OK', value: '', frame: rect(40, 600, 120, 44) },
  { role: 'Button', label: 'OK', value: '', frame: rect(240, 600, 120, 44) },
  { role: 'Slider', label: 'Search', value: 'Page 1 of 2', frame: rect(162, 703.7, 78, 30) },
]
const IDENTIFIER = /^[A-Za-z0-9._-]+$/
const FAKE_LOG_LINES = 150
const wholeIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi
const pointSize = (d) => (d.landscape ? { width: 874, height: 402 } : { width: 402, height: 874 })

if (process.env.FAKE_SIM_HELLO === 'noxcode') {
  send({ event: 'hello', ok: false, helperVersion: 'fake', problem: 'Needs Xcode 27 or later (found 26.1.1)' })
} else {
  send({ event: 'hello', ok: true, helperVersion: 'fake', xcodeVersion: '27.2', xcodePath: '/Applications/Xcode.app/Contents/Developer', coreSimulatorVersion: '1174.21' })
}
if (process.env.FAKE_SIM_CRASH_AFTER_MS) setTimeout(() => process.exit(3), Number(process.env.FAKE_SIM_CRASH_AFTER_MS))

const reply = (id, result) => send({ id, ok: true, result })
const fail = (id, code, message) => send({ id, ok: false, error: { code, message } })
const setState = (d, state) => {
  d.state = state
  send({ event: 'deviceState', udid: d.udid, state })
  // As trek-sim: a device's streams end when it stops being booted.
  if (state === 'booted') return
  for (const [sid, s] of streams) if (s.udid === d.udid) { clearInterval(s.timer); streams.delete(sid); send({ event: 'streamEnded', streamId: sid }) }
}

const decoder = new FrameDecoder((frame) => {
  if (frame.kind !== KIND_JSON) return
  if (process.env.FAKE_SIM_LOG) appendFileSync(process.env.FAKE_SIM_LOG, JSON.stringify(frame.json) + '\n')
  readForgotten()
  const { id, op, udid, streamId, event } = frame.json
  const d = forgotten.has(udid) ? undefined : devices.find((x) => x.udid === udid)
  switch (op) {
    case 'list': return reply(id, { devices: devices.filter((x) => !forgotten.has(x.udid)) })
    case 'boot':
      if (!d) return fail(id, 'NOT_FOUND', `no device ${udid}`)
      if (process.env.FAKE_SIM_BOOT_NOT_FOUND) return fail(id, 'NOT_FOUND', `no device ${udid}`)
      if (d.state === 'booted') return reply(id, {})
      if (d.state === 'booting') return fail(id, 'BAD_STATE', 'already booting')
      setState(d, 'booting')
      return setTimeout(() => {
        if (d.state !== 'booting') return fail(id, 'BAD_STATE', 'shut down during boot')
        setState(d, 'booted')
        reply(id, {})
      }, Number(process.env.FAKE_SIM_BOOT_MS ?? 20))
    case 'shutdown':
      if (!d) return fail(id, 'NOT_FOUND', `no device ${udid}`)
      if (process.env.FAKE_SIM_SHUTDOWN_FAIL) return fail(id, 'FAILED', 'shutdown failed')
      setState(d, 'shutdown')
      return reply(id, {})
    case 'create': {
      // As trek-sim: a missing or empty string field is FAILED "<field> is required".
      if (!frame.json.fromUdid) return fail(id, 'FAILED', 'fromUdid is required')
      if (!frame.json.name) return fail(id, 'FAILED', 'name is required')
      const src = forgotten.has(frame.json.fromUdid) ? undefined : devices.find((x) => x.udid === frame.json.fromUdid)
      if (!src) return fail(id, 'NOT_FOUND', `no device ${frame.json.fromUdid}`)
      if (process.env.FAKE_SIM_CREATE_FAIL) return fail(id, 'FAILED', 'create failed')
      const d2 = { udid: `CREATED-${++made}`, name: frame.json.name, state: 'shutdown', runtime: src.runtime, deviceType: src.deviceType }
      devices.push(d2)
      // No deviceState event: the real trek-sim sends none for a new device until its first state change.
      return reply(id, { device: d2 })
    }
    case 'delete': {
      if (!udid) return fail(id, 'FAILED', 'udid is required')
      if (!d) return fail(id, 'NOT_FOUND', `no device ${udid}`)
      if (process.env.FAKE_SIM_DELETE_FAIL) return fail(id, 'FAILED', 'delete failed')
      if (d.state !== 'shutdown') setState(d, 'shutdown')
      devices.splice(devices.indexOf(d), 1)
      return reply(id, {})
    }
    case 'streamStart': {
      if (!d) return fail(id, 'NOT_FOUND', `no device ${udid}`)
      if (d.state !== 'booted') return fail(id, 'BAD_STATE', 'not booted')
      if (typeof streamId !== 'number') return fail(id, 'FAILED', 'streamId required')
      if (streams.has(streamId)) return fail(id, 'BAD_STATE', `stream ${streamId} is running`)
      let n = 0
      const s = { udid, wantKey: true, width: 604, height: 1312, timer: setInterval(() => {
        const key = s.wantKey || n % 60 === 0
        s.wantKey = false
        out(encodeVideo(streamId, key, BigInt(n * 33333), key ? SPS_PPS_IDR : P_SLICE))
        n++
      }, 1000 / Number(process.env.FAKE_SIM_FPS ?? 30)) }
      streams.set(streamId, s)
      return reply(id, { width: s.width, height: s.height })
    }
    case 'streamStop': {
      const s = streams.get(streamId)
      if (s) { clearInterval(s.timer); streams.delete(streamId) }
      return reply(id, {})
    }
    case 'keyFrame': {
      const s = streams.get(streamId)
      if (!s) return fail(id, 'NOT_FOUND', 'no stream')
      s.wantKey = true
      return reply(id, {})
    }
    case 'input':
      if (process.env.FAKE_SIM_INPUT_LOG) appendFileSync(process.env.FAKE_SIM_INPUT_LOG, JSON.stringify(frame.json) + '\n')
      if (!d || d.state !== 'booted') return fail(id, 'NOT_FOUND', `no booted device ${udid}`)
      // As trek-sim: a rotation changes the device's streams' size and says so with streamResized. It sends no
      // keyframe of its own for it (the server asks for one).
      if (event?.t === 'rotate') {
        d.landscape = String(event.to).startsWith('landscape')
        for (const [sid, s] of streams) {
          if (s.udid !== udid) continue
          ;[s.width, s.height] = [s.height, s.width]
          send({ event: 'streamResized', streamId: sid, width: s.width, height: s.height })
        }
      }
      return reply(id, {})
    case 'openUrl':
    case 'install':
    case 'launch':
    case 'logs': {
      // In trek-sim's order: the op's own fields, then the device, then checks that need it.
      const j = frame.json
      const bad = agentFieldProblem(op, j)
      if (bad) return fail(id, 'FAILED', bad)
      const notReady = deviceProblem(udid, d)
      if (notReady) return fail(id, ...notReady)
      if (op === 'openUrl') {
        try { new URL(j.url) } catch { return fail(id, 'FAILED', 'url must be an absolute URL') }
        return reply(id, {})
      }
      if (op === 'install') return j.path.endsWith('.app') ? reply(id, { bundleId: 'com.example.app' }) : fail(id, 'FAILED', 'path must be an existing .app directory')
      if (op === 'launch') return reply(id, { pid: 4242 })
      const lines = j.lines ?? 100
      const proc = j.process ?? (j.bundleId ? j.bundleId.split('.').at(-1) : undefined)
      const all = Array.from({ length: FAKE_LOG_LINES }, (_, i) => `2026-12-01 12:00:${String(i % 60).padStart(2, '0')}.000 Df ${proc ?? 'SpringBoard'}[100:200] fake log line ${i + 1}`)
      return reply(id, { text: all.slice(-lines).join('\n'), truncated: lines < FAKE_LOG_LINES })
    }
    case 'screenInfo':
    case 'screenshot':
    case 'describeUi': {
      const { maxWidth } = frame.json
      if (op === 'screenshot' && maxWidth !== undefined && !wholeIn(maxWidth, 64, 4096)) {
        return fail(id, 'FAILED', 'maxWidth must be a whole number from 64 to 4096')
      }
      const notReady = deviceProblem(udid, d)
      if (notReady) return fail(id, ...notReady)
      const size = pointSize(d)
      if (op === 'screenInfo') return reply(id, size)
      if (op === 'describeUi') return reply(id, { ...size, elements: process.env.FAKE_SIM_UI ? JSON.parse(process.env.FAKE_SIM_UI) : DEFAULT_UI })
      if (maxWidth === undefined || maxWidth >= size.width) return reply(id, { png: TINY_PNG, ...size })
      return reply(id, { png: TINY_PNG, width: maxWidth, height: Math.max(1, Math.round((maxWidth * size.height) / size.width)) })
    }
    case 'neverAnswered': return // lets tests exercise the request timeout
    default: return fail(id, 'FAILED', `unknown op ${op}`)
  }
})
// trek-sim's checks of the device an agent op names (S4): [code, message], or undefined when it's booted.
function deviceProblem(udid, d) {
  if (typeof udid !== 'string' || udid === '') return ['FAILED', 'udid is required']
  if (!d) return ['NOT_FOUND', `no simulator ${udid}`]
  if (d.state !== 'booted') return ['BAD_STATE', `${udid} is not booted`]
}

// The field checks trek-sim makes before it looks at the device (S4), in its order.
function agentFieldProblem(op, j) {
  const str = (k) => typeof j[k] === 'string' && j[k] !== ''
  const ident = (k) => (str(k) ? (IDENTIFIER.test(j[k]) ? undefined : `${k} must be letters, digits, '.', '_' or '-'`) : `${k} is required`)
  switch (op) {
    case 'openUrl':
      return str('url') ? undefined : 'url is required'
    case 'install': return str('path') ? undefined : 'path is required'
    case 'launch':
      if (ident('bundleId')) return ident('bundleId')
      if (j.relaunch !== undefined && typeof j.relaunch !== 'boolean') return 'relaunch must be true or false'
      return
    case 'logs':
      if (j.seconds !== undefined && !wholeIn(j.seconds, 1, 600)) return 'seconds must be a whole number from 1 to 600'
      if (j.lines !== undefined && !wholeIn(j.lines, 1, 1000)) return 'lines must be a whole number from 1 to 1000'
      if (j.process !== undefined && ident('process')) return ident('process')
      if (j.bundleId !== undefined && ident('bundleId')) return ident('bundleId')
      if (j.process !== undefined && j.bundleId !== undefined) return 'give process or bundleId, not both'
  }
}

process.stdin.on('data', (chunk) => decoder.push(chunk))
process.stdin.on('end', () => process.exit(0))
