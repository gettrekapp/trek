// scripts/linearPlugin.test.mjs — the Linear plugin (plugin system phase 2; phase 5b's linear.*):
// its methods through dispatchV2 and the registry against a local stub of Linear's API (nothing
// here reaches Linear), plugins.changed, its ticket provider and its workspace setting.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretFile } from '../server/src/secrets.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { dispatchV2, isCoreMethod } from '../server/src/v2.ts'
import { applySettingsPatch } from '../server/src/projects/settings.ts'
import { linearServerPlugin, setupLinear } from '../plugins/linear/server/index.ts'
import { NO_KEY, STATUS_CACHE_MS, createLinearService, detailsFrom, foldStates, issueDetailFrom, memberFor, pullRequestsFrom } from '../plugins/linear/server/linearService.ts'
import { linearTickets, workspaceProblem } from '../plugins/linear/shared/ticket.ts'
import { samePullRequest, ticketPrChips } from '../plugins/linear/shared/prChips.ts'
import { parseTicketWith, ticketView } from '../src/shared/tickets.ts'
import { removeDir } from './testPlatform.mjs'

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-linear-plugin-'))
  t.after(() => removeDir(dir))
  return dir
}

/** A stub of Linear's endpoint: `good-key` is a valid key; issues TOW-1 and TOW-2..TOW-120 exist. */
async function linearStub(t, options = {}) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push({ auth: req.headers.authorization, ...parsed })
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (options.notJson) {
        res.writeHead(400, { 'content-type': 'text/html' })
        return res.end('<html>Bad Request</html>')
      }
      if (options.status) return send(options.status, {})
      if (req.headers.authorization !== 'good-key') return send(401, {})
      if (parsed.query.includes('viewer')) return send(200, { data: { viewer: { name: 'Ada' } } })
      const data = {}
      for (const [alias, id] of Object.entries(parsed.variables)) {
        data[alias] = /^TOW-\d+$/.test(id) ? { identifier: id, title: `Title ${id}`, url: `https://linear.app/x/issue/${id}`, state: { name: 'In Progress', type: 'started', color: '#f00' } } : null
      }
      send(200, { data })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests }
}

async function setup(t, options = {}) {
  const dir = tempDir(t)
  const stub = await linearStub(t, options)
  const secretsFile = join(dir, 'secrets.json')
  const registry = createPluginRegistry({
    plugins: [linearServerPlugin],
    secretsFile,
    dataDir: join(dir, 'data'),
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: options.projects ?? {
      require: () => {
        throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
      }
    },
    isCoreMethod,
    coreToolNames: [],
    env: { TREK_SERVER_LINEAR_URL: stub.url }
  })
  const changes = []
  registry.onChanged((m) => changes.push(m.id))
  const call = (method, params) => dispatchV2(method, params, { plugins: registry })
  return { dir, stub, secretsFile, registry, changes, call }
}

const refused = (res, code) => {
  assert.equal(res.ok, false, JSON.stringify(res))
  assert.equal(res.error.code, code, res.error.message)
}

test('the Linear plugin registers as linear, with its legacy capability', async (t) => {
  const s = await setup(t)
  assert.deepEqual(s.registry.presence(), [{ id: 'linear', version: '1.0.0', defaultEnabled: true }])
  assert.deepEqual(s.registry.legacyCapabilities(), ['linear'])
  assert.equal(s.registry.settingRules.kind('linearWorkspace'), 'string')
})

test('linear.setKey checks the key with Linear, stores it 0600 and never sends it back', async (t) => {
  const s = await setup(t)
  assert.deepEqual((await s.call('linear.status', {})).result, { hasKey: false })
  // Without a key, no lookup and no request.
  assert.deepEqual((await s.call('linear.issues', { ids: ['TOW-1'] })).result, [])
  assert.equal(s.stub.requests.length, 0)
  const rejected = await s.call('linear.setKey', { apiKey: 'bad-key' })
  assert.deepEqual(rejected.result, { ok: false, error: 'Linear rejected the API key' })
  assert.deepEqual((await s.call('linear.status', {})).result, { hasKey: false })
  const set = await s.call('linear.setKey', { apiKey: '  good-key \n' })
  assert.deepEqual(set.result, { ok: true, user: 'Ada' })
  assert.equal(JSON.stringify(set).includes('good-key'), false)
  assert.deepEqual((await s.call('linear.status', {})).result, { hasKey: true })
  if (process.platform !== 'win32') assert.equal(statSync(s.secretsFile).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(s.secretsFile, 'utf8')), { linear: 'good-key' })
  assert.deepEqual((await s.call('linear.clearKey', {})).result, null)
  assert.deepEqual((await s.call('linear.status', {})).result, { hasKey: false })
})

test('linear.setKey ifAbsent (the hand-over) stores the key unchecked, and keeps a stored one', async (t) => {
  const s = await setup(t)
  assert.deepEqual((await s.call('linear.setKey', { apiKey: 'app-key', ifAbsent: true })).result, { ok: true, user: '' })
  const again = await s.call('linear.setKey', { apiKey: 'other-key', ifAbsent: true })
  assert.deepEqual(again.result, { ok: false, error: 'This server already has a key; it was kept', present: true })
  assert.equal(s.stub.requests.length, 0)
  assert.deepEqual(JSON.parse(readFileSync(s.secretsFile, 'utf8')), { linear: 'app-key' })
})

test('linear.issues looks the ids up in batches of 50 and leaves out unknown and malformed ids', async (t) => {
  const s = await setup(t)
  await s.call('linear.setKey', { apiKey: 'good-key' })
  const lookups = s.stub.requests.length
  const ids = [...Array.from({ length: 60 }, (_, i) => `TOW-${i + 1}`), 'TOW-1', 'nope', 'ABC-9']
  const res = await s.call('linear.issues', { ids })
  assert.equal(res.ok, true)
  assert.equal(res.result.length, 60)
  assert.deepEqual(res.result[0], { identifier: 'TOW-1', title: 'Title TOW-1', url: 'https://linear.app/x/issue/TOW-1', status: 'In Progress', statusType: 'started', statusColor: '#f00' })
  const sent = s.stub.requests.slice(lookups)
  assert.deepEqual(sent.map((r) => Object.keys(r.variables).length), [50, 11])
  assert.equal(sent.every((r) => r.auth === 'good-key'), true)
})

test('linear.*: a Linear that fails is TOOL_ERROR; bad arguments are BAD_REQUEST before any request', async (t) => {
  const s = await setup(t, { status: 500 })
  assert.deepEqual((await s.call('linear.setKey', { apiKey: 'good-key' })).result, { ok: false, error: 'Linear API returned 500' })
  createSecretFile(s.secretsFile).set('linear', 'good-key')
  refused(await s.call('linear.issues', { ids: ['TOW-1'] }), 'TOOL_ERROR')
  const sent = s.stub.requests.length
  refused(await s.call('linear.setKey', { apiKey: 'has space' }), 'BAD_REQUEST')
  refused(await s.call('linear.setKey', { apiKey: '' }), 'BAD_REQUEST')
  refused(await s.call('linear.setKey', { apiKey: 'k', ifAbsent: 'yes' }), 'BAD_REQUEST')
  refused(await s.call('linear.issues', { ids: 'TOW-1' }), 'BAD_REQUEST')
  refused(await s.call('linear.issues', { ids: Array.from({ length: 501 }, () => 'TOW-1') }), 'BAD_REQUEST')
  refused(await s.call('linear.issues', { ids: [1] }), 'BAD_REQUEST')
  assert.equal(s.stub.requests.length, sent)
  const notJson = await setup(t, { notJson: true })
  assert.deepEqual((await notJson.call('linear.setKey', { apiKey: 'good-key' })).result, { ok: false, error: 'Linear API returned 400' })
})

test('linear.setKey with an unreadable secrets file is TOOL_ERROR before any request, with or without ifAbsent', async (t) => {
  const s = await setup(t)
  mkdirSync(s.secretsFile, { recursive: true })
  for (const ifAbsent of [false, true]) {
    const res = await s.call('linear.setKey', { apiKey: 'good-key', ifAbsent })
    refused(res, 'TOOL_ERROR')
    assert.match(res.error.message, /cannot be read/)
  }
  assert.equal(s.stub.requests.length, 0)
})

test('plugins.changed: a stored key and a cleared key say so; a refused or kept key, and reads, do not', async (t) => {
  const s = await setup(t)
  await s.call('linear.setKey', { apiKey: 'bad-key' })
  assert.deepEqual(s.changes, [])
  await s.call('linear.setKey', { apiKey: 'good-key' })
  await s.call('linear.setKey', { apiKey: 'other', ifAbsent: true })
  await s.call('linear.clearKey', {})
  await s.call('linear.status', {})
  assert.deepEqual(s.changes, ['linear', 'linear'])
})

test("the ticket provider: Linear identifiers and issue URLs (implying the workspace), links from the issue or the workspace", () => {
  assert.equal(linearTickets.owns('TOW-1'), true)
  for (const id of ['tow-1', '12', 'TOW-', '-1']) assert.equal(linearTickets.owns(id), false, id)
  assert.deepEqual(linearTickets.parse('https://linear.app/acme/issue/tow-12/x'), { ticketId: 'TOW-12', settings: { linearWorkspace: 'acme' } })
  assert.deepEqual(linearTickets.parse('tow-9'), { ticketId: 'TOW-9' })
  assert.equal(linearTickets.parse('123'), null)
  assert.equal(linearTickets.parse('https://linear.app/a%20b/issue/TOW-1'), null)
  assert.equal(linearTickets.parse('https://linear.app/a.b/issue/TOW-1'), null)
  assert.equal(linearTickets.parse(`https://linear.app/${'a'.repeat(201)}/issue/TOW-1`), null)
  assert.deepEqual(linearTickets.parse('https://linear.app/my_team-1/issue/TOW-1'), { ticketId: 'TOW-1', settings: { linearWorkspace: 'my_team-1' } })
  assert.equal(linearTickets.label('TOW-1'), 'TOW-1')
  assert.equal(linearTickets.url({ linearWorkspace: 'acme' }, 'TOW-1'), 'https://linear.app/acme/issue/TOW-1')
  assert.equal(linearTickets.url({}, 'TOW-1'), null)
  assert.equal(linearTickets.url({ linearWorkspace: 'a' }, 'TOW-1', { title: 't', status: 's', statusColor: '#000', url: 'https://x' }), 'https://x')
  assert.equal(linearTickets.linkSetting.key, 'linearWorkspace')
  assert.deepEqual(parseTicketWith([linearTickets], ' https://linear.app/acme/issue/TOW-3 '), { ticketId: 'TOW-3', settings: { linearWorkspace: 'acme' }, providerId: 'linear' })
  assert.deepEqual(ticketView([linearTickets], { linearWorkspace: 'acme' }, 'TOW-3'), { label: 'TOW-3', url: 'https://linear.app/acme/issue/TOW-3', providerId: 'linear' })
})

test('the workspace setting: a slug, checked as the plugin\'s', async (t) => {
  assert.equal(workspaceProblem('my_team-1'), null)
  assert.match(workspaceProblem('a.b'), /slug/)
  assert.match(workspaceProblem('x'.repeat(201)), /slug/)
  const s = await setup(t)
  assert.deepEqual(applySettingsPatch({}, { linearWorkspace: 'acme' }, s.registry.settingRules), { linearWorkspace: 'acme' })
  assert.throws(() => applySettingsPatch({}, { linearWorkspace: 'a b' }, s.registry.settingRules), /settings\.linearWorkspace: must be a Linear workspace slug/)
})

// ---- Workflows W3b: statuses and Set ticket status ----------------------------------------------

/** Two teams' workflow states (ENG and OPS), in the order Linear lists them; `id` is the state's id */
const STATES = [
  { id: 'e-backlog', name: 'Backlog', type: 'backlog', color: '#bbbbbb', position: 0, team: { key: 'ENG' } },
  { id: 'e-todo', name: 'Todo', type: 'unstarted', color: '#cccccc', position: 1, team: { key: 'ENG' } },
  { id: 'e-progress', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2, team: { key: 'ENG' } },
  { id: 'e-review', name: 'In Review', type: 'started', color: '#5e6ad2', position: 3, team: { key: 'ENG' } },
  { id: 'e-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4, team: { key: 'ENG' } },
  { id: 'e-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5, team: { key: 'ENG' } },
  { id: 'o-triage', name: 'Triage', type: 'triage', color: '#fc7840', position: 0, team: { key: 'OPS' } },
  { id: 'o-done', name: 'Done', type: 'completed', color: '#00ff00', position: 2, team: { key: 'OPS' } },
  { id: 'o-progress', name: 'In Progress', type: 'started', color: '#eeeeee', position: 1, team: { key: 'OPS' } },
  { id: 'o-todo', name: 'Todo', type: 'unstarted', color: '#dddddd', position: 0, team: { key: 'OPS' } }
]

/**
 * A stub of Linear for the workflows' calls: `good-key` is the key; `workflowStates` paged `perPage`
 * at a time (whatever `first` asks); issues ENG-1 (In Progress) and OPS-2 (Todo); `issueUpdate`
 * moves an issue (or answers success: false with `updateFails`); `statesError` answers the states
 * query with a GraphQL error. W3c: the batch look-up (`$i0`, `$i1` …) answers each issue's state with its
 * id, a missing one as null with Linear's "Entity not found" error beside the data; `batchError` answers
 * it with no data, `batchNulls` with every alias null beside that error. `aliasError` nulls the last alias with that
 * error on its path; `nonNullIssue` answers a batch holding a missing issue with no data at all (as Linear would were
 * `issue(id:)` non-null); `batchRaw` answers the batch with that body as it is.
 */
async function linearWritesStub(t, { perPage = 250, updateFails = false, statesError, batchError, batchNulls, aliasError, nonNullIssue = false, batchRaw } = {}) {
  const requests = []
  const issues = { 'ENG-1': { id: 'uuid-eng-1', team: 'ENG', state: 'e-progress' }, 'OPS-2': { id: 'uuid-ops-2', team: 'OPS', state: 'o-todo' } }
  const stateName = (id) => STATES.find((st) => st.id === id).name
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push({ auth: req.headers.authorization, ...parsed })
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.headers.authorization !== 'good-key') return send(401, {})
      const v = parsed.variables ?? {}
      if (parsed.query.includes('issueUpdate')) {
        if (updateFails) return send(200, { data: { issueUpdate: { success: false, issue: null } } })
        const issue = Object.values(issues).find((i) => i.id === v.id)
        issue.state = v.stateId
        return send(200, { data: { issueUpdate: { success: true, issue: { state: { name: stateName(issue.state) } } } } })
      }
      if (parsed.query.includes('workflowStates')) {
        if (statesError) return send(200, { data: null, errors: [{ message: statesError }] })
        const start = v.after ? Number(v.after) : 0
        const page = STATES.slice(start, start + perPage).map(({ id, ...rest }) => rest)
        const end = start + page.length
        return send(200, { data: { workflowStates: { nodes: page, pageInfo: { hasNextPage: end < STATES.length, endCursor: String(end) } } } })
      }
      if ('i0' in v) {
        if (batchError) return send(200, { data: null, errors: [{ message: batchError }] })
        if (batchRaw !== undefined) return send(200, batchRaw)
        if (nonNullIssue && Object.values(v).some((id) => !issues[id])) {
          return send(200, { data: null, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.', path: ['i0'] }] })
        }
        const data = {}
        const errors = batchNulls ? [{ message: batchNulls }] : []
        for (const [alias, id] of Object.entries(v)) {
          const found = batchNulls ? undefined : issues[id]
          data[alias] = found ? { identifier: id, state: { id: found.state, name: stateName(found.state) } } : null
          if (!found && !batchNulls) errors.push({ message: 'Entity not found: Issue - Could not find referenced Issue.', path: [alias] })
        }
        if (aliasError) {
          const last = `i${Object.keys(v).length - 1}`
          data[last] = null
          errors.push({ message: aliasError, path: [last] })
        }
        return send(200, errors.length > 0 ? { data, errors } : { data })
      }
      const issue = issues[v.id]
      if (!issue) return send(200, { data: null, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] })
      const team = { key: issue.team, states: { nodes: STATES.filter((st) => st.team.key === issue.team).map((st) => ({ id: st.id, name: st.name })) } }
      send(200, { data: { issue: { id: issue.id, state: { name: stateName(issue.state) }, team } } })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const of = (word) => requests.filter((r) => r.query.includes(word))
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests, issues, of }
}

/** A key slot in memory */
const slotWith = (key) => {
  let stored = key
  return { get: () => stored, set: (v) => (stored = v), setIfAbsent: (v) => (stored ? false : ((stored = v), true)) }
}

/** The Linear plugin's ticket writer over the stub, with a host that has only what setupLinear asks */
const writerOver = (url, key = 'good-key') => setupLinear({ secret: () => slotWith(key), testEndpoint: () => url, changed() {} }).ticketWriter

const EXPECTED_STATUSES = [
  { name: 'Backlog', kind: 'backlog', color: '#bbbbbb', teams: ['ENG'] },
  { name: 'Todo', kind: 'unstarted', color: '#cccccc', teams: ['ENG', 'OPS'] },
  { name: 'In Progress', kind: 'started', color: '#f2c94c', teams: ['ENG', 'OPS'] },
  { name: 'In Review', kind: 'started', color: '#5e6ad2', teams: ['ENG'] },
  { name: 'Done', kind: 'completed', color: '#5e6ad2', teams: ['ENG', 'OPS'] },
  { name: 'Canceled', kind: 'canceled', color: '#95a2b3', teams: ['ENG'] },
  { name: 'Triage', kind: 'triage', color: '#fc7840', teams: ['OPS'] }
]

test('foldStates (W3b): one choice per exact name, its teams, the first one\'s kind and color; by kind, then position', () => {
  assert.deepEqual(foldStates(STATES), EXPECTED_STATUSES)
  assert.deepEqual(
    foldStates([{ name: 'in review', type: 'started', position: 9, team: { key: 'X' } }, { name: 'In Review', type: 'started', position: 1, team: { key: 'Y' } }]).map((c) => c.name),
    ['In Review', 'in review'],
    'names are exact: case makes another status'
  )
  assert.deepEqual(foldStates([null, 'x', { name: '' }, { name: 'n'.repeat(101), type: 'started' }, { name: 'Odd' }]), [{ name: 'Odd', teams: [] }])
})

test('the Linear plugin offers a ticket writer with its tickets\' id, on where the plugin is on', async (t) => {
  const project = { id: 'p1', settings: {}, repositories: [], globalSessions: [] }
  const s = await setup(t, { projects: { require: () => project, all: () => [project] } })
  assert.deepEqual(s.registry.ticketWriters('p1').map((w) => w.id), ['linear'])
  const writer = s.registry.ticketWriters('p1')[0]
  assert.equal(typeof writer.listStatuses, 'function')
  assert.equal(typeof writer.setStatus, 'function')
})

test('listStatuses (W3b): every team\'s states folded by name, paged, with the key; read again only after 60 s or with another key', async (t) => {
  const stub = await linearWritesStub(t, { perPage: 3 })
  let clock = 1_000
  const slot = slotWith('good-key')
  const linear = createLinearService({ key: slot, endpoint: stub.url, now: () => clock })
  assert.deepEqual(await linear.workflowStates(), EXPECTED_STATUSES)
  assert.deepEqual(stub.of('workflowStates').map((r) => r.variables), [
    { first: 250, after: null },
    { first: 250, after: '3' },
    { first: 250, after: '6' },
    { first: 250, after: '9' }
  ])
  assert.equal(stub.requests.every((r) => r.auth === 'good-key'), true)
  const copy = await linear.workflowStates()
  copy[0].teams.push('MUTATED')
  assert.equal(stub.of('workflowStates').length, 4, 'cached')
  assert.deepEqual((await linear.workflowStates())[0].teams, ['ENG'], "a caller's change doesn't reach the cache")
  clock += STATUS_CACHE_MS
  await linear.workflowStates()
  assert.equal(stub.of('workflowStates').length, 8, 'read again after 60 s')
  slot.set('other-key')
  await assert.rejects(linear.workflowStates(), (e) => e.code === 'UPSTREAM')
  assert.equal(stub.of('workflowStates').length, 9, 'another key is never served the cache')
})

test('listStatuses (W3b): at most 4 pages', async (t) => {
  const stub = await linearWritesStub(t, { perPage: 2 })
  const statuses = await writerOver(stub.url).listStatuses()
  assert.equal(stub.of('workflowStates').length, 4)
  assert.equal(statuses.some((c) => c.name === 'Todo' && c.teams.includes('OPS')), false, 'the fifth page is not read')
})

test('setStatus (W3b): by exact name in the issue\'s own team; the status before and after; no write when it is already there', async (t) => {
  const stub = await linearWritesStub(t)
  const writer = writerOver(stub.url)
  assert.deepEqual(await writer.setStatus('ENG-1', 'In Review'), { previous: 'In Progress', status: 'In Review', changed: true })
  assert.deepEqual(stub.of('issueUpdate').map((r) => r.variables), [{ id: 'uuid-eng-1', stateId: 'e-review' }])
  assert.equal(stub.issues['ENG-1'].state, 'e-review')
  assert.deepEqual(await writer.setStatus('ENG-1', 'In Review'), { previous: 'In Review', status: 'In Review', changed: false })
  assert.equal(stub.of('issueUpdate').length, 1, 'already there: nothing written')
  assert.deepEqual(await writer.setStatus('OPS-2', 'In Progress'), { previous: 'Todo', status: 'In Progress', changed: true })
  assert.deepEqual(stub.of('issueUpdate').at(-1).variables, { id: 'uuid-ops-2', stateId: 'o-progress' }, "OPS's own In Progress")
})

test('setStatus (W3b): a team without the status, a case that differs, an unknown issue are NOT_FOUND; a bad id or no name is BAD_REQUEST before any request', async (t) => {
  const stub = await linearWritesStub(t)
  const writer = writerOver(stub.url)
  await assert.rejects(writer.setStatus('OPS-2', 'In Review'), (e) => e.code === 'NOT_FOUND' && e.message === 'OPS has no status named In Review')
  await assert.rejects(writer.setStatus('ENG-1', 'in review'), (e) => e.code === 'NOT_FOUND' && e.message === 'ENG has no status named in review')
  await assert.rejects(writer.setStatus('ENG-404', 'Done'), (e) => e.code === 'NOT_FOUND' && e.message === "Linear has no issue ENG-404 (or the API key can't see it)")
  assert.equal(stub.of('issueUpdate').length, 0)
  const sent = stub.requests.length
  await assert.rejects(writer.setStatus('eng-1', 'Done'), (e) => e.code === 'BAD_REQUEST' && e.message === 'eng-1 is not a Linear issue id')
  await assert.rejects(writer.setStatus('ENG-1', '  '), (e) => e.code === 'BAD_REQUEST')
  assert.equal(stub.requests.length, sent)
})

test('W3b: no key is NOT_CONFIGURED, with no request; Linear failing is UPSTREAM "Linear: …", cut to 500 characters, never the key', async (t) => {
  const stub = await linearWritesStub(t)
  const none = writerOver(stub.url, null)
  await assert.rejects(none.listStatuses(), (e) => e.code === 'NOT_CONFIGURED' && e.message === NO_KEY)
  await assert.rejects(none.setStatus('ENG-1', 'Done'), (e) => e.code === 'NOT_CONFIGURED' && e.message === 'Linear has no API key: add it in Settings → Plugins → Linear')
  assert.equal(stub.requests.length, 0)
  const rejected = writerOver(stub.url, 'secret-bad-key')
  await assert.rejects(rejected.setStatus('ENG-1', 'Done'), (e) => e.code === 'UPSTREAM' && e.message === 'Linear rejected the API key' && !e.message.includes('secret-bad-key'))
  const failing = writerOver((await linearWritesStub(t, { updateFails: true })).url)
  await assert.rejects(failing.setStatus('ENG-1', 'Done'), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: the status was not changed')
  const limited = writerOver((await linearWritesStub(t, { statesError: 'Rate limit exceeded' })).url)
  await assert.rejects(limited.listStatuses(), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Rate limit exceeded')
  const long = writerOver((await linearWritesStub(t, { statesError: 'x'.repeat(2000) })).url)
  await assert.rejects(long.listStatuses(), (e) => e.code === 'UPSTREAM' && e.message.length === 500 && e.message.endsWith('…'))
  const down = writerOver((await linearStub(t, { status: 503 })).url)
  await assert.rejects(down.listStatuses(), (e) => e.code === 'UPSTREAM' && e.message === 'Linear API returned 503')
})

test('W3b: the caller\'s abort reaches the request and comes back as it was, not as UPSTREAM', async (t) => {
  const stub = await linearWritesStub(t)
  const writer = writerOver(stub.url)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(writer.setStatus('ENG-1', 'Done', ac.signal), (e) => e.code !== 'UPSTREAM' && e.name === 'AbortError')
  await assert.rejects(writer.listStatuses(ac.signal), (e) => e.code !== 'UPSTREAM')
  assert.equal(stub.of('issueUpdate').length, 0)
})

test('listStatuses (W3b): two cold calls share one read; the cache keeps no key', async (t) => {
  const stub = await linearWritesStub(t, { perPage: 3 })
  const linear = createLinearService({ key: slotWith('good-key'), endpoint: stub.url })
  const [a, b] = await Promise.all([linear.workflowStates(), linear.workflowStates()])
  assert.deepEqual(a, EXPECTED_STATUSES)
  assert.deepEqual(b, EXPECTED_STATUSES)
  a[0].teams.push('MUTATED')
  assert.deepEqual(b[0].teams, ['ENG'], 'each caller has its own copy')
  assert.equal(stub.of('workflowStates').length, 4, 'one read of 4 pages, not two')
})

test('listStatuses (W3b): one caller aborting does not fail another sharing the read', async (t) => {
  const stub = await linearWritesStub(t)
  const linear = createLinearService({ key: slotWith('good-key'), endpoint: stub.url })
  const ac = new AbortController()
  const first = linear.workflowStates(ac.signal)
  const second = linear.workflowStates()
  ac.abort()
  await assert.rejects(first, (e) => e.name === 'AbortError')
  assert.deepEqual(await second, EXPECTED_STATUSES)
})

test("W3b: Linear not answering in time reads \"Linear didn't answer in … s\"", async (t) => {
  const server = createServer(() => {}) // never answers
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const linear = createLinearService({ key: slotWith('good-key'), endpoint: `http://127.0.0.1:${server.address().port}/graphql`, timeoutMs: 100 })
  await assert.rejects(linear.workflowStates(), (e) => e.code === 'UPSTREAM' && e.message === "Linear didn't answer in 0.1 s")
  await assert.rejects(linear.setStatus('ENG-1', 'Done'), (e) => e.code === 'UPSTREAM' && e.message === "Linear didn't answer in 0.1 s")
})

// ---- Workflows W3c: statusesOf (the ticket watcher's read) ----------------------------------------

/** The batch look-ups statusesOf sent (its query reads the state's id; the chips' does not) */
const statusReads = (stub) => stub.of('state { id name }')

test('statusesOf (W3c): the issues\' states with their ids, keyed by the ids asked, in batches of 50; unknown and malformed ids left out', async (t) => {
  const stub = await linearWritesStub(t)
  const writer = writerOver(stub.url)
  const missing = Array.from({ length: 58 }, (_, i) => `ENG-${100 + i}`)
  const answer = await writer.statusesOf(['ENG-1', 'OPS-2', 'ENG-1', 'eng-1', 'nope', 42, ...missing])
  assert.deepEqual(answer, { 'ENG-1': { status: 'In Progress', statusId: 'e-progress' }, 'OPS-2': { status: 'Todo', statusId: 'o-todo' } })
  assert.deepEqual(statusReads(stub).map((r) => Object.keys(r.variables).length), [50, 10], 'ENG-1 once; eng-1, nope and 42 never sent')
  assert.equal(statusReads(stub)[0].variables.i0, 'ENG-1')
  assert.equal(stub.requests.every((r) => r.auth === 'good-key'), true)
  assert.equal(stub.of('issueUpdate').length, 0, 'a read only')
  // No cache: a second call reads again and sees a change
  stub.issues['ENG-1'].state = 'e-review'
  assert.deepEqual(await writer.statusesOf(['ENG-1']), { 'ENG-1': { status: 'In Review', statusId: 'e-review' } })
  assert.equal(statusReads(stub).length, 3)
  assert.deepEqual(await writer.statusesOf([]), {}, 'nothing to ask: no request')
  assert.equal(statusReads(stub).length, 3)
})

test("statusesOf (W3c): the chips' look-up is unchanged (no state id)", async (t) => {
  const stub = await linearStub(t)
  const linear = createLinearService({ key: slotWith('good-key'), endpoint: stub.url })
  await linear.issues(['TOW-1'])
  assert.equal(stub.requests[0].query, 'query ($i0: String!) {\ni0: issue(id: $i0) { identifier title url state { name type color } }\n}')
  await linear.statusesOf(['TOW-1'])
  assert.equal(stub.requests[1].query, 'query ($i0: String!) {\ni0: issue(id: $i0) { identifier state { id name } }\n}')
})

test('statusesOf (W3c): no key is NOT_CONFIGURED with no request; Linear failing is UPSTREAM; the caller\'s abort comes back as it was', async (t) => {
  const stub = await linearWritesStub(t)
  await assert.rejects(writerOver(stub.url, null).statusesOf(['ENG-1']), (e) => e.code === 'NOT_CONFIGURED' && e.message === NO_KEY)
  await assert.rejects(writerOver(stub.url, null).statusesOf([]), (e) => e.code === 'NOT_CONFIGURED', 'no key, even with nothing to ask')
  assert.equal(stub.requests.length, 0)
  await assert.rejects(writerOver(stub.url, 'secret-bad-key').statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear rejected the API key' && !e.message.includes('secret-bad-key'))
  const limited = writerOver((await linearWritesStub(t, { batchError: 'Rate limit exceeded' })).url)
  await assert.rejects(limited.statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Rate limit exceeded')
  const nulls = writerOver((await linearWritesStub(t, { batchNulls: 'Rate limit exceeded' })).url)
  await assert.rejects(nulls.statusesOf(['ENG-1', 'OPS-2']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Rate limit exceeded', 'every alias null beside a failure: not "all gone"')
  const down = writerOver((await linearStub(t, { status: 503 })).url)
  await assert.rejects(down.statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear API returned 503')
  const sent = statusReads(stub).length
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(writerOver(stub.url).statusesOf(['ENG-1'], ac.signal), (e) => e.code !== 'UPSTREAM' && e.name === 'AbortError')
  assert.equal(statusReads(stub).length, sent, 'an aborted read sends nothing')
  await assert.rejects(writerOver(stub.url).statusesOf('ENG-1'), (e) => e.code === 'BAD_REQUEST')
})

test("statusesOf (W3c): an abort while Linear thinks rejects at once as it came; Linear not answering in time is UPSTREAM", async (t) => {
  const server = createServer(() => {}) // never answers
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${server.address().port}/graphql`
  const slow = createLinearService({ key: slotWith('good-key'), endpoint: url, timeoutMs: 100 })
  await assert.rejects(slow.statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM' && e.message === "Linear didn't answer in 0.1 s")
  const patient = createLinearService({ key: slotWith('good-key'), endpoint: url, timeoutMs: 60_000 })
  const ac = new AbortController()
  const read = patient.statusesOf(['ENG-1'], ac.signal)
  setTimeout(() => ac.abort(), 50)
  await assert.rejects(read, (e) => e.code !== 'UPSTREAM' && e.name === 'AbortError')
})

test('the Linear plugin\'s ticket writer reads statuses (W3c)', async (t) => {
  const project = { id: 'p1', settings: {}, repositories: [], globalSessions: [] }
  const s = await setup(t, { projects: { require: () => project, all: () => [project] } })
  assert.equal(typeof s.registry.ticketWriters('p1')[0].statusesOf, 'function')
})

test('statusesOf (W3c): a null alias with an error other than "not found" is UPSTREAM, not a missing ticket', async (t) => {
  const stub = await linearWritesStub(t, { aliasError: 'Internal server error' })
  await assert.rejects(writerOver(stub.url).statusesOf(['ENG-1', 'OPS-2']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Internal server error')
  // An error tied to no alias is a failure too, even with every alias answered
  const unpinned = await linearWritesStub(t, { batchRaw: { data: { i0: { identifier: 'ENG-1', state: { id: 'e-progress', name: 'In Progress' } } }, errors: [{ message: 'Something went wrong' }] } })
  await assert.rejects(writerOver(unpinned.url).statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Something went wrong')
  // A "not found" that only contains the words, not Linear's own error, is no excuse
  const vague = await linearWritesStub(t, { batchRaw: { data: { i0: null }, errors: [{ message: 'Team not found in cache', path: ['i0'] }] } })
  await assert.rejects(writerOver(vague.url).statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM')
  // A null alias with no error at all is left out
  const quiet = await linearWritesStub(t, { batchRaw: { data: { i0: null } } })
  assert.deepEqual(await writerOver(quiet.url).statusesOf(['ENG-1']), {})
})

test('statusesOf (W3c): a batch Linear answers with no data because one issue is missing is asked again one id at a time', async (t) => {
  const stub = await linearWritesStub(t, { nonNullIssue: true })
  const answer = await writerOver(stub.url).statusesOf(['ENG-1', 'ENG-404'])
  assert.deepEqual(answer, { 'ENG-1': { status: 'In Progress', statusId: 'e-progress' } })
  assert.deepEqual(statusReads(stub).map((r) => Object.values(r.variables)), [['ENG-1', 'ENG-404'], ['ENG-1'], ['ENG-404']])
  // No data with any other error is UPSTREAM, with no retry
  const limited = await linearWritesStub(t, { batchRaw: { data: null, errors: [{ message: 'Entity not found: Issue' }, { message: 'Rate limit exceeded' }] } })
  await assert.rejects(writerOver(limited.url).statusesOf(['ENG-1', 'OPS-2']), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Rate limit exceeded')
  assert.equal(statusReads(limited).length, 1)
})

test('statusesOf (W3c): a malformed reply is UPSTREAM', async (t) => {
  for (const batchRaw of [{ data: {}, errors: 'oops' }, { data: {}, errors: [{ message: 42 }] }, { data: {}, errors: [null] }, { data: null }]) {
    const stub = await linearWritesStub(t, { batchRaw })
    await assert.rejects(writerOver(stub.url).statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM', JSON.stringify(batchRaw))
  }
})

/** Adds issues ENG-100 … to a writes stub, all In Progress; returns their ids */
function addIssues(stub, count) {
  const ids = Array.from({ length: count }, (_, i) => `ENG-${100 + i}`)
  for (const id of ids) stub.issues[id] = { id: `uuid-${id}`, team: 'ENG', state: 'e-progress' }
  return ids
}

test('statusesOf (W3c): one missing ticket in a batch Linear answers with no data costs a few requests, by halves', async (t) => {
  const stub = await linearWritesStub(t, { nonNullIssue: true })
  const present = addIssues(stub, 49)
  const ids = [...present.slice(0, 20), 'ENG-404', ...present.slice(20)]
  const answer = await writerOver(stub.url).statusesOf(ids)
  assert.deepEqual(Object.keys(answer).sort(), [...present].sort())
  assert.equal(answer['ENG-100'].statusId, 'e-progress')
  assert.ok(statusReads(stub).length <= 13, `${statusReads(stub).length} requests`)
})

test('statusesOf (W3c): a ticket Linear said is missing is asked alone for 10 minutes, then forgotten once it answers', async (t) => {
  for (const nonNullIssue of [true, false]) {
    const stub = await linearWritesStub(t, { nonNullIssue })
    let clock = 1_000_000
    const linear = createLinearService({ key: slotWith('good-key'), endpoint: stub.url, now: () => clock })
    const ids = ['ENG-1', 'ENG-404', 'OPS-2', 'ENG-405']
    const reads = () => statusReads(stub).length
    const expected = { 'ENG-1': { status: 'In Progress', statusId: 'e-progress' }, 'OPS-2': { status: 'Todo', statusId: 'o-todo' } }
    assert.deepEqual(await linear.statusesOf(ids), expected)
    let before = reads()
    assert.deepEqual(await linear.statusesOf(ids), expected)
    assert.equal(reads() - before, 3, 'steady state: 1 batch + 2 missing alone')
    assert.deepEqual(statusReads(stub).slice(before).map((r) => Object.values(r.variables)).sort(), [['ENG-1', 'OPS-2'], ['ENG-404'], ['ENG-405']].sort())
    // A remembered ticket that comes back is answered and forgotten
    stub.issues['ENG-404'] = { id: 'uuid-eng-404', team: 'ENG', state: 'e-review' }
    before = reads()
    assert.deepEqual(await linear.statusesOf(ids), { ...expected, 'ENG-404': { status: 'In Review', statusId: 'e-review' } })
    assert.equal(reads() - before, 3)
    before = reads()
    await linear.statusesOf(ids)
    assert.equal(reads() - before, 2, 'ENG-404 back in the batch; ENG-405 still alone')
    // After 10 minutes unseen, a missing ticket goes back into the batch
    clock += 600_000
    before = reads()
    await linear.statusesOf(['ENG-1', 'ENG-405'])
    assert.deepEqual(statusReads(stub)[before].variables, { i0: 'ENG-1', i1: 'ENG-405' }, `nonNullIssue ${nonNullIssue}`)
  }
})

test('statusesOf (W3c): an alias left out of the reply, or an issue with no status name, is UPSTREAM', async (t) => {
  for (const batchRaw of [{ data: {} }, { data: { i0: { identifier: 'ENG-1', state: { id: 'x' } } } }, { data: { i0: { identifier: 'ENG-1' } } }, { data: { i0: 'ENG-1' } }]) {
    const stub = await linearWritesStub(t, { batchRaw })
    await assert.rejects(writerOver(stub.url).statusesOf(['ENG-1']), (e) => e.code === 'UPSTREAM', JSON.stringify(batchRaw))
  }
})

test('statusesOf (W3c): an abort between the halves sends no more requests', async (t) => {
  const stub = await linearWritesStub(t, { nonNullIssue: true })
  const ac = new AbortController()
  let calls = 0
  const buffered = async (url, init) => {
    const res = await fetch(url, init)
    const text = await res.text()
    if (++calls === 1) ac.abort()
    return new Response(text, { status: res.status, headers: res.headers })
  }
  const linear = createLinearService({ key: slotWith('good-key'), endpoint: stub.url, fetch: buffered })
  await assert.rejects(linear.statusesOf(['ENG-1', 'ENG-404'], ac.signal), (e) => e.code !== 'UPSTREAM' && e.name === 'AbortError')
  assert.equal(statusReads(stub).length, 1)
})

// ---- Workflows W5: detailsOf (a step reading ticket.*) ----------------------------------------

/**
 * A stub of Linear for detailsOf: `good-key` (viewer `u-me`) and `other-key` (viewer `u-other`) are valid; `issues` by
 * id. `fail` errors every request, `issueFail` only the issue queries, `issueRaw` is the issue queries' whole reply, and
 * `viewerFails` (mutable on the returned `options`) is how many viewer reads fail before one answers.
 */
async function linearDetailsStub(t, options = {}) {
  const { issues = {}, fail, issueFail, issueRaw } = options
  const viewers = { 'good-key': 'u-me', 'other-key': 'u-other' }
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push({ auth: req.headers.authorization, ...parsed })
      const send = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      const viewer = viewers[req.headers.authorization]
      if (!viewer) {
        res.writeHead(401)
        return res.end('{}')
      }
      if (fail) return send({ data: null, errors: [{ message: fail }] })
      if (parsed.query.includes('viewer')) {
        if (options.viewerFails > 0) {
          options.viewerFails--
          return send({ data: null, errors: [{ message: 'Viewer unavailable' }] })
        }
        return send({ data: { viewer: { id: viewer } } })
      }
      if (issueFail) return send({ data: null, errors: [{ message: issueFail }] })
      if (issueRaw) return send(issueRaw)
      const issue = issues[parsed.variables?.id]
      if (!issue) return send({ data: null, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] })
      send({ data: { issue } })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests, options }
}

const DETAILS_ISSUE = {
  title: 'Fix login',
  description: 'It times out',
  priority: 2,
  state: { name: 'In Review', type: 'started' },
  assignee: { id: 'u-me', name: 'Sam' },
  labels: { nodes: [{ name: 'bug' }, { name: 'auth' }] }
}

test('detailsOf (W5): title, description, status and kind, assignee and assignedToMe, labels, priority', async (t) => {
  const stub = await linearDetailsStub(t, {
    issues: {
      'ENG-1': DETAILS_ISSUE,
      'ENG-2': { ...DETAILS_ISSUE, description: null, priority: 0, assignee: { id: 'u-other', name: 'Kim' }, labels: { nodes: [] } },
      'ENG-3': { ...DETAILS_ISSUE, assignee: null, priority: 4 }
    }
  })
  const writer = writerOver(stub.url)
  const answer = await writer.detailsOf(['ENG-1', 'ENG-2', 'ENG-3', 'ENG-9', 'nope', 42])
  const { url, branchName, pullRequests, ...w5 } = answer['ENG-1']
  assert.deepEqual(w5, { title: 'Fix login', description: 'It times out', status: 'In Review', statusKind: 'started', assignee: 'Sam', assignedToMe: true, labels: ['bug', 'auth'], priority: 'high' })
  assert.deepEqual([url, branchName, pullRequests], ['', '', []], 'an issue without them: empty')
  assert.deepEqual([answer['ENG-2'].description, answer['ENG-2'].priority, answer['ENG-2'].assignee, answer['ENG-2'].assignedToMe, answer['ENG-2'].labels], ['', 'none', 'Kim', false, []])
  assert.deepEqual([answer['ENG-3'].assignee, answer['ENG-3'].assignedToMe, answer['ENG-3'].priority], [null, false, 'low'])
  assert.equal('ENG-9' in answer, false, 'a missing issue is left out')
  assert.deepEqual(Object.keys(answer).sort(), ['ENG-1', 'ENG-2', 'ENG-3'])
  assert.equal(stub.requests.filter((r) => r.query.includes('viewer')).length, 1)
  assert.equal(stub.requests.filter((r) => !r.query.includes('viewer')).length, 4, 'one issue query per valid id')
  await writer.detailsOf(['ENG-1'])
  assert.equal(stub.requests.filter((r) => r.query.includes('viewer')).length, 1, 'the viewer is asked once per key')
  assert.deepEqual(await writer.detailsOf(['nope']), {}, 'no valid id: no request')
  assert.equal(stub.requests.length, 6)
})

test('detailsOf (Read ticket): the link, branch name and GitHub PR attachments, newest first', async (t) => {
  const att = (url, createdAt, metadata = {}) => ({ url, createdAt, metadata })
  const stub = await linearDetailsStub(t, {
    issues: {
      'ENG-1': {
        ...DETAILS_ISSUE,
        url: 'https://linear.app/acme/issue/ENG-1/fix-login',
        branchName: 'sam/eng-1-fix-login',
        attachments: { nodes: [
          att('https://github.com/acme/app/pull/3', '2026-12-01T00:00:00.000Z', { status: 'merged' }),
          att('https://github.com/acme/app/pull/5', '2026-12-03T00:00:00.000Z', { status: 'open' }),
          att('https://acme.slack.com/archives/C1/p1', '2026-12-04T00:00:00.000Z', {}, 'slack'),
          att('https://github.com/acme/app/pull/5', '2026-12-02T00:00:00.000Z', { status: 'closed' })
        ] }
      }
    }
  })
  const answer = await writerOver(stub.url).detailsOf(['ENG-1'])
  assert.equal(answer['ENG-1'].url, 'https://linear.app/acme/issue/ENG-1/fix-login')
  assert.equal(answer['ENG-1'].branchName, 'sam/eng-1-fix-login')
  assert.deepEqual(answer['ENG-1'].pullRequests, [
    { url: 'https://github.com/acme/app/pull/5', state: 'open' },
    { url: 'https://github.com/acme/app/pull/3', state: 'merged' }
  ], 'GitHub PR links only, newest first, each URL once (its newest)')
  const q = stub.requests.find((r) => !r.query.includes('viewer')).query
  assert.match(q, /\bbranchName\b/)
  assert.match(q, /\battachments\b/)
})

test('pullRequestsFrom: states Linear may send, and anything else', () => {
  const one = (metadata) => pullRequestsFrom({ attachments: { nodes: [{ url: 'https://github.com/o/r/pull/1', createdAt: '2026-12-01T00:00:00Z', metadata }] } })[0].state
  assert.equal(one({ status: 'open' }), 'open')
  assert.equal(one({ status: 'draft' }), 'open')
  assert.equal(one({ status: 'merged' }), 'merged')
  assert.equal(one({ status: 'closed' }), 'closed')
  assert.equal(one({ status: 'inReview' }), 'open')
  assert.equal(one({ status: 'approved' }), 'open')
  assert.equal(one({ status: 'OPEN' }), 'open')
  assert.equal(one({ status: 'MERGED' }), 'merged')
  assert.equal(one({ status: 'Closed' }), 'closed')
  assert.equal(one({ status: '' }), 'unknown')
  assert.equal(one({}), 'unknown')
  assert.equal(one({ status: 3 }), 'unknown')
  assert.equal(one(null), 'unknown')
  assert.equal(one('nope'), 'unknown')
  assert.deepEqual(pullRequestsFrom({}), [], 'no attachments')
  assert.deepEqual(pullRequestsFrom({ attachments: { nodes: [{ url: 'https://github.com/o/r/issues/1' }, { url: 'https://github.com/o/r/pull/x' }, null] } }), [], 'only pull request links')
  const noDate = pullRequestsFrom({ attachments: { nodes: [{ url: 'https://github.com/o/r/pull/1' }, { url: 'https://github.com/o/r/pull/2', createdAt: '2026-12-01T00:00:00Z' }] } })
  assert.deepEqual(noDate.map((p) => p.url), ['https://github.com/o/r/pull/2', 'https://github.com/o/r/pull/1'], 'one without a date goes last')
  const badDate = pullRequestsFrom({ attachments: { nodes: [{ url: 'https://github.com/o/r/pull/1', createdAt: 'garbage' }, { url: 'https://github.com/o/r/pull/2', createdAt: '2026-12-01T00:00:00Z' }] } })
  assert.deepEqual(badDate.map((p) => p.url), ['https://github.com/o/r/pull/2', 'https://github.com/o/r/pull/1'], 'unparseable createdAt sorts last')
  const twoUndated = pullRequestsFrom({ attachments: { nodes: [{ url: 'https://github.com/o/r/pull/3' }, { url: 'https://github.com/o/r/pull/4', createdAt: 'x' }, { url: 'https://github.com/o/r/pull/5' }] } })
  assert.deepEqual(twoUndated.map((p) => p.url), ['https://github.com/o/r/pull/3', 'https://github.com/o/r/pull/4', 'https://github.com/o/r/pull/5'], 'undated entries keep Linear order')
  const messy = pullRequestsFrom({ attachments: { nodes: [
    { url: 'http://www.GitHub.com/Own/Repo/pull/5/files', createdAt: '2026-12-02T00:00:00Z', metadata: { status: 'merged' } },
    { url: 'https://github.com/Own/Repo/pull/5', createdAt: '2026-12-01T00:00:00Z', metadata: { status: 'open' } },
    { url: 'https://github.com/o/r/pull/6?x=1#y', createdAt: '2026-12-03T00:00:00Z' }
  ] } })
  assert.deepEqual(messy, [{ url: 'https://github.com/o/r/pull/6', state: 'unknown' }, { url: 'https://github.com/Own/Repo/pull/5', state: 'merged' }], 'normalized, deduped on the canonical URL, newest kept')
})

test('detailsOf (W5): an unknown status kind or a failing Linear is UPSTREAM without the key; no key is NOT_CONFIGURED', async (t) => {
  const odd = await linearDetailsStub(t, { issues: { 'ENG-1': { ...DETAILS_ISSUE, state: { name: 'Odd', type: 'parked' } } } })
  await assert.rejects(writerOver(odd.url).detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && /unknown status kind parked/.test(err.message))
  const down = await linearDetailsStub(t, { fail: 'Rate limited' })
  await assert.rejects(writerOver(down.url).detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: Rate limited' && !err.message.includes('good-key'))
  const before = odd.requests.length
  await assert.rejects(writerOver(odd.url, null).detailsOf(['ENG-1']), (err) => err.code === 'NOT_CONFIGURED' && err.message === NO_KEY)
  assert.equal(odd.requests.length, before, 'no key: no request')
  await assert.rejects(writerOver(odd.url, 'secret-bad-key').detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear rejected the API key' && !err.message.includes('secret-bad-key'))
})

test('detailsOf (W5): only "Entity not found" leaves an issue out; any other reply without the issue is UPSTREAM', async (t) => {
  const failing = await linearDetailsStub(t, { issueFail: 'Rate limited' })
  await assert.rejects(writerOver(failing.url).detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: Rate limited')
  const empty = await linearDetailsStub(t, { issueRaw: { data: {} } })
  await assert.rejects(writerOver(empty.url).detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: the reply has no issue')
  const malformed = await linearDetailsStub(t, { issueRaw: { data: null, errors: [{ message: 42 }] } })
  await assert.rejects(writerOver(malformed.url).detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: the reply has no issue')
  const notObject = await linearDetailsStub(t, { issueRaw: [1, 2] })
  await assert.rejects(writerOver(notObject.url).detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: the reply has no issue')
})

test("detailsOf (W5): the viewer is read per key, a failed read isn't kept, and an abort before it sends nothing", async (t) => {
  const stub = await linearDetailsStub(t, { issues: { 'ENG-1': DETAILS_ISSUE }, viewerFails: 1 })
  const slot = slotWith('good-key')
  const linear = createLinearService({ key: slot, endpoint: stub.url })
  const viewerReads = () => stub.requests.filter((r) => r.query.includes('viewer')).length

  const ac = new AbortController()
  ac.abort(new Error('stopped'))
  await assert.rejects(linear.detailsOf(['ENG-1'], ac.signal), (err) => err.message === 'stopped')
  assert.equal(stub.requests.length, 0, 'aborted before the viewer read: no request')

  await assert.rejects(linear.detailsOf(['ENG-1']), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: Viewer unavailable')
  assert.equal((await linear.detailsOf(['ENG-1']))['ENG-1'].assignedToMe, true, 'the failed read was not kept: asked again')
  assert.equal(viewerReads(), 2)
  await linear.detailsOf(['ENG-1'])
  assert.equal(viewerReads(), 2, 'kept for the same key')

  slot.set('other-key')
  assert.equal((await linear.detailsOf(['ENG-1']))['ENG-1'].assignedToMe, false, "another key's user is not the assignee")
  assert.equal(viewerReads(), 3, 'a new key asks the viewer again')
})

test('detailsFrom (W5): no status is UPSTREAM; empty label names dropped; an assignee without an id or name', () => {
  assert.throws(() => detailsFrom({ ...DETAILS_ISSUE, state: null }, 'u-me'), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: the reply has an issue with no status')
  assert.throws(() => detailsFrom({ ...DETAILS_ISSUE, state: { name: '', type: 'started' } }, 'u-me'), (err) => err.code === 'UPSTREAM')
  assert.throws(() => detailsFrom({ ...DETAILS_ISSUE, state: { name: 'X' } }, 'u-me'), (err) => err.code === 'UPSTREAM' && err.message === 'Linear: unknown status kind (none)')
  assert.deepEqual(detailsFrom({ ...DETAILS_ISSUE, labels: { nodes: [{ name: '' }, { name: 'bug' }, {}, 'x'] } }, 'u-me').labels, ['bug'])
  const noId = detailsFrom({ ...DETAILS_ISSUE, assignee: { name: 'Sam' } }, '')
  assert.deepEqual([noId.assignee, noId.assignedToMe], ['Sam', false], 'no id never matches, not even an empty viewer id')
  const noName = detailsFrom({ ...DETAILS_ISSUE, assignee: { id: 'u-me' } }, 'u-me')
  assert.deepEqual([noName.assignee, noName.assignedToMe], ['', true], "an assignee with no name is '', not null")
  assert.equal(detailsFrom({ ...DETAILS_ISSUE, priority: 2.5 }, 'u-me').priority, 'none')
  assert.equal(detailsFrom({ ...DETAILS_ISSUE, priority: 9 }, 'u-me').priority, 'none')
})

// ---- Workflows W7c: search (the any-ticket trigger's watch) ----------------------------------------

/**
 * A stub of Linear's `issues(filter:, first:, orderBy:)` for search: `good-key` (viewer u-me); `issues` as Linear holds
 * them ({ identifier, title, url, state: { name, type }, assignee: 'u-me' | 'u-other' | null }). It applies the filter's
 * state name `in`, `assignee.isMe.eq` and `updatedAt.gte` (an issue's `updatedAt` ISO time), answers at most `first`, and
 * records each request's variables. `fail` errors every request; `raw` is the whole reply.
 */
async function linearSearchStub(t, { issues = [], fail, raw } = {}) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push({ auth: req.headers.authorization, ...parsed })
      const send = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.headers.authorization !== 'good-key') {
        res.writeHead(401)
        return res.end('{}')
      }
      if (fail) return send({ data: null, errors: [{ message: fail }] })
      if (raw !== undefined) return send(raw)
      const f = parsed.variables?.filter ?? {}
      const names = f.state?.name?.in ?? []
      const nodes = issues
        .filter((i) => names.includes(i.state.name))
        .filter((i) => (f.assignee?.isMe?.eq === true ? i.assignee === 'u-me' : true))
        .filter((i) => (f.updatedAt?.gte ? (i.updatedAt ?? '') >= f.updatedAt.gte : true))
        .slice(0, parsed.variables?.first ?? 50)
        .map(({ assignee, updatedAt, ...rest }) => rest)
      send({ data: { issues: { nodes } } })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests }
}

const issue = (identifier, state, type, assignee = null, extra = {}) => ({
  identifier, title: `Title ${identifier}`, url: `https://linear.app/x/issue/${identifier}`, state: { name: state, type }, assignee, ...extra
})

test('search (W7c): the issues in the statuses, as { id, status, statusKind, title, url }, in one request of at most 100', async (t) => {
  const stub = await linearSearchStub(t, {
    issues: [issue('ENG-1', 'In Review', 'started', 'u-me'), issue('ENG-2', 'Todo', 'unstarted', 'u-other'), issue('OPS-3', 'In Review', 'started', null)]
  })
  const writer = writerOver(stub.url)
  assert.deepEqual(await writer.search({ statuses: ['In Review'] }), [
    { id: 'ENG-1', status: 'In Review', statusKind: 'started', title: 'Title ENG-1', url: 'https://linear.app/x/issue/ENG-1' },
    { id: 'OPS-3', status: 'In Review', statusKind: 'started', title: 'Title OPS-3', url: 'https://linear.app/x/issue/OPS-3' }
  ])
  assert.equal(stub.requests.length, 1)
  assert.match(stub.requests[0].query, /issues\(filter: \$filter, first: \$first, orderBy: updatedAt\)/)
  assert.deepEqual(stub.requests[0].variables, { filter: { state: { name: { in: ['In Review'] } } }, first: 100 })
  assert.equal(stub.requests[0].auth, 'good-key')
})

test("search (W7c): assignedToMe is Linear's isMe; updatedSince is updatedAt >= its ISO time; no status asks nothing", async (t) => {
  const stub = await linearSearchStub(t, {
    issues: [
      issue('ENG-1', 'In Review', 'started', 'u-me', { updatedAt: '2026-12-05T10:00:00.000Z' }),
      issue('ENG-2', 'In Review', 'started', 'u-other', { updatedAt: '2026-12-05T10:00:00.000Z' }),
      issue('ENG-3', 'In Review', 'started', 'u-me', { updatedAt: '2026-12-01T10:00:00.000Z' })
    ]
  })
  const writer = writerOver(stub.url)
  assert.deepEqual((await writer.search({ statuses: ['In Review'], assignedToMe: true })).map((x) => x.id), ['ENG-1', 'ENG-3'])
  assert.deepEqual(stub.requests[0].variables.filter, { state: { name: { in: ['In Review'] } }, assignee: { isMe: { eq: true } } })
  const since = Date.parse('2026-12-04T00:00:00.000Z')
  assert.deepEqual((await writer.search({ statuses: ['In Review'], updatedSince: since })).map((x) => x.id), ['ENG-1', 'ENG-2'])
  assert.deepEqual(stub.requests[1].variables.filter.updatedAt, { gte: '2026-12-04T00:00:00.000Z' })
  assert.deepEqual(await writer.search({ statuses: [] }), [])
  assert.deepEqual(await writer.search({ statuses: [' ', 7] }), [])
  assert.equal(stub.requests.length, 2, 'no statuses: no request')
})

test('search (W7c): no key is NOT_CONFIGURED; Linear failing or an odd reply is UPSTREAM without the key; a bad filter is BAD_REQUEST; an abort comes back as it was', async (t) => {
  const stub = await linearSearchStub(t, { issues: [issue('ENG-1', 'In Review', 'started')] })
  await assert.rejects(writerOver(stub.url, null).search({ statuses: ['In Review'] }), (e) => e.code === 'NOT_CONFIGURED' && e.message === NO_KEY)
  await assert.rejects(writerOver(stub.url, 'secret-bad-key').search({ statuses: ['In Review'] }), (e) => e.code === 'UPSTREAM' && !e.message.includes('secret-bad-key'))
  const limited = await linearSearchStub(t, { fail: 'Rate limit exceeded' })
  await assert.rejects(writerOver(limited.url).search({ statuses: ['In Review'] }), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: Rate limit exceeded')
  for (const raw of [{ data: {} }, { data: { issues: {} } }, { data: { issues: { nodes: [{ identifier: 'ENG-1', title: 'x', url: 'u' }] } } }, { data: { issues: { nodes: [issue('ENG-1', 'In Review', 'weird')] } } }]) {
    const odd = await linearSearchStub(t, { raw })
    await assert.rejects(writerOver(odd.url).search({ statuses: ['In Review'] }), (e) => e.code === 'UPSTREAM', JSON.stringify(raw))
  }
  await assert.rejects(writerOver(stub.url).search(null), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(writerOver(stub.url).search({ statuses: 'In Review' }), (e) => e.code === 'BAD_REQUEST')
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(writerOver(stub.url).search({ statuses: ['In Review'] }, ac.signal), (e) => e.code !== 'UPSTREAM' && e.name === 'AbortError')
})

test('search (W7c): more than 100 answered keeps 100; an issue with no identifier is skipped; title and url default to empty', async (t) => {
  const many = Array.from({ length: 120 }, (_, i) => issue(`ENG-${i + 1}`, 'Todo', 'unstarted'))
  const stub = await linearSearchStub(t, { raw: { data: { issues: { nodes: [...many, { title: 'no id', state: { name: 'Todo', type: 'unstarted' } }] } } } })
  const answer = await writerOver(stub.url).search({ statuses: ['Todo'] })
  assert.equal(answer.length, 100)
  const bare = await linearSearchStub(t, { raw: { data: { issues: { nodes: [{ identifier: 'ENG-9', state: { name: 'Todo', type: 'unstarted' } }] } } } })
  assert.deepEqual(await writerOver(bare.url).search({ statuses: ['Todo'] }), [{ id: 'ENG-9', status: 'Todo', statusKind: 'unstarted', title: '', url: '' }])
})

test('search (W7c): an already-aborted call rejects with the abort, even with no statuses or no key, and asks nothing', async (t) => {
  const stub = await linearSearchStub(t, { issues: [issue('ENG-1', 'In Review', 'started')] })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(writerOver(stub.url).search({ statuses: [] }, ac.signal), (e) => e.name === 'AbortError')
  await assert.rejects(writerOver(stub.url, null).search({ statuses: ['In Review'] }, ac.signal), (e) => e.name === 'AbortError')
  assert.equal(stub.requests.length, 0)
})

// ---- Worktree chips: one issue's state and assignee, and changing them ---------------------------

const PICKER_ISSUE = {
  identifier: 'ENG-1',
  title: 'Fix login',
  url: 'https://linear.app/x/issue/ENG-1',
  state: { id: 's2', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2 },
  assignee: { id: 'u1', name: 'Ada Lovelace', displayName: 'ada' },
  team: {
    states: {
      nodes: [
        { id: 's3', name: 'Done', type: 'completed', color: '#5e6ad2', position: 3 },
        { id: 's2', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2 },
        { id: 's0', name: 'Triage', type: 'triage', color: '#fc7840', position: 0 },
        { id: 's1', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1 },
        { id: 's4', name: 'Backlog', type: 'backlog', color: '#bbb', position: 0 }
      ]
    },
    members: {
      nodes: [
        { id: 'u2', name: 'Kim Park', displayName: '', active: true },
        { id: 'u1', name: 'Ada Lovelace', displayName: 'ada', active: true },
        { id: 'u3', name: 'Gone', displayName: 'gone', active: false }
      ]
    }
  },
  attachments: {
    nodes: [
      { url: 'https://github.com/acme/app/pull/7', metadata: { status: 'merged' }, createdAt: '2026-01-01T00:00:00Z' },
      { url: 'https://linear.app/x/doc/1', metadata: {}, createdAt: '2026-01-03T00:00:00Z' },
      { url: 'https://github.com/acme/api/pull/12', metadata: { status: 'open' }, createdAt: '2026-01-02T00:00:00Z' }
    ]
  }
}

/** A stub of Linear for the chips: `good-key` only; issue ENG-1; `fail` errors every request, `updateError` the mutation */
async function linearPickerStub(t, options = {}) {
  const requests = []
  const issue = structuredClone(PICKER_ISSUE)
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push(parsed)
      const send = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.headers.authorization !== 'good-key') {
        res.writeHead(401)
        return res.end('{}')
      }
      if (options.fail) return send({ data: null, errors: [{ message: options.fail }] })
      const missing = { data: null, errors: [{ message: 'Entity not found: Issue' }] }
      if (parsed.query.startsWith('mutation')) {
        if (parsed.variables.id !== 'ENG-1') return send(missing)
        if (options.updateError) return send({ data: null, errors: [{ message: options.updateError }] })
        const input = parsed.variables.input
        if ('stateId' in input) issue.state = issue.team.states.nodes.find((s) => s.id === input.stateId)
        if ('assigneeId' in input) issue.assignee = input.assigneeId === null ? null : issue.team.members.nodes.find((m) => m.id === input.assigneeId)
        return send({ data: { issueUpdate: { success: true } } })
      }
      if (parsed.variables.id !== 'ENG-1') return send(missing)
      send({ data: { issue } })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests }
}

const serviceOver = (url, key = 'good-key') => createLinearService({ key: slotWith(key), endpoint: url })

const EXPECTED_DETAIL = {
  identifier: 'ENG-1',
  title: 'Fix login',
  url: 'https://linear.app/x/issue/ENG-1',
  state: { id: 's2', name: 'In Progress', type: 'started', color: '#f2c94c' },
  assignee: { id: 'u1', name: 'ada' },
  states: [
    { id: 's4', name: 'Backlog', type: 'backlog', color: '#bbb' },
    { id: 's1', name: 'Todo', type: 'unstarted', color: '#e2e2e2' },
    { id: 's2', name: 'In Progress', type: 'started', color: '#f2c94c' },
    { id: 's3', name: 'Done', type: 'completed', color: '#5e6ad2' },
    { id: 's0', name: 'Triage', type: 'triage', color: '#fc7840' }
  ],
  members: [
    { id: 'u1', name: 'ada' },
    { id: 'u2', name: 'Kim Park' }
  ],
  pullRequests: [
    { url: 'https://github.com/acme/api/pull/12', state: 'open' },
    { url: 'https://github.com/acme/app/pull/7', state: 'merged' }
  ]
}

test("issueDetail: the state and assignee, the team's states in Linear's order, its active members by name and its GitHub PRs newest first", async (t) => {
  const stub = await linearPickerStub(t)
  assert.deepEqual(await serviceOver(stub.url).issueDetail('ENG-1'), EXPECTED_DETAIL)
  assert.equal(stub.requests.length, 1)
  assert.deepEqual(stub.requests[0].variables, { id: 'ENG-1' })
})

test('issueDetailFrom: no assignee is null; a member without a display name uses the name; no state is UPSTREAM', () => {
  const detail = issueDetailFrom({ ...PICKER_ISSUE, assignee: null })
  assert.equal(detail.assignee, null)
  assert.deepEqual(
    detail.members.find((m) => m.id === 'u2'),
    { id: 'u2', name: 'Kim Park' }
  )
  assert.throws(() => issueDetailFrom({ ...PICKER_ISSUE, state: null }), { code: 'UPSTREAM' })
  assert.deepEqual(issueDetailFrom({ ...PICKER_ISSUE, attachments: undefined }).pullRequests, [], 'no attachments: no PRs')
})

test('setIssueState / setIssueAssignee: one issueUpdate, then the issue read again; null unassigns', async (t) => {
  const stub = await linearPickerStub(t)
  const linear = serviceOver(stub.url)
  const moved = await linear.setIssueState('ENG-1', 's3')
  assert.equal(moved.state.name, 'Done')
  assert.deepEqual(stub.requests[0].variables, { id: 'ENG-1', input: { stateId: 's3' } })
  const given = await linear.setIssueAssignee('ENG-1', 'u2')
  assert.deepEqual(given.assignee, { id: 'u2', name: 'Kim Park' })
  const none = await linear.setIssueAssignee('ENG-1', null)
  assert.equal(none.assignee, null)
  assert.deepEqual(stub.requests[4].variables, { id: 'ENG-1', input: { assigneeId: null } })
  assert.equal(stub.requests.length, 6, 'each change: a mutation and a read')
})

test('chips: no key NOT_CONFIGURED; an unknown issue NOT_FOUND; Linear failing UPSTREAM; bad ids BAD_REQUEST before any request', async (t) => {
  const stub = await linearPickerStub(t)
  const linear = serviceOver(stub.url)
  await assert.rejects(serviceOver(stub.url, null).issueDetail('ENG-1'), { code: 'NOT_CONFIGURED' })
  await assert.rejects(linear.issueDetail('ENG-9'), { code: 'NOT_FOUND' })
  await assert.rejects(linear.setIssueState('ENG-9', 's1'), { code: 'NOT_FOUND' })
  await assert.rejects(linear.issueDetail('nope'), { code: 'BAD_REQUEST' })
  await assert.rejects(linear.setIssueState('ENG-1', ''), { code: 'BAD_REQUEST' })
  await assert.rejects(linear.setIssueAssignee('ENG-1', 42), { code: 'BAD_REQUEST' })
  assert.equal(stub.requests.length, 2)
  const failing = serviceOver((await linearPickerStub(t, { fail: 'Rate limit exceeded' })).url)
  await assert.rejects(failing.issueDetail('ENG-1'), { code: 'UPSTREAM', message: 'Linear: Rate limit exceeded' })
  const refusing = serviceOver((await linearPickerStub(t, { updateError: 'Not allowed' })).url)
  await assert.rejects(refusing.setIssueAssignee('ENG-1', 'u2'), { code: 'UPSTREAM', message: 'Linear: Not allowed' })
})

test('linear.issue / linear.setState / linear.setAssignee through the plugin', async (t) => {
  const stub = await linearPickerStub(t)
  const handlers = setupLinear({ secret: () => slotWith('good-key'), testEndpoint: () => stub.url, changed() {} }).handlers
  assert.deepEqual(await handlers.issue({ id: 'ENG-1' }), EXPECTED_DETAIL)
  assert.equal((await handlers.setState({ id: 'ENG-1', stateId: 's1' })).state.name, 'Todo')
  assert.equal((await handlers.setAssignee({ id: 'ENG-1', assigneeId: null })).assignee, null)
  await assert.rejects(async () => handlers.setAssignee({ id: 'ENG-1' }), { code: 'BAD_REQUEST' })
})

// ——— Set ticket assignee ———

const MEMBERS = {
  ENG: [
    { id: 'u-sam', name: 'Sam Rivera', displayName: 'sam', email: 'sam@acme.dev', active: true },
    { id: 'u-ada', name: 'Ada Byron', displayName: 'ada', email: 'ada@acme.dev', active: true },
    { id: 'u-alex1', name: 'Alex Kim', displayName: 'alexk', email: 'alex.kim@acme.dev', active: true },
    { id: 'u-alex2', name: 'Alex Kim', displayName: 'alex', email: 'alex@acme.dev', active: true },
    { id: 'u-gone', name: 'Old Timer', displayName: 'old', email: 'old@acme.dev', active: false }
  ]
}

async function linearAssigneeStub(t, { updateFails = false, viewer = { id: 'u-me', name: 'Me Myself', displayName: 'me' } } = {}) {
  const requests = []
  const issues = { 'ENG-1': { id: 'uuid-eng-1', team: 'ENG', assignee: 'u-sam' }, 'ENG-2': { id: 'uuid-eng-2', team: 'ENG', assignee: null } }
  const users = [...MEMBERS.ENG, viewer]
  const userOf = (id) => {
    const u = users.find((x) => x.id === id)
    return u ? { id: u.id, name: u.name, displayName: u.displayName } : null
  }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push({ auth: req.headers.authorization, ...parsed })
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.headers.authorization !== 'good-key') return send(401, {})
      const v = parsed.variables ?? {}
      if (parsed.query.includes('issueUpdate')) {
        if (updateFails) return send(200, { data: { issueUpdate: { success: false, issue: null } } })
        const issue = Object.values(issues).find((i) => i.id === v.id)
        issue.assignee = v.assigneeId
        return send(200, { data: { issueUpdate: { success: true, issue: { assignee: issue.assignee ? userOf(issue.assignee) : null } } } })
      }
      const issue = issues[v.id]
      if (!issue) return send(200, { data: { viewer, issue: null }, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] })
      const team = { key: issue.team, members: { nodes: MEMBERS[issue.team] } }
      send(200, { data: { viewer, issue: { id: issue.id, assignee: issue.assignee ? userOf(issue.assignee) : null, team } } })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const of = (word) => requests.filter((r) => r.query.includes(word))
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests, issues, of }
}

test('setAssignee: me is the key\'s own user, nobody unassigns; names before and after; no write when it already has them', async (t) => {
  const stub = await linearAssigneeStub(t)
  const writer = writerOver(stub.url)
  assert.equal(typeof writer.setAssignee, 'function')
  assert.deepEqual(await writer.setAssignee('ENG-1', { to: 'me' }), { previous: 'sam', assignee: 'me', changed: true })
  assert.deepEqual(stub.of('issueUpdate').map((r) => r.variables), [{ id: 'uuid-eng-1', assigneeId: 'u-me' }], 'by the issue\'s uuid')
  assert.equal(stub.requests[0].variables.person, false, 'no team members read for me')
  assert.deepEqual(await writer.setAssignee('ENG-1', { to: 'me' }), { previous: 'me', assignee: 'me', changed: false })
  assert.equal(stub.of('issueUpdate').length, 1, 'already theirs: nothing written')
  assert.deepEqual(await writer.setAssignee('ENG-1', { to: 'nobody' }), { previous: 'me', assignee: '', changed: true })
  assert.deepEqual(stub.of('issueUpdate').at(-1).variables, { id: 'uuid-eng-1', assigneeId: null })
  assert.deepEqual(await writer.setAssignee('ENG-2', { to: 'nobody' }), { previous: '', assignee: '', changed: false })
  assert.equal(stub.of('issueUpdate').length, 2)
})

test('setAssignee: a person by email, then display name, then name, case ignored and a leading @ dropped; only active team members', async (t) => {
  const stub = await linearAssigneeStub(t)
  const writer = writerOver(stub.url)
  const assign = async (person) => {
    await writer.setAssignee('ENG-2', { to: 'person', person })
    return stub.issues['ENG-2'].assignee
  }
  assert.equal(await assign('ADA@acme.dev'), 'u-ada')
  assert.equal(stub.requests[0].variables.person, true)
  assert.equal(await assign('  @sam '), 'u-sam')
  assert.equal(await assign('Ada Byron'), 'u-ada')
  // Two Alex Kims by name, but each display name and email is one person's
  assert.equal(await assign('alex'), 'u-alex2')
  assert.equal(await assign('alex.kim@acme.dev'), 'u-alex1')
  await assert.rejects(writer.setAssignee('ENG-2', { to: 'person', person: 'Alex Kim' }), (e) => e.code === 'BAD_REQUEST' && e.message === '2 people in ENG are named Alex Kim: use their email')
  await assert.rejects(writer.setAssignee('ENG-2', { to: 'person', person: 'old' }), (e) => e.code === 'NOT_FOUND' && e.message === 'ENG has no member named old', 'inactive')
  await assert.rejects(writer.setAssignee('ENG-2', { to: 'person', person: 'Grace' }), (e) => e.code === 'NOT_FOUND' && e.message === 'ENG has no member named Grace')
})

test('setAssignee: bad arguments are BAD_REQUEST before any request; an unknown issue NOT_FOUND; no key NOT_CONFIGURED; a failed update UPSTREAM', async (t) => {
  const stub = await linearAssigneeStub(t)
  const writer = writerOver(stub.url)
  await assert.rejects(writer.setAssignee('eng-1', { to: 'me' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'eng-1 is not a Linear issue id')
  await assert.rejects(writer.setAssignee('ENG-1', { to: 'someone' }), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(writer.setAssignee('ENG-1', { to: 'person', person: '  ' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'a name or email is required')
  assert.equal(stub.requests.length, 0)
  await assert.rejects(writer.setAssignee('ENG-404', { to: 'me' }), (e) => e.code === 'NOT_FOUND' && e.message === "Linear has no issue ENG-404 (or the API key can't see it)")
  await assert.rejects(writerOver(stub.url, null).setAssignee('ENG-1', { to: 'me' }), (e) => e.code === 'NOT_CONFIGURED')
  const failing = writerOver((await linearAssigneeStub(t, { updateFails: true })).url)
  await assert.rejects(failing.setAssignee('ENG-2', { to: 'me' }), (e) => e.code === 'UPSTREAM' && e.message === 'Linear: the assignee was not changed')
})

test('memberFor: none for an empty list; inactive members never match', () => {
  assert.equal(memberFor([], 'sam', 'ENG'), undefined)
  assert.equal(memberFor(MEMBERS.ENG, 'old@acme.dev', 'ENG'), undefined)
  assert.equal(memberFor(MEMBERS.ENG, 'SAM', 'ENG').id, 'u-sam')
})

test('ticketPrChips: every attached PR but the branch\'s linked one, in order; repository names only when they differ', () => {
  const prs = [
    { url: 'https://github.com/acme/app/pull/12', state: 'open' },
    { url: 'https://github.com/acme/app/pull/7', state: 'merged' },
    { url: 'https://github.com/acme/app/pull/3', state: 'closed' }
  ]
  assert.deepEqual(ticketPrChips(prs, undefined), [
    { url: 'https://github.com/acme/app/pull/12', state: 'open', label: '#12' },
    { url: 'https://github.com/acme/app/pull/7', state: 'merged', label: '#7' },
    { url: 'https://github.com/acme/app/pull/3', state: 'closed', label: '#3' }
  ])
  // The linked PR is skipped (another spelling of its link too); the others still get chips
  assert.deepEqual(
    ticketPrChips(prs, 'https://www.GitHub.com/Acme/App/pull/7/files').map((c) => c.url),
    ['https://github.com/acme/app/pull/12', 'https://github.com/acme/app/pull/3']
  )
  // A linked PR the ticket doesn't have: every one gets a chip
  assert.equal(ticketPrChips(prs, 'https://github.com/acme/app/pull/99').length, 3)
  assert.deepEqual(ticketPrChips([], 'https://github.com/acme/app/pull/1'), [])
  // Two repositories (the linked PR's counts): repo#n
  assert.deepEqual(
    ticketPrChips([{ url: 'https://github.com/acme/app/pull/12', state: 'open' }], 'https://github.com/acme/api/pull/4').map((c) => c.label),
    ['app#12']
  )
  assert.equal(ticketPrChips([{ url: 'https://example.com/x', state: 'unknown' }], undefined)[0].label, '')
})

test('samePullRequest: GitHub owner, repository and number with case ignored; other links by text', () => {
  assert.equal(samePullRequest('https://github.com/acme/app/pull/7', 'http://www.github.com/ACME/app/pull/7#top'), true)
  assert.equal(samePullRequest('https://github.com/acme/app/pull/7', 'https://github.com/acme/app/pull/70'), false)
  assert.equal(samePullRequest('https://github.com/acme/app/pull/7', 'https://github.com/acme/api/pull/7'), false)
  assert.equal(samePullRequest('https://dev.azure.com/x/pullrequest/7', ' https://dev.azure.com/x/pullrequest/7'), true)
})
