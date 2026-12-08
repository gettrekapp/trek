// scripts/workflowReads.test.mjs — Workflows W5: which steps read their ticket or PR, and the PR's values.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_TICKET_DESCRIPTION } from '../src/shared/model/workflows.ts'
import { remoteReads, prRemote, pickPr, ticketRead } from '../src/shared/workflows/reads.ts'
import { remoteRoot, baseScope, typeAt } from '../src/shared/workflows/properties.ts'
import { checkExpr } from '../src/shared/workflows/expr.ts'

const n = (kind, config) => ({ id: 'x', kind, position: { x: 0, y: 0 }, config })
const scope = baseScope({ worktreeRequired: true, trigger: null, inputs: [], steps: {} })

test('remoteRoot: the local fields read nothing; any other field, or the root whole, reads it', () => {
  assert.equal(remoteRoot(['ticket', 'id']), null)
  assert.equal(remoteRoot(['pr', 'url']), null)
  assert.equal(remoteRoot(['pr', 'watched']), null)
  assert.equal(remoteRoot(['ticket', 'status']), 'ticket')
  assert.equal(remoteRoot(['ticket']), 'ticket')
  assert.equal(remoteRoot(['pr', 'checks']), 'pr')
  assert.equal(remoteRoot(['worktree', 'branch']), null)
  assert.equal(remoteRoot(['inputs', 'ticket']), null)
  assert.equal(remoteRoot(['prx', 'a']), null)
  assert.equal(remoteRoot(['tickets']), null)
  assert.equal(remoteRoot(['pr']), 'pr')
})

test('remoteReads: If conditions, templates, commands, Decide prompts and state, Request questions', () => {
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'pr.checks == "passing"' })), { ticket: false, pr: true })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'ticket.id == "ENG-1"' })), { ticket: false, pr: false })
  assert.deepEqual(remoteReads(n('action.setNote', { mode: 'replace', note: 'Now {{ ticket.status }}' })), { ticket: true, pr: false })
  assert.deepEqual(remoteReads(n('action.shell', { command: 'echo {{ pr.number }}' })), { ticket: false, pr: true })
  assert.deepEqual(remoteReads(n('decide.request', { question: 'Ship {{ ticket.title }}?', options: [{ key: 'a', label: 'A' }] })), { ticket: true, pr: false })
  assert.deepEqual(remoteReads(n('decide.ask', { question: 'Ready?', state: ['pr.review', 'worktree.branch'], options: [] })), { ticket: false, pr: true })
  assert.deepEqual(remoteReads(n('decide.ask', { question: 'Ready?', context: '{{ ticket.description }}', state: [] })), { ticket: true, pr: false })
  assert.deepEqual(remoteReads(n('logic.wait', { minutes: 5 })), { ticket: false, pr: false })
  // Paths under &&, ||, ! and in lists count
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'inputs.go && !(ticket.labels contains "x" || inputs.go)' })), { ticket: true, pr: false })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'inputs.go || pr.checks == "passing"' })), { ticket: false, pr: true })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'ticket.priority in ["urgent", "high"]' })), { ticket: true, pr: false })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'pr.checks ==' })), { ticket: false, pr: false }, 'a condition that does not parse reads nothing (the checker reports it)')
  assert.deepEqual(remoteReads(n('no.such.kind', {})), { ticket: false, pr: false })
  assert.deepEqual(remoteReads(n('decide.ask', { question: 'Ready?', state: ['ticket.id', 'pr.url'], options: [] })), { ticket: false, pr: false })
  assert.deepEqual(remoteReads(n('decide.ask', { question: 'Ready?', state: [' pr.checks '], options: [] })), { ticket: false, pr: true })
})

test('remoteReads: a bare ticket or pr compared with null is a presence check, not a read', () => {
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'pr == null' })), { ticket: false, pr: false })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'null != ticket' })), { ticket: false, pr: false })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'pr == null || pr.checks == "passing"' })), { ticket: false, pr: true })
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'ticket == "x"' })), { ticket: true, pr: false }, 'only null comparisons are exempt')
  assert.deepEqual(remoteReads(n('action.setNote', { mode: 'replace', note: '{{ pr }}' })), { ticket: false, pr: true }, 'a bare root in a template still reads')
})

test('remoteReads: an escaped hole in a shell command is not a read', () => {
  assert.deepEqual(remoteReads(n('action.shell', { command: 'echo \\{{ pr.number }}' })), { ticket: false, pr: false })
  assert.deepEqual(remoteReads(n('action.shell', { command: 'echo {{ pr.number }}' })), { ticket: false, pr: true })
})

test('the scope types the new fields; enums check, wrong literals are errors', () => {
  assert.equal(typeAt(scope, ['ticket', 'statusKind']).type.kind, 'enum')
  assert.equal(typeAt(scope, ['pr', 'failedChecks']).type.kind, 'list')
  assert.deepEqual(checkExpr('pr.checks == "passing" && ticket.assignedToMe', scope, 'boolean'), [])
  assert.ok(checkExpr('pr.checks == "green"', scope, 'boolean').length > 0)
  assert.ok(checkExpr('ticket.priority == "p1"', scope, 'boolean').length > 0)
})

test('prRemote: a provider view as the run reads it', () => {
  const view = { number: 12, state: 'OPEN', mergeable: 'CONFLICTING', headSha: 'abc', checks: 'failing', failed: ['lint'], commentTimes: [], review: 'approved' }
  assert.deepEqual(prRemote(view), { number: 12, state: 'open', mergeable: 'conflicting', checks: 'failing', failedChecks: ['lint'], review: 'approved' })
  const { review, ...noReview } = view
  assert.equal(prRemote(noReview).review, 'none')
})

test('prRemote: a malformed provider view is a clear error, not a TypeError', () => {
  const view = { number: 12, state: 'OPEN', mergeable: 'CONFLICTING', headSha: 'abc', checks: 'failing', failed: ['lint'], commentTimes: [] }
  for (const bad of [{ number: '12' }, { number: undefined }, { state: undefined }, { mergeable: null }, { checks: 3 }, { failed: 'lint' }, { failed: undefined }]) {
    assert.throws(() => prRemote({ ...view, ...bad }), (err) => !(err instanceof TypeError) && err.message === "the provider's answer is malformed", JSON.stringify(bad))
  }
  assert.throws(() => prRemote(null), { message: "the provider's answer is malformed" })
})

// ---- Read ticket: the full read and the pr pick ----

const D = { title: 'T', description: '', status: 'Todo', statusKind: 'unstarted', assignee: null, assignedToMe: false, labels: [], priority: 'none' }

test('pickPr: the newest open PR; none open → the newest; none → null', () => {
  const pr = (url, state) => ({ url, state })
  assert.equal(pickPr([]), null)
  assert.equal(pickPr([pr('a', 'merged'), pr('b', 'open'), pr('c', 'open')]), 'b', 'the list is newest first: the first open one')
  assert.equal(pickPr([pr('a', 'closed'), pr('b', 'merged')]), 'a')
  assert.equal(pickPr([pr('a', 'unknown'), pr('b', 'unknown')]), 'a', 'unknown states: simply the newest')
})

test('ticketRead: defaults for a writer without the new fields; the link from the provider', () => {
  assert.deepEqual(ticketRead(D, 'https://linear.app/x/issue/ENG-1'), {
    ...D, url: 'https://linear.app/x/issue/ENG-1', branchName: '', pullRequests: [], prCount: 0, pr: null
  })
  assert.equal(ticketRead(D, null).url, '', 'no link anywhere: empty text')
  const prs = [{ url: 'https://github.com/o/r/pull/2', state: 'merged' }, { url: 'https://github.com/o/r/pull/1', state: 'open' }]
  const r = ticketRead({ ...D, url: 'https://own/link', branchName: 'sam/eng-1-fix', pullRequests: prs }, 'https://fallback')
  assert.deepEqual([r.url, r.branchName, r.prCount, r.pr], ['https://own/link', 'sam/eng-1-fix', 2, 'https://github.com/o/r/pull/1'])
  assert.deepEqual(r.pullRequests, prs)
})

test('ticketRead: malformed new fields from a plugin fall back, never throw', () => {
  const r = ticketRead({ ...D, branchName: 7, url: '', pullRequests: [{ url: 'u', state: 'weird' }, null, { url: 3 }, { url: 'u', state: 'open' }] }, 'https://f')
  assert.deepEqual([r.branchName, r.url], ['', 'https://f'])
  assert.deepEqual(r.pullRequests, [{ url: 'u', state: 'unknown' }], 'bad entries dropped, a state it does not know is unknown, the same URL once')
})

test('ticketRead: a status kind or priority outside the lists falls back', () => {
  const r = ticketRead({ ...D, statusKind: 'weird', priority: 9 }, null)
  assert.deepEqual([r.statusKind, r.priority], ['backlog', 'none'])
  const ok = ticketRead({ ...D, statusKind: 'started', priority: 'high' }, null)
  assert.deepEqual([ok.statusKind, ok.priority], ['started', 'high'])
})

test('ticketRead: only the known fields, typed; description and PR list capped', () => {
  const r = ticketRead({ ...D, title: 5, description: 'x'.repeat(MAX_TICKET_DESCRIPTION + 10), assignee: 4, labels: ['a', 3, null, 'b'], secret: 'token', extra: { a: 1 } }, null)
  assert.equal(r.secret, undefined)
  assert.equal(r.extra, undefined)
  assert.deepEqual([r.title, r.assignee, r.labels], ['', null, ['a', 'b']])
  assert.equal(r.description.length, MAX_TICKET_DESCRIPTION + '…(truncated)'.length)
  assert.ok(r.description.endsWith('…(truncated)'))
  assert.deepEqual(Object.keys(ticketRead(D, null)).sort(), ['assignedToMe', 'assignee', 'branchName', 'description', 'labels', 'pr', 'prCount', 'priority', 'pullRequests', 'status', 'statusKind', 'title', 'url'])
  const many = Array.from({ length: 80 }, (_, i) => ({ url: `https://github.com/o/r/pull/${i}`, state: 'open' }))
  const m = ticketRead({ ...D, pullRequests: many }, null)
  assert.deepEqual([m.pullRequests.length, m.prCount], [50, 50])
})

test('the scope types the Read ticket fields on ticket.*', () => {
  assert.equal(typeAt(scope, ['ticket', 'branchName']).type.kind, 'string')
  assert.equal(typeAt(scope, ['ticket', 'prCount']).type.kind, 'number')
  assert.equal(typeAt(scope, ['ticket', 'pr']).type.nullable, true)
  assert.equal(typeAt(scope, ['ticket', 'pullRequests']).type.kind, 'list')
  assert.deepEqual(checkExpr('ticket.pr != null && ticket.prCount == 1 && ticket.url != ""', scope, 'boolean'), [])
  assert.deepEqual(remoteReads(n('logic.if', { condition: 'ticket.branchName == ""' })), { ticket: true, pr: false }, 'the new fields need a read')
})
