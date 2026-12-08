// scripts/claudeUsageLogs.test.mjs — Claude Code's transcripts as usage records: one per reply, synthetic skipped, files read incrementally.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeProjectsRoot, claudeRecord, createClaudeLogScanner } from '../plugins/claude/server/claudeLogs.ts'
import { posixOnly, removeDir } from './testPlatform.mjs'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const line = ({ id = 'msg_1', req = 'req_1', model = 'claude-opus-5-5', at = '2026-12-08T11:00:00.000Z', type = 'assistant', usage = { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 } } = {}) =>
  JSON.stringify({ type, timestamp: at, requestId: req, message: { id, model, usage } }) + '\n'

function withRoot(fn) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-usage-'))
    try {
      await fn(root)
    } finally {
      removeDir(root)
    }
  }
}

test('claudeProjectsRoot: CLAUDE_CONFIG_DIR, else ~/.claude', () => {
  assert.equal(claudeProjectsRoot({ CLAUDE_CONFIG_DIR: '/x/cfg' }), join('/x/cfg', 'projects'))
  assert.match(claudeProjectsRoot({}), /\.claude[\\/]projects$/)
})

test('claudeRecord: an assistant reply with usage; others are null', () => {
  assert.deepEqual(claudeRecord(line()), { key: 'msg_1:req_1', at: Date.parse('2026-12-08T11:00:00.000Z'), model: 'claude-opus-5-5', input: 10, output: 20, cacheWrite: 30, cacheRead: 40 })
  assert.equal(claudeRecord(line({ model: '<synthetic>' })), null)
  assert.equal(claudeRecord(line({ type: 'user' })), null)
  assert.equal(claudeRecord('not json "usage"'), null)
  assert.equal(claudeRecord(line({ at: 'nope' })), null)
  assert.equal(claudeRecord(line({ usage: { input_tokens: -5, output_tokens: 'x' } })).input, 0)
})

test('scan: every jsonl under the root (subagents too), a reply counted once across lines and files', withRoot(async (root) => {
  mkdirSync(join(root, 'p1', 's1', 'subagents'), { recursive: true })
  writeFileSync(join(root, 'p1', 's1.jsonl'), line() + line() + line({ id: 'msg_2', req: 'req_2', model: 'qwen3' }))
  writeFileSync(join(root, 'p1', 's2.jsonl'), line()) // the same reply, copied into a resumed session
  writeFileSync(join(root, 'p1', 's1', 'subagents', 'a.jsonl'), line({ id: 'msg_3', req: 'req_3', model: 'claude-haiku-5-5' }))
  writeFileSync(join(root, 'p1', 'notes.txt'), line({ id: 'msg_4' }))
  const scanner = createClaudeLogScanner(() => root)
  const { records, skippedFiles } = await scanner.scan(NOW)
  assert.equal(skippedFiles, 0)
  assert.deepEqual(records.map((r) => r.model).sort(), ['claude-haiku-5-5', 'claude-opus-5-5', 'qwen3'])
}))

test('scan: files untouched for over a week are not read; a grown file is read from where it stopped', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  const old = join(root, 'p', 'old.jsonl')
  writeFileSync(old, line({ id: 'old' }))
  const tenDaysAgo = (NOW - 10 * 24 * 3_600_000) / 1000
  utimesSync(old, tenDaysAgo, tenDaysAgo)
  const live = join(root, 'p', 'live.jsonl')
  writeFileSync(live, line() + '{"type":"assistant","partial')
  const scanner = createClaudeLogScanner(() => root)
  assert.equal((await scanner.scan(NOW)).records.length, 1)
  // the partial line completes, and a new reply follows
  appendFileSync(live, '"}\n' + line({ id: 'msg_9', req: 'req_9' }))
  const second = await scanner.scan(NOW)
  assert.deepEqual(second.records.map((r) => r.key).sort(), ['msg_1:req_1', 'msg_9:req_9'])
}))

test('scan: a missing root is no records, not an error', async () => {
  const scanner = createClaudeLogScanner(() => join(tmpdir(), 'no-such-claude-root-' + process.pid))
  assert.deepEqual(await scanner.scan(NOW), { records: [], skippedFiles: 0 })
})

test('scan: callers at the same time share one scan', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  writeFileSync(join(root, 'p', 'a.jsonl'), line())
  const scanner = createClaudeLogScanner(() => root)
  const [a, b] = [scanner.scan(NOW), scanner.scan(NOW)]
  assert.equal(a, b)
  await a
}))

test('scan: copies of a reply inside one file are stored once; records older than a week are pruned', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  const f = join(root, 'p', 'a.jsonl')
  writeFileSync(f, line() + line() + line() + line({ id: 'msg_old', req: 'r_old', at: '2026-11-20T00:00:00.000Z' }))
  const scanner = createClaudeLogScanner(() => root)
  const { records } = await scanner.scan(NOW)
  assert.equal(records.length, 1)
  assert.equal(scanner.cachedRecords(), 1)
  // time moves on: the reply leaves the week and the cache
  assert.equal((await scanner.scan(NOW + 8 * 24 * 3_600_000)).records.length, 0)
  assert.equal(scanner.cachedRecords(), 0)
}))

test('scan: a file that shrinks, or is replaced by another file, is read again from the start', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  const f = join(root, 'p', 'a.jsonl')
  writeFileSync(f, line({ id: 'a', req: 'a' }) + line({ id: 'b', req: 'b' }))
  const scanner = createClaudeLogScanner(() => root)
  assert.equal((await scanner.scan(NOW)).records.length, 2)
  writeFileSync(f, line({ id: 'c', req: 'c' }))
  assert.deepEqual((await scanner.scan(NOW)).records.map((r) => r.key), ['c:c'])
  // replaced (new inode), bigger than before
  const next = join(root, 'p', 'next.tmp')
  writeFileSync(next, line({ id: 'd', req: 'd' }) + line({ id: 'e', req: 'e' }) + line({ id: 'f', req: 'f' }))
  rmSync(f)
  renameSync(next, f)
  assert.deepEqual((await scanner.scan(NOW)).records.map((r) => r.key).sort(), ['d:d', 'e:e', 'f:f'])
}))

test('scan: tiny chunks, multi-byte characters across chunk boundaries, a line spanning chunks', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  const mk = (id, text) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-08T11:00:00.000Z', requestId: id, message: { id, model: 'claude-opus-5-5', content: text, usage: { input_tokens: 1 } } }) + '\n'
  let body = ''
  for (let i = 0; i < 20; i++) body += mk('m' + i, 'é😀'.repeat(i + 1))
  writeFileSync(join(root, 'p', 'a.jsonl'), body)
  for (const chunkBytes of [1, 2, 3, 7, 64]) {
    const scanner = createClaudeLogScanner(() => root, { chunkBytes })
    const { records, skippedFiles } = await scanner.scan(NOW)
    assert.equal(records.length, 20, 'chunk ' + chunkBytes)
    assert.equal(skippedFiles, 0)
  }
}))

test('scan: a line longer than the limit skips that file, the others count', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  writeFileSync(join(root, 'p', 'big.jsonl'), 'x'.repeat(500))
  writeFileSync(join(root, 'p', 'ok.jsonl'), line())
  const got = await createClaudeLogScanner(() => root, { chunkBytes: 50, maxLineBytes: 200 }).scan(NOW)
  assert.equal(got.skippedFiles, 1)
  assert.equal(got.records.length, 1)
}))

test('scan: an unreadable subfolder is one skipped; the others are counted', { skip: posixOnly('chmod') || (process.getuid?.() === 0 && 'root reads everything') }, withRoot(async (root) => {
  mkdirSync(join(root, 'good'), { recursive: true })
  mkdirSync(join(root, 'locked'), { recursive: true })
  writeFileSync(join(root, 'good', 'a.jsonl'), line())
  writeFileSync(join(root, 'locked', 'b.jsonl'), line({ id: 'x', req: 'x' }))
  chmodSync(join(root, 'locked'), 0o000)
  try {
    const got = await createClaudeLogScanner(() => root).scan(NOW)
    assert.equal(got.records.length, 1)
    assert.equal(got.skippedFiles, 1)
  } finally {
    chmodSync(join(root, 'locked'), 0o755)
  }
}))

const keyless = () => JSON.stringify({ type: 'assistant', timestamp: '2026-12-08T11:00:00.000Z', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1 } } }) + '\n'

test('scan: a failed read commits nothing, so a keyless record is not added again', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  const f = join(root, 'p', 'a.jsonl')
  writeFileSync(f, keyless())
  const scanner = createClaudeLogScanner(() => root, { chunkBytes: 50, maxLineBytes: 200 })
  assert.equal((await scanner.scan(NOW)).records.length, 1)
  appendFileSync(f, keyless() + 'x'.repeat(500))
  for (let i = 0; i < 3; i++) {
    const got = await scanner.scan(NOW)
    assert.equal(got.records.length, 1)
    assert.equal(scanner.cachedRecords(), 1)
    appendFileSync(f, 'x') // the file changes, so it is tried again
  }
}))

test('scan: a stuck file is not read again until it changes', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  const f = join(root, 'p', 'big.jsonl')
  writeFileSync(f, 'x'.repeat(500))
  const scanner = createClaudeLogScanner(() => root, { chunkBytes: 50, maxLineBytes: 200 })
  assert.equal((await scanner.scan(NOW)).skippedFiles, 1)
  assert.equal(scanner.fileReads(), 1)
  assert.equal((await scanner.scan(NOW)).skippedFiles, 1)
  assert.equal(scanner.fileReads(), 1)
  appendFileSync(f, 'y')
  assert.equal((await scanner.scan(NOW)).skippedFiles, 1)
  assert.equal(scanner.fileReads(), 2)
}))

test('scan: a file deleted between listing and reading is silent', withRoot(async (root) => {
  mkdirSync(join(root, 'p'), { recursive: true })
  writeFileSync(join(root, 'p', 'a.jsonl'), line())
  const scanner = createClaudeLogScanner(() => root)
  await scanner.scan(NOW)
  rmSync(join(root, 'p'), { recursive: true })
  assert.deepEqual(await scanner.scan(NOW), { records: [], skippedFiles: 0 })
}))
