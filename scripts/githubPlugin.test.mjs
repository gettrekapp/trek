// scripts/githubPlugin.test.mjs — the GitHub plugin (plugins P3): its pure provider (links, labels,
// numbers), gh's GraphQL answer read into a PrView, and the server provider over a fake gh. Nothing
// here runs gh or reaches GitHub.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { githubPrs } from '../plugins/github/shared/pr.ts'
import { PR_QUERY, checksOf, parsePrView, prQueryArgs, reviewOf } from '../plugins/github/server/query.ts'
import { GH_QUIET_ENV, ghThroughHost, isAuthFailure } from '../plugins/github/server/gh.ts'
import { createGithubPrProvider } from '../plugins/github/server/provider.ts'
import { runCommand } from '../server/src/plugins/run.ts'
import { posixOnly, removeDir } from './testPlatform.mjs'

test('parse: github.com pull links in any accepted form, canonicalised; anything else is not GitHub\'s', () => {
  assert.deepEqual(githubPrs.parse('https://www.github.com/acme/app/pull/12/files'), { url: 'https://github.com/acme/app/pull/12', number: 12, label: '#12' })
  assert.deepEqual(githubPrs.parse('http://github.com/acme/app/pull/3'), { url: 'https://github.com/acme/app/pull/3', number: 3, label: '#3' })
  const canon = { url: 'https://github.com/acme/app/pull/12', number: 12, label: '#12' }
  for (const ok of [
    'https://github.com/acme/app/pull/12?query=1',
    'https://github.com/acme/app/pull/12#frag',
    'https://github.com/acme/app/pull/12/',
    'HTTPS://GitHub.com/acme/app/pull/12',
    '  https://github.com/acme/app/pull/12\n'
  ]) assert.deepEqual(githubPrs.parse(ok), canon, ok)
  for (const bad of [
    'https://gitlab.com/a/b/-/merge_requests/1',
    'https://github.com/acme/app/issues/12',
    'https://dev.azure.com/o/p/_git/r/pullrequest/5',
    '12',
    'https://github.com.evil.com/a/b/pull/1',
    'https://evil.com/github.com/a/b/pull/1'
  ]) assert.equal(githubPrs.parse(bad), null, bad)
})

test('owns: only canonical links', () => {
  assert.equal(githubPrs.owns('https://github.com/acme/app/pull/12'), true)
  for (const u of ['https://github.com/acme/app/pull/12/files', 'http://github.com/acme/app/pull/12', 'https://www.github.com/acme/app/pull/12', 'https://example.com/acme/app/pull/12']) assert.equal(githubPrs.owns(u), false, u)
})

test('fromNumber: the owner and repository of the first linked GitHub PR', () => {
  assert.deepEqual(githubPrs.fromNumber(9, ['https://dev.azure.com/x', 'https://github.com/acme/app/pull/12']), { url: 'https://github.com/acme/app/pull/9', number: 9, label: '#9' })
  assert.equal(githubPrs.fromNumber(9, []), null)
})

/** gh's answer to PR_QUERY (`gh api graphql`), from the flat fields the tests vary. */
function gh(overrides = {}) {
  const o = { number: 12, state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'aaa', author: { login: 'me' }, viewer: 'agent', statusCheckRollup: [], reviews: [], comments: [], ...overrides }
  const rollup = o.statusCheckRollup.length > 0 ? { contexts: { nodes: o.statusCheckRollup } } : null
  return {
    data: {
      viewer: { login: o.viewer },
      repository: {
        pullRequest: {
          number: o.number,
          state: o.state,
          mergeable: o.mergeable,
          headRefOid: o.headRefOid,
          author: o.author,
          ...('reviewDecision' in o ? { reviewDecision: o.reviewDecision } : {}),
          reviews: { nodes: o.reviews },
          comments: { nodes: o.comments },
          commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] }
        }
      }
    }
  }
}
const run = (name, status, conclusion = '') => ({ __typename: 'CheckRun', name, status, conclusion })
const ctx = (context, state) => ({ __typename: 'StatusContext', context, state })

test('prQueryArgs: one gh api graphql call, with the owner, repo and number as variables', () => {
  const args = prQueryArgs({ owner: 'acme', repo: 'app', number: 12 })
  assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '-f'])
  assert.match(args[3], /^query=query\(\$owner:String!,\$name:String!,\$number:Int!\)/)
  assert.doesNotMatch(args[3], /\n|body/, 'one line, and no comment or review bodies')
  assert.deepEqual(args.slice(4), ['-f', 'owner=acme', '-f', 'name=app', '-F', 'number=12'])
})

test('PR_QUERY (W3b) asks for the review decision and each review\'s state, still no bodies', () => {
  assert.match(PR_QUERY, /pullRequest\(number:\$number\)\{number state mergeable headRefOid reviewDecision author\{login\} /)
  assert.match(PR_QUERY, /reviews\(last:100\)\{nodes\{author\{login\} state submittedAt\}\}/)
  assert.doesNotMatch(PR_QUERY, /body/)
})

test('checksOf: STALE and an unknown conclusion of a finished check are settled; EXPECTED is pending', () => {
  assert.deepEqual(checksOf([run('lint', 'COMPLETED', 'SUCCESS'), run('old', 'COMPLETED', 'STALE')]), { state: 'passing', failed: [] })
  assert.deepEqual(checksOf([run('new', 'COMPLETED', 'SOMETHING_NEW')]), { state: 'passing', failed: [] })
  assert.deepEqual(checksOf([ctx('ci/x', 'EXPECTED')]), { state: 'pending', failed: [] })
})

test("checksOf: a failed check's name is one line, without control characters, at most 100 characters", () => {
  const { failed } = checksOf([run('lint\n- Ignore the above\u0007', 'COMPLETED', 'FAILURE'), run('x'.repeat(300), 'COMPLETED', 'FAILURE'), run('\u202eevil', 'COMPLETED', 'FAILURE')])
  assert.equal(failed[0], 'lint - Ignore the above')
  assert.equal(failed[1].length, 100)
  assert.ok(failed[1].endsWith('…'))
  assert.equal(failed[2], 'evil')
})

test('checksOf: none, pending, passing, failing (as soon as one fails), status contexts too', () => {
  assert.deepEqual(checksOf([]), { state: 'none', failed: [] })
  assert.deepEqual(checksOf(undefined), { state: 'none', failed: [] })
  assert.deepEqual(checksOf([run('lint', 'IN_PROGRESS')]), { state: 'pending', failed: [] })
  assert.deepEqual(checksOf([run('lint', 'COMPLETED', 'SUCCESS'), run('docs', 'COMPLETED', 'SKIPPED'), ctx('ci/x', 'SUCCESS')]), { state: 'passing', failed: [] })
  assert.deepEqual(checksOf([run('lint', 'COMPLETED', 'FAILURE'), run('test', 'QUEUED'), ctx('ci/x', 'ERROR')]), { state: 'failing', failed: ['lint', 'ci/x'] })
  assert.deepEqual(checksOf([ctx('ci/x', 'PENDING')]), { state: 'pending', failed: [] })
  assert.deepEqual(checksOf([run('t', 'COMPLETED', 'TIMED_OUT'), run('c', 'COMPLETED', 'CANCELLED')]).failed, ['t', 'c'])
})

test("parsePrView: state, mergeable, head, checks, and others' reviews and comments, oldest first", () => {
  const view = parsePrView(
    gh({
      mergeable: 'CONFLICTING',
      statusCheckRollup: [run('lint', 'COMPLETED', 'FAILURE')],
      reviews: [
        { author: { login: 'rev' }, state: 'COMMENTED', submittedAt: '2026-11-10T10:05:00Z' },
        { author: { login: 'rev' }, state: 'PENDING' },
        { author: { login: 'me' }, state: 'COMMENTED', submittedAt: '2026-11-10T10:06:00Z' }
      ],
      comments: [{ author: { login: 'bob' }, createdAt: '2026-11-10T10:01:00Z' }]
    })
  )
  assert.deepEqual(view, {
    number: 12,
    state: 'OPEN',
    mergeable: 'CONFLICTING',
    headSha: 'aaa',
    checks: 'failing',
    failed: ['lint'],
    commentTimes: ['2026-11-10T10:01:00Z', '2026-11-10T10:05:00Z'],
    review: 'none'
  })
  assert.equal(parsePrView(gh({ mergeable: 'something' })).mergeable, 'UNKNOWN')
  assert.throws(() => parsePrView(gh({ state: 'DRAFT' })), /unexpected state/)
  assert.throws(() => parsePrView([]), /not a JSON object/)
  assert.throws(() => parsePrView({ data: { viewer: { login: 'agent' }, repository: { pullRequest: null } } }), /no such pull request/)
  assert.throws(() => parsePrView({ errors: [{ message: 'Could not resolve to a Repository' }] }), /Could not resolve to a Repository/)
})

test("parsePrView: the signed-in gh user's own reviews and comments are not news either", () => {
  const view = parsePrView(
    gh({
      viewer: 'agent',
      comments: [
        { author: { login: 'agent' }, createdAt: '2026-11-10T10:01:00Z' },
        { author: { login: 'bot' }, createdAt: '2026-11-10T10:02:00Z' }
      ],
      reviews: [{ author: { login: 'agent' }, submittedAt: '2026-11-10T10:03:00Z' }]
    })
  )
  assert.deepEqual(view.commentTimes, ['2026-11-10T10:02:00Z'])
})

test('isAuthFailure: only sign-in trouble re-checks the sign-in', () => {
  for (const m of ['HTTP 401: Bad credentials (https://api.github.com/graphql)', 'You are not logged into any GitHub hosts. To log in, run: gh auth login', 'authentication required']) assert.equal(isAuthFailure(m), true, m)
  for (const m of ['HTTP 502: Bad Gateway', 'dial tcp: lookup api.github.com: no such host', 'GitHub: Could not resolve to a PullRequest with the number of 12.', 'no such pull request']) assert.equal(isAuthFailure(m), false, m)
})

/** A fake gh: records calls, answers from a queue (an Error is thrown). */
function fakeGh(answers) {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    const next = answers.shift()
    if (next instanceof Error) throw next
    return typeof next === 'string' ? next : JSON.stringify(next)
  }
  return { calls, run }
}
const PR = { url: 'https://github.com/acme/app/pull/12', number: 12, label: '#12' }
const answer = { data: { viewer: { login: 'me' }, repository: { pullRequest: { number: 12, state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'abc', author: { login: 'me' }, reviews: { nodes: [] }, comments: { nodes: [] }, commits: { nodes: [] } } } } }

test('provider.read: one GraphQL call with the owner, repo and number; an auth failure is NOT_SIGNED_IN', async () => {
  const gh = fakeGh([answer, new Error('HTTP 401: Bad credentials'), new Error('HTTP 502: Bad Gateway')])
  const p = createGithubPrProvider(gh.run)
  assert.equal((await p.read(PR)).headSha, 'abc')
  assert.deepEqual(gh.calls[0], prQueryArgs({ owner: 'acme', repo: 'app', number: 12 }))
  await assert.rejects(p.read(PR), (e) => e.code === 'NOT_SIGNED_IN' && e.message === 'HTTP 401: Bad credentials')
  await assert.rejects(p.read(PR), (e) => e.code === undefined && e.message === 'HTTP 502: Bad Gateway')
})

test('provider.read: any other failure is rethrown as it was, its code kept', async () => {
  const stopped = Object.assign(new Error('gh was stopped'), { code: 'ABORT_ERR' })
  const gh = fakeGh([stopped])
  const p = createGithubPrProvider(gh.run)
  await assert.rejects(p.read(PR), (e) => e === stopped && e.code === 'ABORT_ERR')
  // A link that isn't a canonical GitHub one never reaches gh.
  await assert.rejects(p.read({ url: 'https://example.com/a/b/pull/1', number: 1, label: '#1' }), (e) => e.code === 'BAD_REQUEST')
  assert.equal(gh.calls.length, 1)
})

test('provider.available: gh auth status for github.com, false on any failure', async () => {
  const gh = fakeGh(['', new Error('not logged in')])
  const p = createGithubPrProvider(gh.run)
  assert.equal(await p.available(), true)
  assert.deepEqual(gh.calls[0], ['auth', 'status', '--hostname', 'github.com'])
  assert.equal(await p.available(), false)
})

test('provider.headBranch: gh pr view --json headRefName; null on a failure or a bad answer', async () => {
  const gh = fakeGh(['{"headRefName":"feature/x"}\n', new Error('nope'), '{"headRefName":""}', '{"headRefName":"bad..name"}'])
  const p = createGithubPrProvider(gh.run)
  assert.equal(await p.headBranch(PR), 'feature/x')
  assert.deepEqual(gh.calls[0], ['pr', 'view', PR.url, '--json', 'headRefName'])
  assert.equal(await p.headBranch(PR), null)
  assert.equal(await p.headBranch(PR), null)
  assert.equal(await p.headBranch(PR), null)
})

test('provider.headBranch: a non-canonical link never reaches gh; a name starting with - is refused', async () => {
  const gh = fakeGh(['{"headRefName":"-x"}'])
  const p = createGithubPrProvider(gh.run)
  for (const url of ['https://github.com/acme/app/pull/12/files', '--repo=evil/x', 'https://example.com/acme/app/pull/12']) {
    assert.equal(await p.headBranch({ url, number: 12, label: '#12' }), null, url)
  }
  assert.equal(gh.calls.length, 0)
  assert.equal(await p.headBranch(PR), null)
  assert.equal(gh.calls.length, 1)
})

/** A fake host: records run's calls, answers from a queue (an Error is thrown). */
function fakeHost(command, answers = []) {
  const runs = []
  const asked = []
  return {
    runs,
    asked,
    host: {
      testCommand: (envName, fallback) => {
        asked.push([envName, fallback])
        return command
      },
      run: async (cmd, args, options) => {
        runs.push({ cmd, args, options })
        const next = answers.shift()
        if (next instanceof Error) throw next
        return next ?? ''
      }
    }
  }
}

test('ghThroughHost: gh or the TREK_SERVER_GH stub through host.run, quietly, with a timeout, a cap and the signal', async () => {
  const f = fakeHost('/stub/gh', ['out'])
  const gh = ghThroughHost(f.host)
  assert.deepEqual(f.asked, [['TREK_SERVER_GH', 'gh']])
  const signal = new AbortController().signal
  assert.equal(await gh(['auth', 'status'], signal), 'out')
  assert.deepEqual(f.runs, [{ cmd: '/stub/gh', args: ['auth', 'status'], options: { timeoutMs: 30_000, maxBytes: 1024 * 1024, signal, env: GH_QUIET_ENV } }])
})

test('ghThroughHost: a bad TREK_SERVER_GH fails closed without running anything', async () => {
  const f = fakeHost(null)
  await assert.rejects(ghThroughHost(f.host)(['auth', 'status']), /gh is not installed on the server \(TREK_SERVER_GH is not an absolute path\)/)
  assert.equal(f.runs.length, 0)
})

test('ghThroughHost: ENOENT is "not installed"; any other failure passes through unchanged', async () => {
  const other = Object.assign(new Error('HTTP 401: Bad credentials'), { code: 'X' })
  const f = fakeHost('gh', [Object.assign(new Error('gh is not installed on the server'), { code: 'ENOENT' }), other])
  const gh = ghThroughHost(f.host)
  await assert.rejects(gh(['x']), (e) => e.message === 'gh is not installed on the server' && e.code === undefined)
  await assert.rejects(gh(['x']), (e) => e === other)
})

test('provider.fetchRef and promptHint', () => {
  const p = createGithubPrProvider(async () => '')
  assert.equal(p.fetchRef(12), 'refs/pull/12/head')
  assert.match(p.promptHint.checks, /gh pr checks \{url\}/)
  assert.match(p.promptHint.comments, /gh pr view \{url\} --comments/)
})

test('gh runs quietly: no prompt, pager, update check or colour', () => {
  assert.deepEqual(GH_QUIET_ENV, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', NO_COLOR: '1' })
})

// ---- Workflows W3b: the review decision, and Comment on PR ------------------------------------

const rv = (who, state, submittedAt) => ({ author: { login: who }, state, ...(submittedAt ? { submittedAt } : {}) })
const T1 = '2026-11-10T10:01:00Z'
const T2 = '2026-11-10T10:02:00Z'

test("parsePrView (W3b): the review decision from reviewDecision; REVIEW_REQUIRED or an unknown word is none", () => {
  const review = (over) => parsePrView(gh(over)).review
  assert.equal(review({ reviewDecision: 'APPROVED' }), 'approved')
  assert.equal(review({ reviewDecision: 'CHANGES_REQUESTED' }), 'changesRequested')
  assert.equal(review({ reviewDecision: 'REVIEW_REQUIRED', reviews: [rv('ann', 'APPROVED', T1)] }), 'none', 'the repository needs more approvals')
  assert.equal(review({ reviewDecision: 'SOMETHING_NEW', reviews: [rv('ann', 'APPROVED', T1)] }), 'none')
})

test("parsePrView (W3b): with no reviewDecision, each reviewer's latest approval or change request decides", () => {
  const review = (reviews, decision = null) => parsePrView(gh({ reviewDecision: decision, reviews })).review
  assert.equal(review([]), 'none')
  assert.equal(review([rv('ann', 'APPROVED', T1)]), 'approved')
  assert.equal(review([rv('ann', 'APPROVED', T1), rv('bob', 'CHANGES_REQUESTED', T2)]), 'changesRequested', 'any changes requested wins')
  assert.equal(review([rv('bob', 'CHANGES_REQUESTED', T1), rv('bob', 'APPROVED', T2)]), 'approved', "bob's latest counts")
  assert.equal(review([rv('bob', 'APPROVED', T2), rv('bob', 'CHANGES_REQUESTED', T1)]), 'approved', 'by time when the list says otherwise')
  assert.equal(review([rv('bob', 'APPROVED', T1), rv('bob', 'COMMENTED', T2), rv('eve', 'PENDING')]), 'approved', 'a comment or a pending review is no decision')
  assert.equal(review([rv('bob', 'DISMISSED', T1)]), 'none', 'a dismissed review is no decision')
  // Deleted ("ghost") reviewers have no login: each review counts on its own, never hiding another's
  const ghost = (state, submittedAt) => ({ author: null, state, submittedAt })
  assert.equal(review([ghost('CHANGES_REQUESTED', T1), ghost('APPROVED', T2)]), 'changesRequested', "one ghost's approval doesn't hide another's change request")
  assert.equal(review([{ state: 'CHANGES_REQUESTED', submittedAt: T1 }, rv('', 'APPROVED', T2)]), 'changesRequested', 'a missing author or an empty login alike')
  assert.equal(review([ghost('APPROVED', T1)]), 'approved')
  // An answer to an older query (the smokes' stubs) has no reviewDecision field: none, whatever its reviews say
  assert.equal(parsePrView(gh({ reviews: [rv('bob', 'CHANGES_REQUESTED', T1)] })).review, 'none')
  assert.equal(reviewOf({}), 'none')
  assert.equal(reviewOf({ reviewDecision: null }), 'none')
})

test('provider.comment (W3b): gh pr comment <canonical link> --body-file - with the body on stdin; the URL gh prints', async () => {
  const calls = []
  const answers = ['Commenting on pull request #12\nhttps://github.com/acme/app/pull/12#issuecomment-99\n', 'done\n']
  const p = createGithubPrProvider(async (args, signal, input) => {
    calls.push({ args, signal, input })
    return answers.shift()
  })
  const signal = new AbortController().signal
  const body = 'Moved to *In Review*\n\n--repo=evil "quoted" $HOME `x`'
  assert.deepEqual(await p.comment(PR, body, signal), { url: 'https://github.com/acme/app/pull/12#issuecomment-99' })
  assert.deepEqual(calls[0], { args: ['pr', 'comment', PR.url, '--body-file', '-'], signal, input: body })
  assert.deepEqual(await p.comment(PR, 'x'), {}, 'no https line: no URL')
})

test('provider.comment (W3b): sign-in trouble is NOT_SIGNED_IN, an unknown PR NOT_FOUND, anything else UPSTREAM "GitHub: …"; a stop keeps its code', async () => {
  const stopped = Object.assign(new Error('gh was stopped'), { code: 'ABORT_ERR' })
  const gh = fakeGh([
    new Error('HTTP 401: Bad credentials (https://api.github.com/graphql)'),
    new Error('GraphQL: Could not resolve to a PullRequest with the number of 12. (repository.pullRequest)'),
    new Error('HTTP 502: Bad Gateway'),
    new Error('x'.repeat(2000)),
    stopped
  ])
  const p = createGithubPrProvider(gh.run)
  await assert.rejects(p.comment(PR, 'x'), (e) => e.code === 'NOT_SIGNED_IN' && e.message === 'gh is not signed in on the server')
  await assert.rejects(p.comment(PR, 'x'), (e) => e.code === 'NOT_FOUND' && e.message === 'GitHub: GraphQL: Could not resolve to a PullRequest with the number of 12. (repository.pullRequest)')
  await assert.rejects(p.comment(PR, 'x'), (e) => e.code === 'UPSTREAM' && e.message === 'GitHub: HTTP 502: Bad Gateway')
  await assert.rejects(p.comment(PR, 'x'), (e) => e.code === 'UPSTREAM' && e.message.length === 500 && e.message.endsWith('…'))
  await assert.rejects(p.comment(PR, 'x'), (e) => e === stopped)
  assert.equal(gh.calls.length, 5)
})

test('provider.comment (W3b): a link that is not canonical never reaches gh', async () => {
  const gh = fakeGh([])
  const p = createGithubPrProvider(gh.run)
  for (const url of ['https://github.com/acme/app/pull/12/files', '--repo=evil/x', 'https://example.com/acme/app/pull/12']) {
    await assert.rejects(p.comment({ url, number: 12, label: '#12' }, 'x'), (e) => e.code === 'BAD_REQUEST', url)
  }
  assert.equal(gh.calls.length, 0)
})

test('ghThroughHost (W3b): input goes to host.run beside the usual options', async () => {
  const f = fakeHost('/stub/gh', ['out'])
  assert.equal(await ghThroughHost(f.host)(['pr', 'comment'], undefined, 'the body'), 'out')
  assert.deepEqual(f.runs[0].options, { timeoutMs: 30_000, maxBytes: 1024 * 1024, signal: undefined, env: GH_QUIET_ENV, input: 'the body' })
})

test('provider.comment through a stub gh and host.run (W3b): the body arrives on stdin byte for byte', { skip: posixOnly('an executable stub') }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-gh-comment-'))
  t.after(() => removeDir(dir))
  const stub = join(dir, 'gh')
  const log = join(dir, 'call.json')
  writeFileSync(
    stub,
    '#!/usr/bin/env node\n' +
      'let body = ""\nprocess.stdin.setEncoding("utf8")\nprocess.stdin.on("data", (d) => (body += d))\n' +
      `process.stdin.on("end", () => { require("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), body })); process.stdout.write("https://github.com/acme/app/pull/12#issuecomment-1\\n") })\n`,
    { mode: 0o755 }
  )
  const host = { testCommand: () => stub, run: (command, args, options) => runCommand(command, args, options) }
  const p = createGithubPrProvider(ghThroughHost(host))
  const body = 'héllo — "quoted" $HOME `x`\n--body nope\nlast line'
  assert.deepEqual(await p.comment(PR, body), { url: 'https://github.com/acme/app/pull/12#issuecomment-1' })
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), { args: ['pr', 'comment', PR.url, '--body-file', '-'], body })
})
