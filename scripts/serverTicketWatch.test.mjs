// scripts/serverTicketWatch.test.mjs — Workflows W3c: the ticket watch (server/src/workflows/ticketWatch.ts):
// which tickets a project links, how a provider's answer compares with what was seen (Task 4), and the
// watch itself over fake providers and a fake clock (Task 5).
import test from 'node:test'
import assert from 'node:assert/strict'
import { branchTicket, diffStatuses, linkedTickets } from '../server/src/workflows/ticketWatch.ts'

const wt = (id, branch, more = {}) => ({ id, name: id, path: `/${id}`, branch, isMain: false, loaded: true, sessions: [], ...more })

test('linkedTickets: each ticket linked on a branch a worktree on disk has checked out, with every worktree that links it', () => {
  const project = {
    repositories: [
      {
        id: 'r1',
        branchData: { a: { ticket: 'ENG-7' }, gone: { ticket: 'ENG-9' }, d: { note: 'no ticket' }, e: { ticket: '' }, unused: { ticket: 'ENG-5' }, c: { ticket: 'ENG-8' } },
        worktrees: [wt('wa', 'a'), wt('wg', 'gone', { missing: true }), wt('wd', 'd'), wt('we', 'e'), wt('wh', undefined), wt('wk', 'constructor'), wt('wc', 'c')]
      },
      { id: 'r2', branchData: { a: { ticket: 'ENG-7' } }, worktrees: [wt('x', 'a')] }
    ]
  }
  assert.deepEqual([...linkedTickets(project)], [
    ['ENG-7', [{ repoId: 'r1', worktreeId: 'wa', branch: 'a' }, { repoId: 'r2', worktreeId: 'x', branch: 'a' }]],
    ['ENG-8', [{ repoId: 'r1', worktreeId: 'wc', branch: 'c' }]]
  ])
  assert.deepEqual([...linkedTickets({ repositories: [] })], [])
})

test("branchTicket: the branch's ticket; none for no entry, no ticket, an empty one, or a name an object inherits", () => {
  const repo = { branchData: { a: { ticket: 'ENG-7' }, d: { note: 'x' }, e: { ticket: '' } } }
  assert.equal(branchTicket(repo, 'a'), 'ENG-7')
  assert.equal(branchTicket(repo, 'd'), undefined)
  assert.equal(branchTicket(repo, 'e'), undefined)
  assert.equal(branchTicket(repo, 'nope'), undefined)
  assert.equal(branchTicket(repo, 'constructor'), undefined)
})

test('diffStatuses: a first sight is a baseline; another status is a change; the same id under a new name is a rename', () => {
  const seen = new Map([
    ['A-1', { status: 'Todo', statusId: 's1' }],
    ['A-2', { status: 'Todo', statusId: 's1' }],
    ['A-3', { status: 'Todo' }],
    ['A-4', { status: 'Todo', statusId: 's1' }]
  ])
  const answer = {
    'A-1': { status: 'In Review', statusId: 's2' },
    'A-2': { status: 'To do', statusId: 's1' },
    'A-3': { status: 'Done' },
    'A-4': { status: 'Todo', statusId: 's9' },
    'A-5': { status: 'Todo', statusId: 's1' }
  }
  const r = diffStatuses(seen, answer, ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'])
  assert.deepEqual(r.changes, [{ ticketId: 'A-1', from: 'Todo', to: 'In Review' }, { ticketId: 'A-3', from: 'Todo', to: 'Done' }])
  assert.deepEqual([...r.seen], [['A-1', answer['A-1']], ['A-2', answer['A-2']], ['A-3', answer['A-3']], ['A-4', answer['A-4']], ['A-5', answer['A-5']]])
  assert.equal(seen.get('A-1').status, 'Todo', 'the old map is left as it was')
})

test('diffStatuses: left out of the answer, not asked, or no status name: forgotten; each asked id counts once', () => {
  const seen = new Map([['A-1', { status: 'Todo' }], ['A-2', { status: 'Todo' }], ['A-3', { status: 'Todo' }], ['A-4', { status: 'Todo' }]])
  const answer = { 'A-2': { status: 'Done' }, 'A-3': { status: '' }, 'A-4': 'Done', 'A-9': { status: 'Done' } }
  const r = diffStatuses(seen, answer, ['A-1', 'A-3', 'A-4', 'A-4'])
  assert.deepEqual([[...r.seen], r.changes], [[], []], 'A-2 was answered but not asked; A-9 neither seen nor asked')
  const twice = diffStatuses(new Map([['A-2', { status: 'Todo' }]]), { 'A-2': { status: 'Done' } }, ['A-2', 'A-2'])
  assert.deepEqual(twice.changes, [{ ticketId: 'A-2', from: 'Todo', to: 'Done' }])
  assert.deepEqual([...diffStatuses(seen, null, ['A-1']).seen], [], 'no answer at all: everything forgotten')
  assert.deepEqual([...diffStatuses(new Map(), { 'A-1': { status: 'Todo', statusId: 7 } }, ['A-1']).seen], [['A-1', { status: 'Todo' }]], 'a status id that is not text is dropped')
})
