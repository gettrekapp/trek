// scripts/typesafePlugin.test.mjs — the typesafe plugin (Workflows W2a): its Jev client against a local stub of
// TypeSafe's systemone API (nothing here reaches TypeSafe), its retries and failures, and its key methods and
// decision provider through the plugin registry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { dispatchV2, isCoreMethod } from '../server/src/v2.ts'
import { createJevClient } from '../plugins/typesafe/server/jev.ts'
import { typesafeServerPlugin } from '../plugins/typesafe/server/index.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { removeDir } from './testPlatform.mjs'

const ANSWER = { choice: 'bug', confidence: 0.8, probabilities: { bug: 0.8, feature: 0.2 } }
const OK = [200, { model: 'jev-2', answers: { decision: ANSWER }, usage: { input_tokens: 120, output_tokens: 3 } }]
const REQUEST = { state: { 'inputs.title': 'Fix crash' }, question: { type: 'choice', instructions: 'What kind?', criteria: { bug: 'a fix', feature: null } } }

/**
 * A stub of the systemone endpoint. `replies` are [status, body] per request in order (the last one repeats);
 * 'hang' holds the request open; a body of { partial: true } sends the headers and part of a body, then holds it. `onRequest` runs as each request arrives.
 */
async function jevStub(t, replies, onRequest = () => {}) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      onRequest(requests.length)
      const reply = replies[Math.min(requests.length, replies.length) - 1]
      if (reply === 'hang') return
      const [status, value] = reply
      res.writeHead(status, { 'content-type': 'application/json' })
      // { partial: true }: the headers and the start of a body, then nothing; { raw }: that text as the body
      if (value?.partial) return res.write('{"answers":')
      res.end(value?.raw !== undefined ? value.raw : JSON.stringify(value))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${server.address().port}/`, requests }
}

const keySlot = (value = 'k1') => ({ get: () => value, set: () => {}, setIfAbsent: () => true })
/** Attempt time limits the test runs out by hand: `signal` is the client's attemptTimeout, `fire()` ends the current attempt's */
function attemptLimits() {
  let current = null
  return {
    signal: () => (current = new AbortController()).signal,
    fire: () => current?.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  }
}

const client = (stub, more = {}) => {
  const waits = []
  const jev = createJevClient({ key: keySlot(), endpoint: stub.url, sleep: async (ms) => { waits.push(ms) }, ...more })
  return { jev, waits }
}

test('Jev client: posts the question to /v1/systemone with the key and jev-latest, and returns the answer and usage', async (t) => {
  const stub = await jevStub(t, [OK])
  const { jev, waits } = client(stub)
  assert.deepEqual(await jev.ask(REQUEST), { answer: ANSWER, usage: { inputTokens: 120, outputTokens: 3 } })
  assert.deepEqual(stub.requests, [{ method: 'POST', url: '/v1/systemone', auth: 'Bearer k1', body: { model: 'jev-latest', state: REQUEST.state, questions: { decision: REQUEST.question } } }])
  assert.deepEqual(waits, [])
})

test('Jev client: retries 429 and 5xx (waiting 1 s, then 4 s), at most 3 tries', async (t) => {
  const limited = await jevStub(t, [[429, {}], OK])
  const one = client(limited)
  assert.equal((await one.jev.ask(REQUEST)).answer.choice, 'bug')
  assert.equal(limited.requests.length, 2)
  assert.deepEqual(one.waits, [1000])

  const overloaded = await jevStub(t, [[529, {}]])
  const two = client(overloaded)
  await assert.rejects(two.jev.ask(REQUEST), { message: 'TypeSafe is overloaded (tried 3 times)' })
  assert.equal(overloaded.requests.length, 3)
  assert.deepEqual(two.waits, [1000, 4000])

  const failing = await jevStub(t, [[500, {}], [503, {}], OK])
  assert.equal((await client(failing).jev.ask(REQUEST)).answer.choice, 'bug')
  assert.equal(failing.requests.length, 3)
})

test('Jev client: 401 and the request errors fail at once, with the API\'s message', async (t) => {
  const rejected = await jevStub(t, [[401, { error: { message: 'bad key' } }]])
  await assert.rejects(client(rejected).jev.ask(REQUEST), { message: 'TypeSafe rejected the key' })
  assert.equal(rejected.requests.length, 1)
  const invalid = await jevStub(t, [[422, { error: { message: 'criteria: needs at least 1 entry' } }]])
  await assert.rejects(client(invalid).jev.ask(REQUEST), { message: 'TypeSafe refused the question: criteria: needs at least 1 entry' })
  assert.equal(invalid.requests.length, 1)
  const tooBig = await jevStub(t, [[413, 'nope']])
  await assert.rejects(client(tooBig).jev.ask(REQUEST), { message: 'TypeSafe refused the question: TypeSafe returned 413' })
  const badRequest = await jevStub(t, [[400, { message: 'state: too many entries' }]])
  await assert.rejects(client(badRequest).jev.ask(REQUEST), { message: 'TypeSafe refused the question: state: too many entries' })
  assert.equal(badRequest.requests.length, 1)
  const notJson = await jevStub(t, [[200, { raw: '<html>oops</html>' }]])
  await assert.rejects(client(notJson).jev.ask(REQUEST), { message: "TypeSafe's reply is not JSON" })
  assert.equal(notJson.requests.length, 1)
  const noAnswer = await jevStub(t, [[200, { answers: {} }]])
  await assert.rejects(client(noAnswer).jev.ask(REQUEST), { message: "TypeSafe's reply has no answer" })
})

test('Jev client: an attempt that takes too long is retried, then fails', async (t) => {
  // each attempt runs out of time once its request has reached the stub, however slow the machine is
  const limit = attemptLimits()
  const stub = await jevStub(t, ['hang'], () => limit.fire())
  const { jev, waits } = client(stub, { timeoutMs: 50, attemptTimeout: limit.signal })
  await assert.rejects(jev.ask(REQUEST), { message: 'TypeSafe did not answer within 0.05 s (tried 3 times)' })
  assert.equal(stub.requests.length, 3)
  assert.deepEqual(waits, [1000, 4000])
})

test('Jev client: a reply without usage counts no tokens', async (t) => {
  const stub = await jevStub(t, [[200, { answers: { decision: ANSWER } }]])
  assert.deepEqual(await client(stub).jev.ask(REQUEST), { answer: ANSWER, usage: { inputTokens: 0, outputTokens: 0 } })
})

test('Jev client: a reply whose body stops coming is timed out and retried', async (t) => {
  // the time limit runs out once the headers are in (while the body is read), and only on the stalled replies:
  // the good second attempt has no limit, so a slow machine can't time it out
  const stalledReply = (stub, limit, stalled) => async (...args) => {
    const res = await fetch(...args)
    if (stalled(stub.requests.length)) limit.fire()
    return res
  }
  const limit = attemptLimits()
  const stub = await jevStub(t, [[200, { partial: true }], OK])
  const { jev, waits } = client(stub, { timeoutMs: 50, attemptTimeout: limit.signal, fetch: stalledReply(stub, limit, (n) => n === 1) })
  assert.equal((await jev.ask(REQUEST)).answer.choice, 'bug')
  assert.equal(stub.requests.length, 2)
  assert.deepEqual(waits, [1000])
  const stuckLimit = attemptLimits()
  const stuck = await jevStub(t, [[200, { partial: true }]])
  const stuckClient = client(stuck, { timeoutMs: 50, attemptTimeout: stuckLimit.signal, fetch: stalledReply(stuck, stuckLimit, () => true) })
  await assert.rejects(stuckClient.jev.ask(REQUEST), { message: 'TypeSafe did not answer within 0.05 s (tried 3 times)' })
  assert.equal(stuck.requests.length, 3)
})

test('Jev client: stopping while an error reply is read says it was stopped', async (t) => {
  const stub = await jevStub(t, [[422, { partial: true }]])
  const controller = new AbortController()
  const fetchThenStop = async (...args) => {
    const res = await fetch(...args)
    setTimeout(() => controller.abort(), 10)
    return res
  }
  const { jev } = client(stub, { fetch: fetchThenStop })
  await assert.rejects(jev.ask(REQUEST, controller.signal), { message: 'the request was stopped' })
  assert.equal(stub.requests.length, 1)
})

test('Jev client: the default wait between tries ends at once when stopped', async (t) => {
  const controller = new AbortController()
  const stub = await jevStub(t, [[429, {}], OK], () => setTimeout(() => controller.abort(), 20))
  const jev = createJevClient({ key: keySlot(), endpoint: stub.url })
  const started = Date.now()
  await assert.rejects(jev.ask(REQUEST, controller.signal), { message: 'the request was stopped' })
  assert.ok(Date.now() - started < 500, 'it did not wait out the 1 s')
  assert.equal(stub.requests.length, 1)
})

test('Jev client: an unreachable TypeSafe is retried, then fails', async (t) => {
  const stub = await jevStub(t, [OK])
  const closed = createServer()
  await new Promise((r) => closed.listen(0, '127.0.0.1', r))
  const port = closed.address().port
  await new Promise((r) => closed.close(r))
  const { jev, waits } = client({ url: `http://127.0.0.1:${port}` })
  await assert.rejects(jev.ask(REQUEST), /^Error: could not reach TypeSafe: .+ \(ECONNREFUSED\) \(tried 3 times\)$/)
  assert.deepEqual(waits, [1000, 4000])
  assert.equal(stub.requests.length, 0)
})

test('Jev client: aborting stops the request and the retries', async (t) => {
  const controller = new AbortController()
  const stub = await jevStub(t, ['hang'], () => controller.abort())
  const { jev, waits } = client(stub)
  await assert.rejects(jev.ask(REQUEST, controller.signal), { message: 'the request was stopped' })
  assert.equal(stub.requests.length, 1)
  assert.deepEqual(waits, [])
  await assert.rejects(jev.ask(REQUEST, controller.signal), { message: 'the request was stopped' }, 'already aborted: nothing is sent')
  assert.equal(stub.requests.length, 1)
})

test('Jev client: without a key nothing is sent', async (t) => {
  const stub = await jevStub(t, [OK])
  const jev = createJevClient({ key: keySlot(null), endpoint: stub.url })
  assert.equal(jev.hasKey(), false)
  await assert.rejects(jev.ask(REQUEST), { message: 'no TypeSafe key is set' })
  assert.equal(stub.requests.length, 0)
  const unreadable = createJevClient({ key: { get: () => { throw new Error('secrets.json cannot be read') }, set() {}, setIfAbsent: () => false } })
  assert.equal(unreadable.hasKey(), false)
})

function fakeProjects(projects) {
  return {
    require: (id) => {
      const p = projects[id]
      if (!p) throw Object.assign(new Error(`No project with id "${id}"`), { code: 'NOT_FOUND' })
      return p
    },
    all: () => Object.values(projects)
  }
}

async function setupRegistry(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-typesafe-plugin-'))
  t.after(() => removeDir(dir))
  const stub = await jevStub(t, [OK])
  const secretsFile = join(dir, 'secrets.json')
  const registry = createPluginRegistry({
    plugins: [typesafeServerPlugin],
    secretsFile,
    dataDir: join(dir, 'data'),
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: fakeProjects({ p1: { id: 'p1', settings: {} }, p2: { id: 'p2', settings: { plugins: { typesafe: { enabled: false } } } } }),
    isCoreMethod,
    coreToolNames: [],
    env: { TREK_TYPESAFE_URL: stub.url }
  })
  const changes = []
  registry.onChanged((m) => changes.push(m.id))
  const call = (method, params) => dispatchV2(method, params, { plugins: registry })
  return { stub, secretsFile, registry, changes, call }
}

test('the typesafe plugin: built in before campsite, on by default, with its key in the secrets file', async (t) => {
  const ids = BUILTIN_SERVER_PLUGINS.map((p) => p.manifest.id)
  assert.equal(ids.at(-2), 'typesafe')
  const s = await setupRegistry(t)
  assert.deepEqual(s.registry.presence(), [{ id: 'typesafe', version: '1.0.0', defaultEnabled: true }])
  assert.deepEqual((await s.call('typesafe.status', {})).result, { hasKey: false })
  assert.equal(s.registry.decisionProvider('p1').available(), false)
  const set = await s.call('typesafe.setKey', { apiKey: '  ts-key \n' })
  assert.deepEqual(set.result, { ok: true })
  assert.equal(JSON.stringify(set).includes('ts-key'), false)
  assert.deepEqual(JSON.parse(readFileSync(s.secretsFile, 'utf8')), { typesafe: 'ts-key' })
  assert.deepEqual((await s.call('typesafe.status', {})).result, { hasKey: true })
  assert.deepEqual(s.changes, ['typesafe'])
  assert.equal(s.stub.requests.length, 0, 'setting the key asks TypeSafe nothing')
  const refused = await s.call('typesafe.setKey', { apiKey: '' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'BAD_REQUEST')
  assert.deepEqual((await s.call('typesafe.clearKey', {})).result, null)
  assert.deepEqual((await s.call('typesafe.status', {})).result, { hasKey: false })
  assert.deepEqual(s.changes, ['typesafe', 'typesafe'])
})

test('the typesafe plugin: its decision provider asks the stub with the stored key, only where the plugin is on', async (t) => {
  const s = await setupRegistry(t)
  await s.call('typesafe.setKey', { apiKey: 'ts-key' })
  const provider = s.registry.decisionProvider('p1')
  assert.equal(provider.id, 'typesafe')
  assert.equal(provider.available(), true)
  assert.deepEqual(await provider.ask(REQUEST), { answer: ANSWER, usage: { inputTokens: 120, outputTokens: 3 } })
  assert.equal(s.stub.requests[0].auth, 'Bearer ts-key')
  assert.equal(s.registry.decisionProvider('p2'), null)
})
