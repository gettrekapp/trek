// The stack and docker panels' port forwarding: merging forwarder events into the per-port state, and the panel's
// forward controller (one request in flight, Stop while pending) against a fake bridge
import test from 'node:test'
import assert from 'node:assert/strict'
import { afterPortsRead, disconnectedStates, EMPTY_PORTS_WATCH, isForwarding, mergePortStates, portList, unlinkedProblems } from '../src/renderer/src/portForwardStates.ts'
import { createForwardController } from '../src/renderer/src/portForwardController.ts'
import { stackUrls } from '../src/shared/stacks.ts'

test('events replace the state of the ports they name; forwarding means any port forwards', () => {
  let s = mergePortStates({}, [{ port: 1, state: 'forwarding' }, { port: 2, state: 'busy', message: 'm' }])
  assert.equal(isForwarding(s), true)
  s = mergePortStates(s, [{ port: 1, state: 'refused', message: 'not running on the server' }])
  assert.equal(s[1].state, 'refused')
  assert.equal(s[2].state, 'busy')
  assert.equal(isForwarding(s), false)
  assert.equal(isForwarding({}), false)
})

test('a lost connection marks the forwarding ports disconnected and keeps the other messages', () => {
  const s = disconnectedStates({ 1: { port: 1, state: 'forwarding' }, 2: { port: 2, state: 'busy', message: 'port 2 is in use on this computer' } })
  assert.deepEqual(s[1], { port: 1, state: 'error', message: 'disconnected' })
  assert.equal(s[2].message, 'port 2 is in use on this computer')
  assert.equal(isForwarding(s), false)
})

test('the port list: a run as lowest–highest, scattered ports listed, one alone, none empty', () => {
  assert.equal(portList([41005, 41000, 41001, 41002, 41003, 41004]), '41000–41005')
  assert.equal(portList([8080, 3000]), '3000, 8080')
  assert.equal(portList([3000]), '3000')
  assert.equal(portList([]), '')
})

test('stackUrls gives each link the port it needs', () => {
  const base = { available: true, slug: 'feat', port: 41000, containers: 3, upRunning: true, stopping: false, hasAdmin: false, created: true }
  assert.deepEqual(
    stackUrls({ ...base, hasAdmin: true }).map((u) => [u.label, u.port]),
    [['App', 41000], ['API', 41001], ['Admin', 41005]]
  )
  assert.deepEqual(stackUrls({ ...base, port: undefined }), [])
})

/** A fake window.api.portForward: forward() answers when the test says; every call is logged in order */
function fakeBridge() {
  const log = []
  const waiting = []
  let listener = null
  return {
    log,
    waiting,
    emit: (e) => listener?.(e),
    get listening() {
      return listener !== null
    },
    /** Answers the oldest forward still waiting */
    answer(ports, key = 'K') {
      waiting.shift().resolve({ key, ports })
    },
    api: {
      forward: (req) =>
        new Promise((resolve, reject) => {
          log.push(['forward', req.ports])
          waiting.push({ resolve, reject })
        }),
      stop: (key) => log.push(['stop', key]),
      onEvent: (cb) => {
        listener = cb
        return () => {
          listener = null
        }
      }
    }
  }
}
const req = (ports = [1, 2]) => ({ serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports, scope: 'stack' })
const tick = () => new Promise((r) => setImmediate(r))

test('a double click asks main once and both get the answer; the forward stays', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  const p1 = c.forward(req())
  const p2 = c.forward(req())
  assert.equal(p1, p2)
  await tick()
  assert.equal(c.snapshot().pending, true)
  b.answer([{ port: 1, state: 'forwarding' }, { port: 2, state: 'forwarding' }])
  assert.deepEqual(Object.keys(await p1), ['1', '2'])
  assert.deepEqual(b.log, [['forward', [1, 2]]])
  assert.equal(c.snapshot().forwarding, true)
  assert.equal(c.snapshot().pending, false)
})

test('Stop while a forward is in flight: the late answer is let go and nothing shows forwarding', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  const p = c.forward(req())
  await tick()
  c.stop()
  assert.equal(c.snapshot().pending, false)
  b.answer([{ port: 1, state: 'forwarding' }])
  assert.deepEqual(await p, {})
  assert.deepEqual(b.log, [['forward', [1, 2]], ['stop', 'K']])
  assert.equal(c.snapshot().forwarding, false)
})

test('a forward after a cancelled one waits for its answer, so the late stop goes before the new forward', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  c.forward(req())
  await tick()
  c.stop()
  const p2 = c.forward(req())
  await tick()
  assert.deepEqual(b.log, [['forward', [1, 2]]], 'the second waits')
  b.answer([{ port: 1, state: 'forwarding' }])
  await tick()
  assert.deepEqual(b.log, [['forward', [1, 2]], ['stop', 'K'], ['forward', [1, 2]]])
  b.answer([{ port: 1, state: 'forwarding' }])
  assert.equal((await p2)[1].state, 'forwarding')
  assert.equal(c.snapshot().forwarding, true)
})

test('unmount while pending (stop and detach): the answer is let go, events no longer arrive', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  const detach = c.attach()
  assert.equal(b.listening, true)
  const p = c.forward(req())
  await tick()
  c.stop()
  detach()
  assert.equal(b.listening, false)
  b.answer([{ port: 1, state: 'forwarding' }])
  await p
  assert.deepEqual(b.log.at(-1), ['stop', 'K'])
})

test('events for this forward merge in; others are ignored; Stop tells main and clears', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  c.attach()
  const p = c.forward(req())
  await tick()
  b.answer([{ port: 1, state: 'forwarding' }, { port: 2, state: 'forwarding' }])
  await p
  b.emit({ key: 'other', ports: [{ port: 1, state: 'refused', message: 'x' }] })
  assert.equal(c.snapshot().states[1].state, 'forwarding')
  b.emit({ key: 'K', ports: [{ port: 2, state: 'refused', message: 'not running on the server' }] })
  assert.equal(c.snapshot().states[2].state, 'refused')
  assert.equal(c.snapshot().forwarding, true)
  c.stop(disconnectedStates)
  assert.deepEqual(b.log.at(-1), ['stop', 'K'])
  assert.equal(c.snapshot().states[1].message, 'disconnected')
  assert.equal(c.snapshot().forwarding, false)
})

test('a failed request shows its error and can be asked again; a retry re-forwards every port', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  const p = c.forward(req())
  await tick()
  b.waiting.shift().reject(new Error('this server is no longer listed'))
  assert.deepEqual(await p, {})
  assert.equal(c.snapshot().error, 'this server is no longer listed')
  const p2 = c.forward(req())
  assert.equal(c.snapshot().error, null)
  await tick()
  b.answer([{ port: 1, state: 'forwarding' }, { port: 2, state: 'busy', message: 'port 2 is in use on this computer' }])
  await p2
  const p3 = c.forward(req())
  await tick()
  b.answer([{ port: 1, state: 'forwarding' }, { port: 2, state: 'forwarding' }])
  await p3
  assert.deepEqual(b.log, [['forward', [1, 2]], ['forward', [1, 2]], ['forward', [1, 2]]])
  assert.equal(c.snapshot().states[2].state, 'forwarding')
})

test('the docker ports list: one empty read keeps the last list, two in a row clear it; ports reset the count', () => {
  const web = [{ port: 3000, label: 'web' }]
  let w = afterPortsRead(EMPTY_PORTS_WATCH, web)
  assert.deepEqual(w.ports, web)
  w = afterPortsRead(w, [])
  assert.deepEqual(w.ports, web, 'one empty read (a docker hiccup) keeps forwarding')
  w = afterPortsRead(w, web)
  w = afterPortsRead(w, [])
  assert.deepEqual(w.ports, web, 'the count restarted')
  w = afterPortsRead(w, [])
  assert.deepEqual(w.ports, [])
})

test('ports with no link that have a problem are listed for the status line', () => {
  const states = {
    41000: { port: 41000, state: 'forwarding' },
    41002: { port: 41002, state: 'busy', message: 'port 41002 is in use on this computer' },
    41003: { port: 41003, state: 'refused', message: 'not running on the server' },
    41001: { port: 41001, state: 'refused', message: 'not running on the server' }
  }
  assert.deepEqual(unlinkedProblems(states, [41000, 41001]), ['port 41002 is in use on this computer', '41003: not running on the server'])
})

test('the controller holds a forward from its answer until Stop, even with no port forwarding (Stop stays reachable)', async () => {
  const b = fakeBridge()
  const c = createForwardController(b.api)
  assert.equal(c.snapshot().holding, false)
  const p = c.forward(req())
  await tick()
  b.answer([{ port: 1, state: 'error', message: 'the server refused the token' }])
  await p
  assert.equal(c.snapshot().forwarding, false)
  assert.equal(c.snapshot().holding, true)
  c.stop()
  assert.equal(c.snapshot().holding, false)
})
