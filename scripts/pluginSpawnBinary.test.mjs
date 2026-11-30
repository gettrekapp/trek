import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnCommand } from '../server/src/plugins/run.ts'
import { removeDir } from './testPlatform.mjs'

function echoScript(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-binspawn-'))
  t.after(() => removeDir(dir))
  const file = join(dir, 'echo.mjs')
  // Echoes stdin to stdout byte for byte; writes one line to stderr first.
  writeFileSync(file, "process.stderr.write('ready\\n'); process.stdin.on('data', (b) => process.stdout.write(b));\n")
  return { dir, file }
}

test('binaryStdio: bytes written to stdin come back as Buffers, stderr stays text', async (t) => {
  const { dir, file } = echoScript(t)
  const chunks = []
  let stderr = ''
  const program = await spawnCommand(process.execPath, [file], {
    cwd: dir,
    binaryStdio: true,
    onStdout: (chunk) => chunks.push(chunk),
    onOutput: (stream, text) => { if (stream === 'stderr') stderr += text }
  })
  assert.ok(program.stdin, 'stdin is there with binaryStdio')
  const payload = Buffer.from([0, 1, 2, 0xff, 0x4a, 0x56, 0])
  program.stdin.write(payload)
  program.stdin.end()
  const { code } = await program.done
  assert.equal(code, 0)
  assert.ok(chunks.every((c) => Buffer.isBuffer(c)))
  assert.deepEqual(Buffer.concat(chunks), payload)
  assert.equal(stderr, 'ready\n')
})

test('without binaryStdio there is no stdin and onStdout is refused', async (t) => {
  const { dir, file } = echoScript(t)
  await assert.rejects(spawnCommand(process.execPath, [file], { cwd: dir, onStdout: () => {} }), /binaryStdio/)
  const program = await spawnCommand(process.execPath, [file], { cwd: dir })
  assert.equal(program.stdin, undefined)
  program.kill()
  await program.done
})

test('binaryStdio with detached is refused', async (t) => {
  const { dir, file } = echoScript(t)
  await assert.rejects(spawnCommand(process.execPath, [file], { cwd: dir, binaryStdio: true, detached: true }), /detached/)
})

test('a throwing onStdout warns once and later chunks still arrive', async (t) => {
  const { dir, file } = echoScript(t)
  const warnings = []
  let seen = 0
  const program = await spawnCommand(process.execPath, [file], {
    cwd: dir,
    binaryStdio: true,
    warn: (m) => warnings.push(m),
    onStdout: () => {
      seen++
      throw new Error('boom')
    }
  })
  program.stdin.write(Buffer.from('a'))
  for (const until = Date.now() + 5000; seen < 1 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20))
  program.stdin.write(Buffer.from('b'))
  for (const until = Date.now() + 5000; seen < 2 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20))
  assert.ok(seen >= 2, 'a chunk after the throw still arrived')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /onStdout handler failed: boom/)
  program.stdin.end()
  await program.done
})

test('a write after done and a double end() do not throw', async (t) => {
  const { dir, file } = echoScript(t)
  const program = await spawnCommand(process.execPath, [file], { cwd: dir, binaryStdio: true, onStdout: () => {} })
  program.stdin.end()
  program.stdin.end()
  await program.done
  assert.doesNotThrow(() => program.stdin.write(Buffer.from('late')))
  assert.doesNotThrow(() => program.stdin.end())
})

test('binaryStdio with no onStdout still drains stdout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-binspawn-'))
  t.after(() => removeDir(dir))
  const file = join(dir, 'big.mjs')
  writeFileSync(file, "process.stdout.write(Buffer.alloc(256 * 1024, 1))\n")
  const program = await spawnCommand(process.execPath, [file], { cwd: dir, binaryStdio: true })
  program.stdin.end()
  const { code } = await program.done
  assert.equal(code, 0)
})
