// scripts/pluginStream.test.mjs — a plugin's stream over the window's v2Stream transport (iOS Simulator S1b-1):
// the hello once the socket opens, welcome → 4100, acks, one close, close() silences, refusals → 4101, a socket that
// never opened → 1006 (retryable), the tracker,
// and host.openStream fixing the plugin id and closing its streams.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ACK_BYTES, createStreamTracker, openPluginStream, unavailableStream } from '../src/renderer/src/plugins/pluginStream.ts'
import { closeHostStreams, closeInactiveStreams, createClientHost, PLUGIN_OFF_CLOSE } from '../src/renderer/src/plugins/host.ts'
import { createV2Backend } from '../src/renderer/src/v2/backendV2.ts'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function fakeTransport({ result = { ok: true, socketId: 's1' }, events = [] } = {}) {
  const calls = []
  const listeners = new Set()
  const transport = {
    open: async (req) => {
      calls.push(['open', req])
      for (const e of events) for (const l of [...listeners]) l(e)
      if (result instanceof Error) throw result
      return result
    },
    // the real transports drop a text over 64 KiB (UTF-8)
    send: (id, text) => {
      if (Buffer.byteLength(text) <= 64 * 1024) calls.push(['send', id, text])
    },
    ack: (id, bytes) => void calls.push(['ack', id, bytes]),
    close: (id) => void calls.push(['close', id]),
    onEvent: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  }
  const emit = (e) => {
    for (const l of [...listeners]) l({ socketId: 's1', ...e })
  }
  return { transport, calls, emit, listeners }
}

const open = (transport, extra = {}) =>
  openPluginStream({ transport, serverEntryId: 'e1', pluginId: 'sim', name: 'stream', query: { udid: 'U1' }, client: 'trek-desktop', clientVersion: '1.2.3', ...extra })

function record(stream) {
  const got = { text: [], binary: [], close: [] }
  stream.onText((t) => got.text.push(t))
  stream.onBinary((b) => got.binary.push(b.byteLength))
  stream.onClose((c) => got.close.push(c))
  return got
}

test('opens the plugin path with the query and sends the hello only after open, token empty', async () => {
  const { transport, calls, emit } = fakeTransport()
  record(open(transport))
  await tick()
  assert.deepEqual(calls, [['open', { serverEntryId: 'e1', path: '/sim/stream', query: 'udid=U1' }]])
  emit({ type: 'open' })
  assert.equal(calls.length, 2)
  const [kind, id, text] = calls[1]
  assert.equal(kind, 'send')
  assert.equal(id, 's1')
  assert.deepEqual(JSON.parse(text), { type: 'hello', protocolVersion: 2, client: 'trek-desktop', clientVersion: '1.2.3', token: '' })
  emit({ type: 'open' })
  assert.equal(calls.length, 2, 'one hello')
})

test("the hello carries the caller's token when given one (the phone's page has no cookie)", async () => {
  const { transport, calls, emit } = fakeTransport()
  record(open(transport, { token: 'phone-token' }))
  await tick()
  emit({ type: 'open' })
  assert.equal(JSON.parse(calls[1][2]).token, 'phone-token')
})

test('a close heard before open() resolves is replayed as a failed connect: 1006', async () => {
  const { transport } = fakeTransport({ events: [{ socketId: 's1', type: 'close', code: 1006, reason: 'connection failed' }] })
  const got = record(open(transport))
  await tick()
  assert.deepEqual(got.close, [{ code: 1006, reason: 'connection failed' }])
})

test("only open and close are held before open() resolves; other sockets' frames never arrive", async () => {
  const { transport, calls, emit } = fakeTransport({
    events: [
      { socketId: 's1', type: 'text', data: 'early' },
      { socketId: 's1', type: 'binary', data: new Uint8Array(4) },
      { socketId: 'other', type: 'close', code: 1000, reason: '' }
    ]
  })
  const got = record(open(transport))
  await tick()
  emit({ type: 'open' })
  emit({ socketId: 'other', type: 'text', data: 'x' })
  emit({ socketId: 'other', type: 'binary', data: new Uint8Array(ACK_BYTES) })
  assert.deepEqual(got, { text: [], binary: [], close: [] })
  assert.equal(calls.filter((c) => c[0] === 'ack').length, 0)
})

test('binary that is not bytes is dropped, warned once, and not acked', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { transport, calls, emit } = fakeTransport()
  const got = record(open(transport))
  await tick()
  emit({ type: 'open' })
  emit({ type: 'binary', data: 'nope' })
  emit({ type: 'binary', data: [1, 2] })
  assert.deepEqual(got.binary, [])
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(calls.filter((c) => c[0] === 'ack').length, 0)
})

test('a close listener added after a server close hears it once', async () => {
  const { transport, emit } = fakeTransport()
  const stream = open(transport)
  await tick()
  emit({ type: 'open' })
  emit({ type: 'close', code: 1012, reason: 'restart' })
  const later = []
  stream.onClose((c) => later.push(c))
  await tick()
  await tick()
  assert.deepEqual(later, [{ code: 1012, reason: 'restart' }])
})

test('events heard before open() resolves are replayed, others ignored', async () => {
  const { transport, calls } = fakeTransport({ events: [{ socketId: 's1', type: 'open' }, { socketId: 'other', type: 'open' }] })
  const got = record(open(transport))
  await tick()
  assert.equal(calls.filter((c) => c[0] === 'send').length, 1)
  assert.deepEqual(got.close, [])
})

test('a welcome as the first text closes the socket with 4100', async () => {
  const { transport, calls, emit } = fakeTransport()
  const got = record(open(transport))
  await tick()
  emit({ type: 'open' })
  emit({ type: 'text', data: JSON.stringify({ type: 'welcome', protocolVersion: 2 }) })
  assert.deepEqual(got.close, [{ code: 4100, reason: 'no stream' }])
  assert.deepEqual(calls.at(-1), ['close', 's1'])
  assert.deepEqual(got.text, [])
  emit({ type: 'close', code: 1000, reason: '' })
  assert.equal(got.close.length, 1)
})

test('other text goes to onText, a later welcome-shaped text too', async () => {
  const { transport, emit } = fakeTransport()
  const got = record(open(transport))
  await tick()
  emit({ type: 'open' })
  emit({ type: 'text', data: '{"type":"format"}' })
  emit({ type: 'text', data: '{"type":"welcome"}' })
  emit({ socketId: 'other', type: 'text', data: 'x' })
  assert.deepEqual(got.text, ['{"type":"format"}', '{"type":"welcome"}'])
  assert.deepEqual(got.close, [])
})

test('binary goes to onBinary and is acked every 256 KiB consumed', async () => {
  const { transport, calls, emit } = fakeTransport()
  const got = record(open(transport))
  await tick()
  emit({ type: 'open' })
  const chunk = 100 * 1024
  emit({ type: 'binary', data: new Uint8Array(chunk) })
  emit({ type: 'binary', data: new Uint8Array(chunk) })
  assert.deepEqual(calls.filter((c) => c[0] === 'ack'), [])
  emit({ type: 'binary', data: new Uint8Array(chunk) })
  assert.deepEqual(calls.filter((c) => c[0] === 'ack'), [['ack', 's1', 3 * chunk]])
  assert.ok(3 * chunk >= ACK_BYTES)
  emit({ type: 'binary', data: new Uint8Array(ACK_BYTES).buffer })
  assert.deepEqual(calls.filter((c) => c[0] === 'ack').at(-1), ['ack', 's1', ACK_BYTES])
  assert.deepEqual(got.binary, [chunk, chunk, chunk, ACK_BYTES])
})

test('the server close fires onClose once with its code; nothing after it', async () => {
  const { transport, emit, listeners } = fakeTransport()
  const got = record(open(transport))
  await tick()
  emit({ type: 'open' })
  emit({ type: 'close', code: 4404, reason: 'no device' })
  emit({ type: 'close', code: 1000, reason: '' })
  emit({ type: 'text', data: 'late' })
  assert.deepEqual(got.close, [{ code: 4404, reason: 'no device' }])
  assert.deepEqual(got.text, [])
  assert.equal(listeners.size, 0, 'unsubscribed from the transport')
})

test('a close before open is a failed connect: 1006 (not 4101: the window may still be connected), whatever code the transport gave', async () => {
  const { transport, calls, emit } = fakeTransport()
  const got = record(open(transport))
  await tick()
  emit({ type: 'close', code: 1006, reason: 'connection failed' })
  assert.deepEqual(got.close, [{ code: 1006, reason: 'connection failed' }])
  const other = fakeTransport()
  const got2 = record(open(other.transport))
  await tick()
  other.emit({ type: 'close', code: 1002, reason: '' })
  assert.deepEqual(got2.close, [{ code: 1006, reason: 'connection failed' }])
  assert.equal(calls.filter((c) => c[0] === 'send').length, 0)
})

test('close() closes the socket and silences every listener', async () => {
  const { transport, calls, emit } = fakeTransport()
  const stream = open(transport)
  const got = record(stream)
  await tick()
  emit({ type: 'open' })
  stream.close()
  assert.deepEqual(calls.at(-1), ['close', 's1'])
  emit({ type: 'text', data: 'x' })
  emit({ type: 'close', code: 1000, reason: '' })
  stream.close()
  assert.deepEqual(got, { text: [], binary: [], close: [] })
  assert.equal(calls.filter((c) => c[0] === 'close').length, 1)
})

test('close() before open() resolves closes the socket once it is known', async () => {
  const { transport, calls } = fakeTransport()
  const stream = open(transport)
  const got = record(stream)
  stream.close()
  await tick()
  assert.deepEqual(calls.at(-1), ['close', 's1'])
  assert.deepEqual(got.close, [])
})

test('a throwing listener is logged and later listeners and events still run', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { transport, emit } = fakeTransport()
  const stream = open(transport)
  stream.onText(() => {
    throw new Error('boom')
  })
  const got = record(stream)
  await tick()
  emit({ type: 'open' })
  emit({ type: 'text', data: 'a' })
  emit({ type: 'text', data: 'b' })
  assert.deepEqual(got.text, ['a', 'b'])
  assert.equal(warn.mock.callCount(), 2)
})

test('a refused or failed open closes with 4101', async () => {
  const refused = fakeTransport({ result: { ok: false, removed: false, reason: 'Too many sockets for this window' } })
  const a = record(open(refused.transport))
  const failed = fakeTransport({ result: new Error('ipc gone') })
  const b = record(open(failed.transport))
  await tick()
  assert.deepEqual(a.close, [{ code: 4101, reason: 'Too many sockets for this window' }])
  assert.deepEqual(b.close, [{ code: 4101, reason: 'ipc gone' }])
  assert.equal(refused.listeners.size, 0)
})

test('a bad name or query throws', () => {
  const { transport } = fakeTransport()
  assert.throws(() => open(transport, { name: '../x' }))
  assert.throws(() => open(transport, { query: { 'a b': 'x' } }))
})

test('unavailableStream closes with 4101, also for a listener added later', async () => {
  const stream = unavailableStream('No project is open in this window')
  const got = record(stream)
  await tick()
  assert.deepEqual(got.close, [{ code: 4101, reason: 'No project is open in this window' }])
  const later = []
  stream.onClose((c) => later.push(c.code))
  await tick()
  assert.deepEqual(later, [4101])
})

test('the tracker closes what is open and forgets what closed', async () => {
  const { transport, calls, emit } = fakeTransport()
  const tracker = createStreamTracker()
  const a = tracker.track(open(transport))
  const got = record(a)
  await tick()
  assert.equal(tracker.size(), 1)
  tracker.closeAll()
  assert.equal(tracker.size(), 0)
  assert.deepEqual(calls.at(-1), ['close', 's1'])
  emit({ type: 'close', code: 1000, reason: '' })
  assert.deepEqual(got.close, [])

  const b = tracker.track(unavailableStream('gone'))
  await tick()
  assert.equal(tracker.size(), 0, 'a closed stream leaves the tracker')
  const c = tracker.track(unavailableStream('x'))
  c.close()
  assert.equal(tracker.size(), 0)
  assert.ok(b)
})

test('the tracker can close with a reported close: the socket goes, then listeners hear it once', async () => {
  const { transport, calls, emit } = fakeTransport()
  const tracker = createStreamTracker()
  const stream = tracker.track(open(transport))
  const got = record(stream)
  await tick()
  emit({ type: 'open' })
  emit({ type: 'text', data: 'a' })
  tracker.closeAll({ report: { code: 4101, reason: 'plugin turned off' } })
  assert.deepEqual(calls.at(-1), ['close', 's1'])
  emit({ type: 'text', data: 'b' })
  emit({ type: 'close', code: 1000, reason: '' })
  assert.deepEqual(got.text, ['a'])
  assert.deepEqual(got.close, [{ code: 4101, reason: 'plugin turned off' }])
  assert.equal(tracker.size(), 0)
  stream.close()
  tracker.closeAll({ report: { code: 4101, reason: 'again' } })
  assert.equal(got.close.length, 1)
})

const backendDeps = (extra = {}) => {
  const leaveHooks = []
  let left = false
  const backend = createV2Backend({ projectId: 'p1', onLeave: (run) => void leaveHooks.push(run), left: () => left, ...extra })
  const leave = () => {
    for (const run of leaveHooks.splice(0)) run()
    left = true
  }
  return { backend, leave }
}

test('the v2 backend: no openStream dep or a left window → 4101; leaving closes its streams silently', async () => {
  const none = record(backendDeps().backend.plugins.openStream('sim', 'stream', {}))
  const { transport, calls, emit } = fakeTransport()
  const opened = []
  const { backend, leave } = backendDeps({
    openStream: (pluginId, name, query) => {
      opened.push([pluginId, name, query])
      return open(transport, { pluginId, name, query })
    }
  })
  const live = record(backend.plugins.openStream('sim', 'stream', { udid: 'U1' }))
  await tick()
  emit({ type: 'open' })
  leave()
  assert.deepEqual(calls.at(-1), ['close', 's1'])
  emit({ type: 'close', code: 1000, reason: '' })
  const after = record(backend.plugins.openStream('sim', 'stream', {}))
  await tick()
  assert.deepEqual(opened, [['sim', 'stream', { udid: 'U1' }]])
  assert.deepEqual(none.close.map((c) => c.code), [4101])
  assert.deepEqual(live.close, [])
  assert.deepEqual(after.close.map((c) => c.code), [4101])
})

test('host.openStream fixes the plugin id, copies the query, and closes its streams on dispose', async () => {
  const opened = []
  const fake = () => {
    const s = { closed: 0, onText: () => () => {}, onBinary: () => () => {}, onClose: () => () => {}, close: () => void s.closed++ }
    return s
  }
  const backend = {
    plugins: {
      projectId: 'p1',
      welcome: () => undefined,
      request: async () => null,
      worktreeId: () => undefined,
      onEvent: () => () => {},
      onConnected: () => () => {},
      openStream: (pluginId, name, query) => {
        const s = fake()
        opened.push({ pluginId, name, query, s })
        return s
      }
    }
  }
  const appSettings = { get: async () => ({ plugins: {} }), update: async () => ({ plugins: {} }), onChanged: () => () => {} }
  const manifest = { id: 'sim', version: '1', name: 'Simulator', description: '', defaultEnabled: true }
  const host = createClientHost(manifest, backend, { appSettings, terminalLabel: String, currentBackend: () => backend })
  const query = { udid: 'U1' }
  const one = host.openStream('stream', query)
  host.openStream('other', {})
  assert.deepEqual(opened.map((o) => [o.pluginId, o.name, o.query]), [['sim', 'stream', { udid: 'U1' }], ['sim', 'other', {}]])
  assert.notEqual(opened[0].query, query, 'a copy of the plugin query')
  one.close()
  assert.equal(opened[0].s.closed, 1)
  closeHostStreams(host)
  assert.equal(opened[0].s.closed, 1, 'a closed stream is not closed again')
  assert.equal(opened[1].s.closed, 1)
  closeHostStreams({})
})

test('closeInactiveStreams ends a turned-off plugin\'s streams with 4101 plugin turned off, and leaves active ones', async () => {
  const { transport, emit } = fakeTransport()
  const appSettings = { get: async () => ({ plugins: {} }), update: async () => ({ plugins: {} }), onChanged: () => () => {} }
  const backendFor = () => ({
    plugins: { projectId: 'p1', welcome: () => undefined, request: async () => null, worktreeId: () => undefined, onEvent: () => () => {}, onConnected: () => () => {}, openStream: (pluginId, name, query) => open(transport, { pluginId, name, query }) }
  })
  const mk = (id) => {
    const backend = backendFor()
    return createClientHost({ id, version: '1', name: id, description: '', defaultEnabled: true }, backend, { appSettings, terminalLabel: String, currentBackend: () => backend })
  }
  const off = mk('sim')
  const on = mk('other')
  const offGot = record(off.openStream('stream', {}))
  const onGot = record(on.openStream('stream', {}))
  await tick()
  emit({ type: 'open' })
  closeInactiveStreams([{ status: 'off', host: off }, { status: 'on', host: on }, { status: 'legacy', host: on }])
  assert.deepEqual(offGot.close, [{ code: 4101, reason: 'plugin turned off' }])
  assert.deepEqual(PLUGIN_OFF_CLOSE, { code: 4101, reason: 'plugin turned off' })
  assert.deepEqual(onGot.close, [])
})

test('send: dropped before open, forwarded in order after the hello, dropped after close, oversize does not throw', async (t) => {
  const { transport, calls, emit } = fakeTransport()
  const stream = open(transport)
  stream.send('too early')
  await tick()
  stream.send('still early')
  assert.equal(calls.filter((c) => c[0] === 'send').length, 0)
  emit({ type: 'open' })
  stream.send('a')
  stream.send('b')
  const sends = calls.filter((c) => c[0] === 'send')
  assert.deepEqual(sends.slice(1), [['send', 's1', 'a'], ['send', 's1', 'b']])
  assert.equal(JSON.parse(sends[0][2]).type, 'hello')
  const before = calls.length
  assert.doesNotThrow(() => stream.send('x'.repeat(100 * 1024)))
  assert.equal(calls.length, before, 'the oversize text never reached the socket')
  stream.close()
  const n = calls.length
  stream.send('after silent close')
  assert.equal(calls.length, n)
  const second = fakeTransport()
  const s2 = open(second.transport)
  await tick()
  second.emit({ type: 'open' })
  second.emit({ type: 'close', code: 1000, reason: '' })
  const m = second.calls.length
  s2.send('after server close')
  assert.equal(second.calls.length, m)
  // a throwing transport send is logged, not thrown
  const warn = t.mock.method(console, 'warn', () => {})
  const third = fakeTransport()
  const s3 = open(third.transport)
  await tick()
  third.emit({ type: 'open' })
  third.transport.send = () => {
    throw new Error('big')
  }
  assert.doesNotThrow(() => s3.send('y'))
  assert.equal(warn.mock.callCount(), 1)
})

test('send after the 4100 welcome close is dropped', async () => {
  const { transport, calls, emit } = fakeTransport()
  const stream = open(transport)
  await tick()
  emit({ type: 'open' })
  emit({ type: 'text', data: JSON.stringify({ type: 'welcome' }) })
  const n = calls.length
  stream.send('late')
  assert.equal(calls.length, n)
})

test('send after the tracker closes with a report (plugin turned off) is dropped', async () => {
  const { transport, calls, emit } = fakeTransport()
  const tracker = createStreamTracker()
  const stream = tracker.track(open(transport))
  await tick()
  emit({ type: 'open' })
  tracker.closeAll({ report: PLUGIN_OFF_CLOSE })
  const n = calls.length
  stream.send('late')
  assert.equal(calls.length, n)
})

test('send is a no-op on unavailableStream and is forwarded by the tracker', async () => {
  const u = unavailableStream('gone')
  assert.doesNotThrow(() => u.send('x'))
  const { transport, calls, emit } = fakeTransport()
  const tracker = createStreamTracker()
  const s = tracker.track(open(transport))
  await tick()
  emit({ type: 'open' })
  s.send('hi')
  assert.deepEqual(calls.at(-1), ['send', 's1', 'hi'])
  s.close()
  const n = calls.length
  s.send('late')
  assert.equal(calls.length, n)
})
