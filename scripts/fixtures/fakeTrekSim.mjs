#!/usr/bin/env node
// A stand-in for trek-sim (iOS Simulator S1a tests). Run it as `node scripts/fixtures/fakeTrekSim.mjs`. Env:
//   FAKE_SIM_HELLO=ok|noxcode   FAKE_SIM_CRASH_AFTER_MS=<n>   FAKE_SIM_DEVICES=<json array>
//   FAKE_SIM_FPS=<n> (default 30)   FAKE_SIM_BOOT_MS=<n> (default 20)   FAKE_SIM_BOOT_NOT_FOUND=1
//   FAKE_SIM_INPUT_LOG=<path>: each `input` request is appended to it as a JSON line (S2)
//   FAKE_SIM_CREATE_FAIL=1 / FAKE_SIM_DELETE_FAIL=1: those ops fail with FAILED (S3)
//   FAKE_SIM_LOG=<path>: every request appended to it as a JSON line (S3)
//   FAKE_SIM_SHUTDOWN_FAIL=1: shutdown fails with FAILED (S3)
//   FAKE_SIM_FORGET=<udid,udid>: devices gone outside Trek: left out of list and missing (NOT_FOUND) for every op,
//     even one the fake has just created (S3)
//   FAKE_SIM_FORGET_FILE=<path>: the same, read from that file (comma-separated) on every request, so a test can
//     make a device go missing partway through (S3)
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
        for (const [sid, s] of streams) {
          if (s.udid !== udid) continue
          ;[s.width, s.height] = [s.height, s.width]
          send({ event: 'streamResized', streamId: sid, width: s.width, height: s.height })
        }
      }
      return reply(id, {})
    case 'neverAnswered': return // lets tests exercise the request timeout
    default: return fail(id, 'FAILED', `unknown op ${op}`)
  }
})
process.stdin.on('data', (chunk) => decoder.push(chunk))
process.stdin.on('end', () => process.exit(0))
