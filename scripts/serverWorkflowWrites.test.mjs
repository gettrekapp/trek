// scripts/serverWorkflowWrites.test.mjs — Workflows W3b: the env's ticket and pull request writes
// (server/src/workflows/ticketWrites.ts through createWorkflowEnv), against fake providers.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflowEnv } from '../server/src/workflows/env.ts'
import { ticketStatuses, writeFailure } from '../server/src/workflows/ticketWrites.ts'

const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [] }
const NAMES = { linear: 'Linear', 'azure-devops': 'Azure DevOps', github: 'GitHub' }
const coded = (code, message) => Object.assign(new Error(message), { code })

const ticketProvider = (id, owns) => ({ id, hint: `a ${id} ticket`, owns, parse: () => null, label: (t) => t, url: () => null })
const linear = ticketProvider('linear', (t) => /^[A-Z]+-\d+$/.test(t))
// The same provider with a link form, as the Linear plugin has
const linearLinked = { ...linear, url: (_settings, t) => `https://linear.app/acme/issue/${t}` }
const ado = ticketProvider('azure-devops', (t) => /^\d+$/.test(t))
const github = (more = {}) => ({
  id: 'github', hint: 'a GitHub pull request link', signInName: 'gh',
  parse: (text) => {
    const m = /^https:\/\/github\.com\/\w+\/\w+\/pull\/(\d+)$/.exec(text)
    return m ? { url: text, number: Number(m[1]), label: `#${m[1]}` } : null
  },
  owns: (url) => url.startsWith('https://github.com/'),
  ...more
})

function writes({ ticketProviders = [], ticketWriters = [], prProviders = [] } = {}) {
  const ctx = {
    projects: { require: (id) => { if (id !== 'p1') throw coded('NOT_FOUND', `No project with id "${id}"`); return project } },
    plugins: { ticketProviders: () => ticketProviders, ticketWriters: () => ticketWriters, prProviders: () => prProviders, pluginName: (id) => NAMES[id] }
  }
  return { ctx, env: createWorkflowEnv(ctx) }
}

const STATUSES = [
  { name: 'Todo', kind: 'unstarted', color: '#e2e2e2', teams: ['ENG', 'OPS'] },
  { name: 'In Review', kind: 'started', color: '#f2c94c', teams: ['ENG'] }
]

test('tickets.statuses: the first ticket provider that lists statuses, under its name; else why none', async () => {
  const seen = []
  const ac = new AbortController()
  const lister = { id: 'linear', listStatuses: async (signal) => { seen.push(signal); return STATUSES } }
  assert.deepEqual(await writes().env.tickets.statuses('p1'), { unsupported: 'no ticket provider is on' })
  assert.deepEqual(await writes({ ticketProviders: [ado] }).env.tickets.statuses('p1'), { unsupported: "Azure DevOps can't set statuses yet" })
  assert.deepEqual(await writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear' }] }).env.tickets.statuses('p1'), { unsupported: "Linear can't set statuses yet" })
  assert.deepEqual(await writes({ ticketProviders: [ado, linear], ticketWriters: [lister] }).env.tickets.statuses('p1', ac.signal), { provider: 'Linear', statuses: STATUSES })
  assert.deepEqual(seen, [ac.signal])
  // A writer whose provider is not on in the project is not asked
  assert.deepEqual(await writes({ ticketProviders: [ado], ticketWriters: [lister] }).env.tickets.statuses('p1'), { unsupported: "Azure DevOps can't set statuses yet" })
  await assert.rejects(writes().env.tickets.statuses('zz'), (err) => err.code === 'NOT_FOUND')
})

test("tickets.statuses: a provider's failure is the reason, in its words or after its name", async () => {
  const failing = (err) => writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', listStatuses: async () => { throw err } }] }).env.tickets.statuses('p1')
  const noKey = 'Linear has no API key: add it in Settings → Plugins → Linear'
  assert.deepEqual(await failing(coded('NOT_CONFIGURED', noKey)), { unsupported: noKey })
  assert.deepEqual(await failing(coded('UPSTREAM', 'rate limited')), { unsupported: 'Linear: rate limited' })
  assert.deepEqual(await failing(coded('UPSTREAM', 'Linear: rate limited')), { unsupported: 'Linear: rate limited' }, 'the name once')
  assert.deepEqual(await failing(coded('UPSTREAM', 'Linear rejected the API key')), { unsupported: 'Linear rejected the API key' }, 'a message that starts with the name')
  assert.deepEqual(await failing(new Error('socket hang up')), { unsupported: 'Linear: socket hang up' })
})

test('tickets.setStatus: through the writer of the provider that owns the ticket; what it answers, normalised', async () => {
  const seen = []
  const ac = new AbortController()
  const setter = { id: 'linear', setStatus: async (ticketId, status, signal) => { seen.push([ticketId, status, signal]); return { previous: 'Todo', status, changed: true } } }
  const { env } = writes({ ticketProviders: [ado, linear], ticketWriters: [setter] })
  assert.deepEqual(await env.tickets.setStatus('p1', 'ENG-7', 'In Review', ac.signal), { previous: 'Todo', status: 'In Review', changed: true })
  assert.deepEqual(seen, [['ENG-7', 'In Review', ac.signal]])
  const odd = writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', setStatus: async () => ({ changed: 'yes' }) }] }).env
  assert.deepEqual(await odd.tickets.setStatus('p1', 'ENG-7', 'Done'), { previous: '', status: 'Done', changed: false })
})

test("tickets.setStatus: no owner, a provider that can't, and the provider's failures as step errors", async () => {
  const fails = (err) => writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', setStatus: async () => { throw err } }] }).env.tickets.setStatus('p1', 'ENG-7', 'Shipped')
  await assert.rejects(writes({ ticketProviders: [linear, ado] }).env.tickets.setStatus('p1', 'what?', 'Done'), /^Error: no ticket provider knows what\?$/)
  await assert.rejects(writes({ ticketProviders: [linear, ado], ticketWriters: [{ id: 'linear', setStatus: async () => ({}) }] }).env.tickets.setStatus('p1', '123', 'Done'), /^Error: Azure DevOps can't set statuses yet$/)
  await assert.rejects(writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear' }] }).env.tickets.setStatus('p1', 'ENG-7', 'Done'), /^Error: Linear can't set statuses yet$/)
  await assert.rejects(fails(coded('NOT_CONFIGURED', 'Linear has no API key: add it in Settings → Plugins → Linear')), /^Error: Linear has no API key: add it in Settings → Plugins → Linear$/)
  await assert.rejects(fails(coded('NOT_FOUND', 'ENG has no status named Shipped')), /^Error: ENG has no status named Shipped$/)
  await assert.rejects(fails(coded('UPSTREAM', 'Entity not found: Issue')), /^Error: Linear: Entity not found: Issue$/)
  // A provider whose owns() throws owns nothing
  const throwing = ticketProvider('linear', () => { throw new Error('bad') })
  await assert.rejects(writes({ ticketProviders: [throwing] }).env.tickets.setStatus('p1', 'ENG-7', 'Done'), /no ticket provider knows ENG-7/)
})

test("prs.comment: through the PR provider that owns the link, with its parsed PR; the comment's URL when it gives one", async () => {
  const seen = []
  const ac = new AbortController()
  const provider = github({ comment: async (pr, body, signal) => { seen.push([pr, body, signal]); return { url: 'https://github.com/o/r/pull/3#issuecomment-9' } } })
  const { env } = writes({ prProviders: [provider] })
  assert.deepEqual(await env.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Moved to In Review', ac.signal), { url: 'https://github.com/o/r/pull/3#issuecomment-9' })
  assert.deepEqual(seen, [[{ url: 'https://github.com/o/r/pull/3', number: 3, label: '#3' }, 'Moved to In Review', ac.signal]])
  const quiet = writes({ prProviders: [github({ comment: async () => ({}) })] }).env
  assert.deepEqual(await quiet.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Hi'), {})
  const blank = writes({ prProviders: [github({ comment: async () => ({ url: '' }) })] }).env
  assert.deepEqual(await blank.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Hi'), {})
})

test("prs.comment: an unowned link, a provider that can't comment, a sign-in and other failures as step errors", async () => {
  const fails = (err) => writes({ prProviders: [github({ comment: async () => { throw err } })] }).env.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Hi')
  await assert.rejects(writes({ prProviders: [github()] }).env.prs.comment('p1', 'https://example.com/x/pull/1', 'Hi'), /^Error: no pull request provider knows https:\/\/example\.com\/x\/pull\/1$/)
  await assert.rejects(writes().env.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Hi'), /no pull request provider knows/)
  await assert.rejects(writes({ prProviders: [github()] }).env.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Hi'), /^Error: GitHub can't comment on pull requests$/)
  await assert.rejects(fails(coded('NOT_SIGNED_IN', 'gh is not signed in on the server')), /^Error: gh is not signed in on the server$/)
  await assert.rejects(fails(coded('NOT_FOUND', 'no pull request #3')), /^Error: no pull request #3$/)
  await assert.rejects(fails(new Error('GraphQL: was submitted too quickly')), /^Error: GitHub: GraphQL: was submitted too quickly$/)
})

test('writeFailure and ticketStatuses: the plugin\'s final words pass; others after its name, once; a registry without a name says its id', async () => {
  assert.equal(writeFailure(coded('UPSTREAM', 'x'), 'acme'), 'acme: x')
  for (const code of ['NOT_CONFIGURED', 'NOT_FOUND', 'NOT_SIGNED_IN']) assert.equal(writeFailure(coded(code, 'acme is not set up'), 'acme'), 'acme is not set up', code)
  assert.equal(writeFailure(coded('UPSTREAM', 'acme rejected the key'), 'acme'), 'acme rejected the key', 'already starts with the name')
  assert.equal(writeFailure(new Error('acmeish trouble'), 'acme'), 'acme: acmeish trouble', 'a word that only begins like the name')
  const ctx = { projects: { require: () => project }, plugins: { ticketProviders: () => [ado], ticketWriters: () => [], prProviders: () => [], pluginName: () => undefined } }
  assert.deepEqual(await ticketStatuses(ctx, 'p1'), { unsupported: "azure-devops can't set statuses yet" })
})

test('a cancel stays a cancel: an aborted write rejects with the provider\'s own error, not the step text', async () => {
  const ac = new AbortController()
  ac.abort()
  const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
  const setter = { id: 'linear', setStatus: async () => { throw abortErr }, listStatuses: async () => { throw abortErr } }
  const { env } = writes({ ticketProviders: [linear], ticketWriters: [setter], prProviders: [github({ comment: async () => { throw abortErr } })] })
  await assert.rejects(env.tickets.setStatus('p1', 'ENG-7', 'Done', ac.signal), (err) => err === abortErr)
  await assert.rejects(env.tickets.statuses('p1', ac.signal), (err) => err === abortErr)
  await assert.rejects(env.prs.comment('p1', 'https://github.com/o/r/pull/3', 'Hi', ac.signal), (err) => err === abortErr)
  // Without the cancel, the same failure is the step's text
  await assert.rejects(env.tickets.setStatus('p1', 'ENG-7', 'Done'), /^Error: Linear: This operation was aborted$/)
})

test('tickets.setStatus: the first owning provider decides, as the ticket chip does, even if a later owner has a writer', async () => {
  const greedy = ticketProvider('greedy', () => true)
  const setter = { id: 'linear', setStatus: async () => ({ previous: 'Todo', status: 'Done', changed: true }) }
  await assert.rejects(writes({ ticketProviders: [greedy, linear], ticketWriters: [setter] }).env.tickets.setStatus('p1', 'ENG-7', 'Done'), /^Error: greedy can't set statuses yet$/)
})

test('tickets.setStatus (W3c): the write is noted before it is made; its handle gets the status the provider set, null for no change, or the status asked for after a failure (it may have landed); a hook or handle that throws never fails the step', async () => {
  const told = []
  let answer = { previous: 'Todo', status: 'In Review', changed: true }
  const setter = { id: 'linear', setStatus: async () => { told.push('write'); if (answer instanceof Error) throw answer; return answer } }
  const { ctx } = writes({ ticketProviders: [linear], ticketWriters: [setter] })
  const env = createWorkflowEnv(ctx, { onTicketWrite: (...args) => { told.push(['note', ...args]); return { done: (set) => told.push(['done', set]) } } })
  assert.deepEqual(await env.tickets.setStatus('p1', 'ENG-7', 'in review'), answer)
  assert.deepEqual(told, [['note', 'p1', 'ENG-7', 'in review'], 'write', ['done', 'In Review']], 'noted first; settled with the name the provider set')
  told.length = 0
  answer = { previous: 'In Review', status: 'In Review', changed: false }
  await env.tickets.setStatus('p1', 'ENG-7', 'In Review')
  assert.deepEqual(told.at(-1), ['done', null], 'no change: taken back')
  answer = coded('UPSTREAM', 'rate limited')
  await assert.rejects(env.tickets.setStatus('p1', 'ENG-7', 'Done'), /^Error: Linear: rate limited$/)
  assert.deepEqual(told.at(-1), ['done', 'Done'], 'a failure: kept as asked, since the provider may have applied it')
  const loud = createWorkflowEnv(ctx, { onTicketWrite: () => { throw new Error('watch down') } })
  answer = { previous: 'Todo', status: 'Done', changed: true }
  assert.deepEqual(await loud.tickets.setStatus('p1', 'ENG-7', 'Done'), answer, "the watch's bookkeeping never fails the step")
  const loudDone = createWorkflowEnv(ctx, { onTicketWrite: () => ({ done: () => { throw new Error('watch down') } }) })
  assert.deepEqual(await loudDone.tickets.setStatus('p1', 'ENG-7', 'Done'), answer)
  const none = createWorkflowEnv(ctx, { onTicketWrite: () => undefined })
  assert.deepEqual(await none.tickets.setStatus('p1', 'ENG-7', 'Done'), answer, 'no watch: no handle')
})

// ---- W5: reads ----

const DETAILS = { title: 'Fix login', description: '', status: 'In Review', statusKind: 'started', assignee: null, assignedToMe: false, labels: [], priority: 'none' }

test('W5: env.reads.ticket reads through the owning provider; the refusals read as step errors', async () => {
  const asked = []
  const linearWriter = { id: 'linear', detailsOf: async (ids) => { asked.push(ids); return ids[0] === 'ENG-1' ? { 'ENG-1': DETAILS } : {} } }
  const { env } = writes({ ticketProviders: [linear, ado], ticketWriters: [linearWriter, { id: 'azure-devops' }] })
  const read = await env.reads.ticket('p1', 'ENG-1')
  assert.deepEqual({ ...read, url: undefined }, { ...DETAILS, url: undefined, branchName: '', pullRequests: [], prCount: 0, pr: null })
  assert.equal(read.url, '', 'a provider with no link form gives no link')
  assert.deepEqual(asked, [['ENG-1']])
  const linked = writes({ ticketProviders: [linearLinked], ticketWriters: [linearWriter] })
  assert.equal((await linked.env.reads.ticket('p1', 'ENG-1')).url, 'https://linear.app/acme/issue/ENG-1', "the link: the provider's link form when the plugin gives none")
  await assert.rejects(env.reads.ticket('p1', 'ENG-9'), { message: "Couldn't read ENG-9: Linear can't see it" })
  await assert.rejects(env.reads.ticket('p1', '123'), { message: "Azure DevOps can't read tickets yet" })
  await assert.rejects(env.reads.ticket('p1', 'what'), { message: 'no ticket provider knows what' })
  const failing = writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', detailsOf: async () => { throw coded('UPSTREAM', 'Linear: Rate limited') } }] })
  await assert.rejects(failing.env.reads.ticket('p1', 'ENG-1'), { message: "Couldn't read ENG-1: Linear: Rate limited" })
  const nokey = writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', detailsOf: async () => { throw coded('NOT_CONFIGURED', 'Linear has no API key') } }] })
  await assert.rejects(nokey.env.reads.ticket('p1', 'ENG-1'), { message: "Couldn't read ENG-1: Linear has no API key" })
})

test('Read ticket: env.reads.ticket keeps the plugin\'s link, branch name and PRs, and picks pr', async () => {
  const prs = [{ url: 'https://github.com/o/r/pull/9', state: 'closed' }, { url: 'https://github.com/o/r/pull/8', state: 'open' }]
  const linearWriter = { id: 'linear', detailsOf: async () => ({ 'ENG-1': { ...DETAILS, url: 'https://linear.app/acme/issue/ENG-1/fix', branchName: 'sam/eng-1-fix', pullRequests: prs } }) }
  const { env } = writes({ ticketProviders: [linear], ticketWriters: [linearWriter] })
  const read = await env.reads.ticket('p1', 'ENG-1')
  assert.deepEqual([read.url, read.branchName, read.prCount, read.pr], ['https://linear.app/acme/issue/ENG-1/fix', 'sam/eng-1-fix', 2, 'https://github.com/o/r/pull/8'])
})

test("Read ticket: a plugin's empty link falls back to the provider's link form; an unknown project gives no link but the read still works", async () => {
  const writer = { id: 'linear', detailsOf: async () => ({ 'ENG-1': { ...DETAILS, url: '' } }) }
  const { env } = writes({ ticketProviders: [linearLinked], ticketWriters: [writer] })
  assert.equal((await env.reads.ticket('p1', 'ENG-1')).url, 'https://linear.app/acme/issue/ENG-1')
  // The test registry answers for any project id, so the read works; only the link needs the project's settings
  assert.equal((await env.reads.ticket('zz', 'ENG-1')).url, '', 'unknown project: no link, no failure')
  assert.equal(env.ticketUrl('zz', 'ENG-1'), null)
})

test('W5: env.reads.pr reads through the PR provider; a failure names the PR', async () => {
  const view = { number: 3, state: 'OPEN', mergeable: 'MERGEABLE', headSha: 'a', checks: 'passing', failed: [], commentTimes: [], review: 'none' }
  const { env } = writes({ prProviders: [github({ read: async (pr) => ({ ...view, number: pr.number }) })] })
  assert.deepEqual(await env.reads.pr('p1', 'https://github.com/o/r/pull/3'), { number: 3, state: 'open', mergeable: 'mergeable', checks: 'passing', failedChecks: [], review: 'none' })
  const out = writes({ prProviders: [github({ read: async () => { throw coded('NOT_SIGNED_IN', "gh isn't signed in") } })] })
  await assert.rejects(out.env.reads.pr('p1', 'https://github.com/o/r/pull/3'), { message: "Couldn't read PR #3: gh isn't signed in" })
  await assert.rejects(env.reads.pr('p1', 'https://example.com/x'), { message: 'no pull request provider knows https://example.com/x' })
})

test('W5: a read that takes too long fails as timed out; a cancel stays a cancel', async () => {
  const { readTicket, readPr } = await import('../server/src/workflows/ticketWrites.ts')
  const slow = { id: 'linear', detailsOf: (_ids, signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))) }
  const { ctx } = writes({ ticketProviders: [linear], ticketWriters: [slow] })
  await assert.rejects(readTicket(ctx, 'p1', 'ENG-1', undefined, 20), { message: "Couldn't read ENG-1: timed out" })
  const c = new AbortController()
  const p = readTicket(ctx, 'p1', 'ENG-1', c.signal, 5_000)
  c.abort(new Error('cancelled'))
  await assert.rejects(p, { message: 'cancelled' })
  // Already cancelled: rejects with the reason and never asks the provider
  let asked = 0
  const counted = writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', detailsOf: async () => { asked++; return {} } }] })
  const gone = new AbortController()
  gone.abort(new Error('gone'))
  await assert.rejects(readTicket(counted.ctx, 'p1', 'ENG-1', gone.signal), { message: 'gone' })
  assert.equal(asked, 0)
  // A provider that ignores its signal still times out, for a PR too
  const deaf = writes({ prProviders: [github({ read: () => new Promise(() => {}) })] })
  await assert.rejects(readPr(deaf.ctx, 'p1', 'https://github.com/o/r/pull/3', undefined, 20), { message: "Couldn't read PR #3: timed out" })
})

test('tickets.setAssignee: through the writer of the provider that owns the ticket; normalised; no owner, a provider that can\'t, and failures as step errors', async () => {
  const seen = []
  const ac = new AbortController()
  const setter = { id: 'linear', setAssignee: async (ticketId, to, signal) => { seen.push([ticketId, to, signal]); return { previous: '', assignee: 'Ada', changed: true } } }
  const { env } = writes({ ticketProviders: [ado, linear], ticketWriters: [setter] })
  assert.deepEqual(await env.tickets.setAssignee('p1', 'ENG-7', { to: 'person', person: 'ada' }, ac.signal), { previous: '', assignee: 'Ada', changed: true })
  assert.deepEqual(seen, [['ENG-7', { to: 'person', person: 'ada' }, ac.signal]])
  const odd = writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', setAssignee: async () => ({ changed: 'yes' }) }] }).env
  assert.deepEqual(await odd.tickets.setAssignee('p1', 'ENG-7', { to: 'me' }), { previous: '', assignee: '', changed: false })
  await assert.rejects(writes({ ticketProviders: [linear] }).env.tickets.setAssignee('p1', 'what?', { to: 'me' }), /^Error: no ticket provider knows what\?$/)
  await assert.rejects(writes({ ticketProviders: [linear, ado], ticketWriters: [setter] }).env.tickets.setAssignee('p1', '123', { to: 'me' }), /^Error: Azure DevOps can't set assignees yet$/)
  const fails = (err) => writes({ ticketProviders: [linear], ticketWriters: [{ id: 'linear', setAssignee: async () => { throw err } }] }).env.tickets.setAssignee('p1', 'ENG-7', { to: 'me' })
  await assert.rejects(fails(coded('NOT_FOUND', 'ENG has no member named Grace')), /^Error: ENG has no member named Grace$/)
  await assert.rejects(fails(coded('BAD_REQUEST', '2 people in ENG are named Alex Kim: use their email')), /^Error: Linear: 2 people in ENG are named Alex Kim: use their email$/)
  await assert.rejects(fails(coded('UPSTREAM', 'rate limited')), /^Error: Linear: rate limited$/)
})
