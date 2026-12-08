// scripts/claudeUsageLimits.test.mjs — Claude's plan limits from Claude Code's sign-in and the usage endpoint (never called for real here).
import test from 'node:test'
import assert from 'node:assert/strict'
import { KEYCHAIN_NOTE, SIGN_IN_NOTE, USAGE_URL, accessToken, fetchClaudeLimits, parseClaudeLimits, readClaudeCredentials } from '../plugins/claude/server/claudeLimits.ts'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const creds = (o) => JSON.stringify({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'r', expiresAt: NOW + 60_000, ...o } })
const reply = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test('accessToken: the OAuth access token while it has not expired', () => {
  assert.equal(accessToken(creds(), NOW), 'tok')
  assert.equal(accessToken(creds({ expiresAt: NOW }), NOW), undefined)
  assert.equal(accessToken(creds({ expiresAt: undefined }), NOW), 'tok')
  assert.equal(accessToken('{}', NOW), undefined)
  assert.equal(accessToken('nope', NOW), undefined)
  assert.equal(accessToken(undefined, NOW), undefined)
})

test('parseClaudeLimits: the limits array, model-scoped ones labelled with the model', () => {
  const body = {
    five_hour: null,
    seven_day: { utilization: 82, resets_at: '2026-12-08T16:59:59.985414+00:00' },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 82, percent_precise: 81.6, resets_at: '2026-12-08T16:59:59.985414+00:00', scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 80, percent_precise: 79.6, resets_at: '2026-12-08T16:59:59.985550+00:00', scope: { model: { id: null, display_name: 'Fable' } } },
      { kind: 'session', group: 'five_hour', percent: 12, resets_at: '2026-12-08T14:00:00Z' },
      { kind: 'odd', group: 'monthly_thing', percent: 5 },
      { kind: 'broken', group: 'weekly' }
    ]
  }
  assert.deepEqual(parseClaudeLimits(body), [
    { label: 'Weekly', usedPercent: 81.6, resetsAt: '2026-12-08T16:59:59.985Z', windowMs: 7 * 24 * 3_600_000 },
    { label: 'Weekly · Fable', usedPercent: 79.6, resetsAt: '2026-12-08T16:59:59.985Z', windowMs: 7 * 24 * 3_600_000 },
    { label: '5-hour', usedPercent: 12, resetsAt: '2026-12-08T14:00:00.000Z', windowMs: 5 * 3_600_000 },
    { label: 'Monthly thing', usedPercent: 5 }
  ])
})

test('parseClaudeLimits: the legacy keys when there is no limits array', () => {
  assert.deepEqual(parseClaudeLimits({
    five_hour: { utilization: 30, resets_at: '2026-12-08T14:00:00Z' },
    seven_day: { utilization: 50, resets_at: null },
    seven_day_opus: { utilization: 70, resets_at: '2026-12-10T00:00:00Z' },
    seven_day_sonnet: null,
    seven_day_oauth_apps: { utilization: 1 }
  }), [
    { label: '5-hour', usedPercent: 30, resetsAt: '2026-12-08T14:00:00.000Z', windowMs: 5 * 3_600_000 },
    { label: 'Weekly', usedPercent: 50, windowMs: 7 * 24 * 3_600_000 },
    { label: 'Weekly · Opus', usedPercent: 70, resetsAt: '2026-12-10T00:00:00.000Z', windowMs: 7 * 24 * 3_600_000 }
  ])
  assert.deepEqual(parseClaudeLimits(null), [])
})

test('fetchClaudeLimits: asks the endpoint with the token', async () => {
  const asked = []
  const fetch = async (url, init) => {
    asked.push({ url, auth: init.headers.Authorization, beta: init.headers['anthropic-beta'], redirect: init.redirect })
    return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10, resets_at: '2026-12-08T14:00:00Z' } }) }
  }
  const got = await fetchClaudeLimits({ readCredentials: async () => creds(), fetch, now: () => NOW })
  assert.deepEqual(asked, [{ url: USAGE_URL, auth: 'Bearer tok', beta: 'oauth-2025-04-20', redirect: 'error' }])
  assert.equal(got.limits.length, 1)
  assert.equal(got.note, undefined)
})

test('fetchClaudeLimits: an expired sign-in or a 401 asks for a fresh one, no stored sign-in says nothing; other failures say why', async () => {
  const never = async () => { throw new Error('must not be called') }
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => undefined, fetch: never, now: () => NOW }), { limits: [] })
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => '{}', fetch: never, now: () => NOW }), { limits: [] })
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => creds({ expiresAt: NOW - 1 }), fetch: never, now: () => NOW }), { limits: [], note: SIGN_IN_NOTE })
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => { throw new Error('keychain') }, fetch: never, now: () => NOW }), { limits: [] })
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => creds(), fetch: reply(401, {}), now: () => NOW }), { limits: [], note: SIGN_IN_NOTE })
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => creds(), fetch: reply(429, {}), now: () => NOW }), { limits: [], note: 'Plan limits could not be read: HTTP 429' })
  const offline = async () => { throw new Error('getaddrinfo ENOTFOUND') }
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => creds(), fetch: offline, now: () => NOW }), { limits: [], note: 'Plan limits could not be read: getaddrinfo ENOTFOUND' })
})

test('Keychain: a killed (timed out) security call is its own note, not a silent fallback', async () => {
  const run = (_f, _a, _o, cb) => cb(Object.assign(new Error('killed'), { killed: true }), '')
  const got = await readClaudeCredentials('darwin', { CLAUDE_CONFIG_DIR: '/no/such/dir' }, run)
  assert.deepEqual(got, { timedOut: true })
  const never = async () => { throw new Error('must not be called') }
  assert.deepEqual(await fetchClaudeLimits({ readCredentials: async () => got, fetch: never, now: () => NOW }), { limits: [], note: KEYCHAIN_NOTE })
  // a plain failure still falls back to the file (none here)
  const fail = (_f, _a, _o, cb) => cb(new Error('not found'), '')
  assert.equal(await readClaudeCredentials('darwin', { CLAUDE_CONFIG_DIR: '/no/such/dir' }, fail), undefined)
  const ok = (_f, _a, _o, cb) => cb(null, ' {"x":1}\n')
  assert.equal(await readClaudeCredentials('darwin', {}, ok), '{"x":1}')
})
