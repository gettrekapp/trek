// scripts/simAgentInput.test.mjs — an agent's taps, swipes, text and buttons (iOS Simulator S4): points to the input
// queue's fractions through trek-sim's screenInfo, through the person's queue as the agent viewer (one finger, first
// come), the up always sent, and the touch markers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_VIEWER, createInputQueue, TOUCHING } from '../plugins/sim/server/inputQueue.ts'
import { ANOTHER_AGENT, createAgentInput, MAX_SWIPE_MS, TYPE_SETTLE_MS } from '../plugins/sim/server/agentInput.ts'

/** A helper whose screen is 402×874 points; `input` answers at once unless `failInput` says otherwise */
function fakeHelper({ screen = { width: 402, height: 874 }, failInput } = {}) {
  const requests = []
  return {
    requests,
    inputs: () => requests.filter((r) => r.op === 'input').map((r) => r.params.event),
    request: async (op, params) => {
      requests.push({ op, params })
      if (op === 'screenInfo') {
        if (screen instanceof Error) throw screen
        return screen
      }
      if (op === 'input') {
        const err = failInput?.(params.event)
        if (err) throw err
        return {}
      }
      throw new Error(`unexpected op ${op}`)
    }
  }
}

function setup(helperOptions, { emit } = {}) {
  const helper = fakeHelper(helperOptions)
  const queue = createInputQueue({ send: (udid, event) => helper.request('input', { udid, event }), log: { warn() {} } })
  const emitted = []
  const waits = []
  const agent = createAgentInput({ queue, helper, emit: emit ?? ((projectId, event, payload) => emitted.push([projectId, event, payload])), wait: (ms) => { waits.push(ms); return new Promise((r) => setTimeout(r, 0)) } })
  return { helper, queue, agent, emitted, waits }
}

test('a tap in points is one tap event in fractions of the screen, with a tap marker; it never holds the finger', async () => {
  const { helper, agent, emitted, queue } = setup()
  await agent.tap('p1', 'U1', 201, 437)
  assert.deepEqual(helper.requests[0], { op: 'screenInfo', params: { udid: 'U1' } })
  assert.deepEqual(helper.inputs(), [{ t: 'tap', x: 0.5, y: 0.5 }])
  assert.deepEqual(emitted, [['p1', 'agentTouch', { udid: 'U1', x: 0.5, y: 0.5, kind: 'tap' }]])
  assert.equal(queue.fingerHeldBy('U1'), undefined)
  // The edges are on the screen.
  await agent.tap('p1', 'U1', 0, 874)
  assert.deepEqual(helper.inputs().slice(1), [{ t: 'tap', x: 0, y: 1 }])
})

test('a point outside the screen, or not a number, is BAD_REQUEST and nothing is sent', async () => {
  const { helper, agent, emitted } = setup()
  for (const [x, y] of [[-1, 10], [403, 10], [10, 875], [10, -0.5]]) {
    await assert.rejects(agent.tap('p1', 'U1', x, y), (e) => e.code === 'BAD_REQUEST' && /outside the screen \(402×874 points\)/.test(e.message), `${x},${y}`)
  }
  for (const [x, y] of [['1', 2], [NaN, 2], [1, Infinity], [1, undefined]]) {
    await assert.rejects(agent.tap('p1', 'U1', x, y), (e) => e.code === 'BAD_REQUEST', String([x, y]))
  }
  await assert.rejects(agent.swipe('p1', 'U1', { x: 10, y: 10 }, { x: 500, y: 10 }, 100), (e) => e.code === 'BAD_REQUEST' && /outside the screen/.test(e.message))
  assert.deepEqual(helper.inputs(), [])
  assert.deepEqual(emitted, [])
})

test("a bad screenInfo reply is TOOL_ERROR; trek-sim's error comes through", async () => {
  await assert.rejects(setup({ screen: { width: 0, height: 874 } }).agent.tap('p1', 'U1', 1, 1), (e) => e.code === 'TOOL_ERROR')
  const notBooted = Object.assign(new Error('not booted'), { code: 'BAD_STATE' })
  await assert.rejects(setup({ screen: notBooted }).agent.tap('p1', 'U1', 1, 1), (e) => e === notBooted)
})

test('while the person holds the finger a tap and a swipe are refused CONFLICT, and their touch is left alone', async () => {
  const { helper, queue, agent, emitted } = setup()
  queue.push('U1', 1, { t: 'touch', phase: 'down', x: 0.2, y: 0.2 })
  await assert.rejects(agent.tap('p1', 'U1', 10, 10), (e) => e.code === 'CONFLICT' && e.message === TOUCHING)
  await assert.rejects(agent.swipe('p1', 'U1', { x: 10, y: 10 }, { x: 20, y: 20 }, 100), (e) => e.code === 'CONFLICT' && e.message === TOUCHING)
  assert.equal(queue.fingerHeldBy('U1'), 1)
  assert.deepEqual(helper.inputs(), [{ t: 'touch', phase: 'down', x: 0.2, y: 0.2 }])
  assert.deepEqual(emitted, [])
})

test('a swipe: down, a move every ~16 ms along the line, up at the end; a swipe marker at the start', async () => {
  const { helper, agent, emitted, waits, queue } = setup()
  await agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 402, y: 874 }, 64)
  const inputs = helper.inputs()
  assert.deepEqual(inputs[0], { t: 'touch', phase: 'down', x: 0, y: 0 })
  assert.deepEqual(inputs.at(-1), { t: 'touch', phase: 'up', x: 1, y: 1 })
  const moves = inputs.slice(1, -1)
  assert.deepEqual(moves.map((m) => m.phase), ['move', 'move', 'move', 'move'])
  assert.deepEqual(moves.map((m) => m.x), [0.25, 0.5, 0.75, 1])
  assert.deepEqual(waits, [16, 16, 16, 16])
  assert.deepEqual(emitted, [['p1', 'agentTouch', { udid: 'U1', x: 0, y: 0, toX: 1, toY: 1, kind: 'swipe' }]])
  assert.equal(queue.fingerHeldBy('U1'), undefined)
  // A zero-length duration still moves once to the end.
  await agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 201, y: 0 }, 0)
  assert.deepEqual(helper.inputs().slice(inputs.length).map((e) => e.phase), ['down', 'move', 'up'])
})

test('a bad duration or point shape is BAD_REQUEST', async () => {
  const { agent } = setup()
  assert.equal(MAX_SWIPE_MS, 3000)
  await setup().agent.swipe('p1', 'U1', { x: 1, y: 1 }, { x: 2, y: 2 }, 0)
  for (const ms of [-1, 3001, NaN, '100']) {
    await assert.rejects(agent.swipe('p1', 'U1', { x: 1, y: 1 }, { x: 2, y: 2 }, ms), (e) => e.code === 'BAD_REQUEST', String(ms))
  }
  await assert.rejects(agent.swipe('p1', 'U1', null, { x: 2, y: 2 }, 100), (e) => e.code === 'BAD_REQUEST')
})

test('when a move fails the up is still sent and the finger is free again', async () => {
  const broke = new Error('input broke')
  let moves = 0
  const { helper, agent, queue } = setup({ failInput: (e) => (e.phase === 'move' && ++moves === 2 ? broke : undefined) })
  await assert.rejects(agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 402, y: 0 }, 160), (e) => e === broke)
  assert.equal(helper.inputs().at(-1).phase, 'up')
  assert.equal(queue.fingerHeldBy('U1'), undefined)
})

test("a failed tap is trek-sim's error and no marker; when a swipe's down fails its up is still sent", async () => {
  const broke = new Error('input broke')
  const { helper, agent, queue, emitted } = setup({ failInput: (e) => (e.t === 'tap' || e.phase === 'down' ? broke : undefined) })
  await assert.rejects(agent.tap('p1', 'U1', 1, 1), (e) => e === broke)
  await assert.rejects(agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 10, y: 0 }, 32), (e) => e === broke)
  assert.deepEqual(helper.inputs().map((e) => e.phase ?? e.t), ['tap', 'down', 'up'])
  assert.equal(queue.fingerHeldBy('U1'), undefined)
  assert.deepEqual(emitted, [])
})

test('text and buttons go as the agent and never conflict with a held finger', async () => {
  const { helper, queue, agent, waits } = setup()
  queue.push('U1', 1, { t: 'touch', phase: 'down', x: 0.2, y: 0.2 })
  assert.deepEqual(await agent.type('U1', 'hello'), {})
  assert.deepEqual(waits, [TYPE_SETTLE_MS], 'typed text gets time to show before the agent looks')
  await agent.press('U1', 'home')
  assert.deepEqual(helper.inputs().slice(1), [{ t: 'text', text: 'hello', settle: true }, { t: 'button', name: 'home' }])
  await assert.rejects(agent.type('U1', ''), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(agent.type('U1', 'x'.repeat(4097)), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(agent.type('U1', 5), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(agent.press('U1', 'power'), (e) => e.code === 'BAD_REQUEST' && /home/.test(e.message))
  assert.equal(AGENT_VIEWER, 0, 'no stream viewer has id 0 (they count from 1)')
})

test("one agent gesture at a time: a tap or swipe during another session's swipe is refused, and the swipe completes", async () => {
  const { helper, agent, queue } = setup()
  const swiping = agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 402, y: 0 }, 160)
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(queue.fingerHeldBy('U1') < 0, 'a gesture holds it as its own negative viewer')
  await assert.rejects(agent.tap('p1', 'U1', 10, 10), (e) => e.code === 'CONFLICT' && e.message === ANOTHER_AGENT)
  await assert.rejects(agent.swipe('p1', 'U1', { x: 1, y: 1 }, { x: 2, y: 2 }, 32), (e) => e.code === 'CONFLICT' && e.message === ANOTHER_AGENT)
  await swiping
  const phases = helper.inputs().map((e) => e.phase)
  assert.deepEqual([phases[0], phases.at(-1), phases.filter((p) => p === 'down').length], ['down', 'up', 1])
  assert.equal(queue.fingerHeldBy('U1'), undefined)
  await agent.tap('p1', 'U1', 10, 10)
})

test('a throwing emit fails neither a tap nor a swipe, and the finger is lifted', async () => {
  const { helper, agent, queue } = setup(undefined, { emit: () => { throw new Error('no windows') } })
  await agent.tap('p1', 'U1', 10, 10)
  await agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 10, y: 0 }, 32)
  assert.deepEqual(helper.inputs().map((e) => e.phase ?? e.t), ['tap', 'down', 'move', 'move', 'up'])
  assert.equal(queue.fingerHeldBy('U1'), undefined)
})

test('each gesture is its own viewer: one after another get different ids, and each lifts only its own finger', async () => {
  const { agent, queue } = setup()
  const seen = []
  const push = queue.push
  queue.push = (udid, viewer, event) => { if (event.t === 'touch' || event.t === 'tap') seen.push([viewer, event.phase ?? event.t]); return push(udid, viewer, event) }
  await agent.tap('p1', 'U1', 1, 1)
  await agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 10, y: 0 }, 16)
  const ids = [...new Set(seen.map(([v]) => v))]
  assert.equal(ids.length, 2)
  assert.ok(ids.every((v) => v < 0))
  assert.deepEqual(seen.filter(([v]) => v === ids[0]).map(([, p]) => p), ['tap'])
  assert.deepEqual(seen.filter(([v]) => v === ids[1]).map(([, p]) => p), ['down', 'move', 'up'])
})

test("the stream closing mid-swipe (the device still booted) leaves the agent's swipe alone: it completes", async () => {
  const { helper, agent, queue } = setup()
  const swiping = agent.swipe('p1', 'U1', { x: 0, y: 0 }, { x: 402, y: 0 }, 160)
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(queue.fingerHeldBy('U1') < 0)
  queue.clear('U1', { lift: true })
  assert.ok(queue.fingerHeldBy('U1') < 0, 'still the agent\'s')
  await swiping
  const phases = helper.inputs().map((e) => e.phase)
  assert.deepEqual([phases[0], phases.at(-1), phases.filter((p) => p === 'up').length], ['down', 'up', 1])
  assert.equal(helper.inputs().at(-1).x, 1)
  assert.equal(queue.fingerHeldBy('U1'), undefined)
})
