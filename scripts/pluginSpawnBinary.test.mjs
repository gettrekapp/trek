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
  writeFileSync(file, "process.stderr.write('ready\\n'); process.stdin.on('data', (b) => process.stdout.write(b)); process.stdin.on('end', () => process.exit(0))\n")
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
