// scripts/serverTopicHub.test.mjs — server-side topics: snapshot + rev, one patch per change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { TopicHub } from '../server/src/topicHub.ts'
import { applyStatePatch } from '../src/shared/sync/topicState.ts'

function recorder() {
  const sent = []
  const ends = []
  return { sent, ends, send: (topic, rev, ops) => sent.push({ topic, rev, ops }), ended: (topic, reason) => ends.push({ topic, reason }) }
}

test('an unpublished topic cannot be subscribed to', () => {
  assert.equal(new TopicHub().subscribe('server', recorder()), undefined)
})

test('subscribe returns the snapshot at rev 0, then patches follow', () => {
  const hub = new TopicHub()
  hub.publish('server', { name: 'a', repos: [] })
  const sub = recorder()
  let state = hub.subscribe('server', sub)
  assert.deepEqual(state, { snapshot: { name: 'a', repos: [] }, rev: 0 })

  hub.publish('server', { name: 'b', repos: [] })
  hub.publish('server', { name: 'b', repos: [{ id: 'x' }] })
  assert.deepEqual(sub.sent.map((s) => s.rev), [1, 2])
  for (const patch of sub.sent) {
    const outcome = applyStatePatch(state, patch)
    assert.equal(outcome.kind, 'applied')
    state = outcome.state
  }
  assert.deepEqual(state, { snapshot: { name: 'b', repos: [{ id: 'x' }] }, rev: 2 })
  assert.deepEqual(hub.subscribe('server', recorder()), state)
})

test('publishing an equal snapshot sends nothing and keeps the rev', () => {
  const hub = new TopicHub()
  hub.publish('attention', { entries: [] })
  const sub = recorder()
  hub.subscribe('attention', sub)
  hub.publish('attention', { entries: [] })
  assert.deepEqual(sub.sent, [])
  assert.equal(hub.subscribe('attention', recorder()).rev, 0)
})

test('every subscriber gets the patch; unsubscribed ones do not', () => {
  const hub = new TopicHub()
  hub.publish('server', { n: 0 })
  const a = recorder()
  const b = recorder()
  hub.subscribe('server', a)
  hub.subscribe('server', b)
  hub.publish('server', { n: 1 })
  hub.unsubscribe('server', a)
  hub.publish('server', { n: 2 })
  assert.equal(a.sent.length, 1)
  assert.equal(b.sent.length, 2)
})

test('unsubscribeAll removes a subscriber from every topic', () => {
  const hub = new TopicHub()
  hub.publish('server', { n: 0 })
  hub.publish('attention', { entries: [] })
  const sub = recorder()
  hub.subscribe('server', sub)
  hub.subscribe('attention', sub)
  hub.unsubscribeAll(sub)
  hub.publish('server', { n: 1 })
  hub.publish('attention', { entries: [1] })
  assert.deepEqual(sub.sent, [])
})

test('subscribing twice delivers once', () => {
  const hub = new TopicHub()
  hub.publish('server', { n: 0 })
  const sub = recorder()
  hub.subscribe('server', sub)
  hub.subscribe('server', sub)
  hub.publish('server', { n: 1 })
  assert.equal(sub.sent.length, 1)
})

test('a throwing subscriber is dropped without affecting the others', (t) => {
  t.mock.method(console, 'warn', () => {})
  const hub = new TopicHub()
  hub.publish('server', { n: 0 })
  hub.publish('attention', { entries: [] })
  let calls = 0
  const a = { send: () => { calls++; throw new Error('socket closed') } }
  const b = recorder()
  hub.subscribe('server', a)
  hub.subscribe('attention', a)
  hub.subscribe('server', b)
  hub.publish('server', { n: 1 })
  hub.publish('server', { n: 2 })
  hub.publish('attention', { entries: [1] })
  assert.deepEqual(b.sent.map((s) => s.rev), [1, 2])
  assert.equal(calls, 1)
})

test('drop forgets the topic and its subscribers; publishing again starts at rev 0', () => {
  const hub = new TopicHub()
  hub.publish('project:p', { n: 0 })
  const sub = recorder()
  hub.subscribe('project:p', sub)
  hub.publish('project:p', { n: 1 })
  hub.drop('project:p')
  assert.equal(hub.subscribe('project:p', recorder()), undefined)
  hub.publish('project:p', { n: 5 })
  assert.equal(hub.subscribe('project:p', recorder()).rev, 0)
  assert.equal(sub.sent.length, 1)
})

test('rev reads the current rev; undefined for a topic never published or dropped', () => {
  const hub = new TopicHub()
  assert.equal(hub.rev('project:p'), undefined)
  hub.publish('project:p', { n: 0 })
  assert.equal(hub.rev('project:p'), 0)
  hub.publish('project:p', { n: 1 })
  hub.publish('project:p', { n: 1 })
  assert.equal(hub.rev('project:p'), 1, 'an unchanged snapshot keeps the rev')
  hub.drop('project:p')
  assert.equal(hub.rev('project:p'), undefined)
})

test('drop tells each subscriber the topic ended, after forgetting it; others and later topics are untouched', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const hub = new TopicHub()
  hub.publish('project:p', { n: 0 })
  hub.publish('project:q', { n: 0 })
  const a = recorder()
  const b = recorder()
  const other = recorder()
  const plain = { send() {} }
  const throwing = { send() {}, ended() { throw new Error('boom') } }
  hub.subscribe('project:p', a)
  hub.subscribe('project:p', throwing)
  hub.subscribe('project:p', plain)
  hub.subscribe('project:p', b)
  hub.subscribe('project:q', other)
  let revInside
  a.ended = (topic, reason) => { a.ends.push({ topic, reason }); revInside = hub.rev(topic) }
  hub.drop('project:p')
  assert.deepEqual(a.ends, [{ topic: 'project:p', reason: 'deleted' }])
  assert.deepEqual(b.ends, [{ topic: 'project:p', reason: 'deleted' }], 'a throwing subscriber does not stop the others')
  assert.equal(revInside, undefined, 'the topic is already gone when subscribers hear it')
  assert.deepEqual(other.ends, [])
  assert.equal(warn.mock.callCount(), 1)
  hub.drop('project:p')
  assert.equal(a.ends.length, 1, 'dropping an unknown topic tells nobody')
})

test('subscriberCount follows subscribe, unsubscribe and unsubscribeAll', () => {
  const hub = new TopicHub()
  hub.publish('project:p', { a: 1 })
  assert.equal(hub.subscriberCount('project:p'), 0)
  assert.equal(hub.subscriberCount('project:none'), 0)
  const one = recorder()
  const two = recorder()
  hub.subscribe('project:p', one)
  hub.subscribe('project:p', two)
  hub.subscribe('project:p', two)
  assert.equal(hub.subscriberCount('project:p'), 2)
  hub.unsubscribe('project:p', one)
  assert.equal(hub.subscriberCount('project:p'), 1)
  hub.unsubscribeAll(two)
  assert.equal(hub.subscriberCount('project:p'), 0)
})

test('onSubscribe fires once per new subscriber, and a throwing listener is contained', () => {
  const hub = new TopicHub()
  hub.publish('project:p', {})
  const seen = []
  hub.onSubscribe(() => { throw new Error('boom') })
  const stop = hub.onSubscribe((topic) => seen.push(topic))
  const sub = recorder()
  assert.ok(hub.subscribe('project:p', sub))
  hub.subscribe('project:p', sub)
  assert.equal(hub.subscribe('project:missing', sub), undefined)
  assert.deepEqual(seen, ['project:p'])
  stop()
  hub.subscribe('project:p', recorder())
  assert.deepEqual(seen, ['project:p'])
})

test('emit serializes the event frame once, however many subscribers take it', () => {
  const hub = new TopicHub()
  hub.publish('project:p', {})
  const frames = []
  for (let i = 0; i < 3; i++) hub.subscribe('project:p', { send() {}, event: (_e, _p, frame) => (frames.push(frame()), true) })
  hub.subscribe('project:p', { send() {} })
  const payload = { toJSON() { payload.calls += 1; return { x: 1 } }, calls: 0 }
  assert.equal(hub.emit('project:p', 'voice.summary', payload), 3)
  assert.equal(payload.calls, 1)
  assert.deepEqual(frames.map((f) => JSON.parse(f)), Array(3).fill({ type: 'event', event: 'voice.summary', payload: { x: 1 } }))
  assert.equal(hub.eventSubscriberCount('project:p'), 3)
  assert.equal(hub.eventSubscriberCount('project:nope'), 0)
})

test('F1: a subscriber with a view gets the view: its snapshot at subscribe, its patches after, the same rev; others get the full topic', () => {
  const hub = new TopicHub()
  const calls = []
  hub.setView('odd', (topic, snap) => {
    calls.push(topic)
    const items = snap.items.filter((n) => n % 2 === 1)
    return items.length === snap.items.length ? snap : { ...snap, items }
  })
  hub.publish('attention', { items: [1, 2] })
  const full = recorder()
  const viewed = { ...recorder(), view: 'odd' }
  const plain = hub.subscribe('attention', full)
  let state = hub.subscribe('attention', viewed)
  assert.deepEqual(plain.snapshot, { items: [1, 2] })
  assert.deepEqual(state, { snapshot: { items: [1] }, rev: 0 })
  hub.publish('attention', { items: [1, 2, 4] }) // nothing new in the view: an empty patch keeps its rev in step
  hub.publish('attention', { items: [1, 2, 4, 5] })
  assert.deepEqual(viewed.sent.map((p) => [p.rev, p.ops.length > 0]), [[1, false], [2, true]])
  for (const patch of viewed.sent) {
    const outcome = applyStatePatch(state, patch)
    assert.equal(outcome.kind, 'applied')
    state = outcome.state
  }
  assert.deepEqual(state, { snapshot: { items: [1, 5] }, rev: 2 })
  assert.equal(full.sent.length, 2)
  assert.deepEqual(hub.subscribe('attention', { ...recorder(), view: 'odd' }), state, 'a later subscriber with the view starts from the same view state')
  // The view is computed once per publish, not once per subscriber
  const before = calls.length
  hub.publish('attention', { items: [7] })
  assert.equal(calls.length - before, 1)
})

test('F1: an unknown view name gets the full topic; a view stops being computed once nobody uses it', () => {
  const hub = new TopicHub()
  let n = 0
  hub.setView('v', (_t, snap) => {
    n += 1
    return snap
  })
  hub.publish('server', { a: 1 })
  const other = { ...recorder(), view: 'nope' }
  assert.deepEqual(hub.subscribe('server', other).snapshot, { a: 1 })
  const viewed = { ...recorder(), view: 'v' }
  hub.subscribe('server', viewed)
  hub.unsubscribe('server', viewed)
  hub.publish('server', { a: 2 })
  const after = n
  hub.publish('server', { a: 3 })
  assert.equal(n, after, 'no subscriber with the view: not computed')
  assert.equal(other.sent.length, 2)
})

test('F1: a view that throws is logged and its subscribers are dropped, never sent the full topic', () => {
  const hub = new TopicHub()
  let fail = false
  hub.setView('v', (_t, snap) => {
    if (fail) throw new Error('boom')
    return snap
  })
  hub.publish('server', { a: 1 })
  const viewed = { ...recorder(), view: 'v' }
  hub.subscribe('server', viewed)
  fail = true
  const warn = console.warn
  console.warn = () => {}
  try {
    hub.publish('server', { a: 2 })
  } finally {
    console.warn = warn
  }
  assert.equal(viewed.sent.length, 0)
  assert.equal(hub.isSubscribed('server', viewed), false)
})
