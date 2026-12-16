// The preview plugin's snapshot (hosted previews P2): the worktree as git sees it — tracked files and
// untracked ones that aren't ignored, uncommitted changes included — written as a tar.gz with Node
// streams (no shell tar, so it works on a Windows server too). Symlinks are stored as links, never
// followed. A tracked file takes git's mode (executable bit, and a symlink a checkout without
// symlinks wrote as a file), so a Windows server's snapshot runs the same. A file git lists that is gone now (deleted, not yet committed) is skipped, and so is a
// submodule (a directory). The gzip bytes are counted while writing and the write stops past the
// cap. Long names and link targets go in PAX headers.
import { createReadStream, createWriteStream, lstatSync, readFileSync, readlinkSync, rmSync, type Stats } from 'node:fs'
import { Transform, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { join } from 'node:path'
import { pluginError } from '../../../src/shared/plugins/server.ts'

export type Run = (command: string, args: readonly string[], options?: { maxBytes?: number; timeoutMs?: number }) => Promise<string>

/** One file to snapshot: its '/'-separated path, and git's mode for a tracked one ('100644', '100755', '120000', '160000') */
export interface SnapshotEntry {
  path: string
  gitMode?: string
}

const LIST_OPTS = { maxBytes: 64 * 1024 * 1024, timeoutMs: 60_000 }

/**
 * git's files for the worktree: tracked (with git's mode, from the index) + untracked not ignored,
 * sorted by path, no duplicates (a conflicted file's stages are one entry).
 */
export async function listSnapshotFiles(run: Run, worktreePath: string): Promise<SnapshotEntry[]> {
  const tracked = await run('git', ['-C', worktreePath, 'ls-files', '-s', '-z'], LIST_OPTS)
  const others = await run('git', ['-C', worktreePath, 'ls-files', '-z', '--others', '--exclude-standard'], LIST_OPTS)
  const byPath = new Map<string, SnapshotEntry>()
  for (const rec of tracked.split('\0')) {
    // <mode> <object> <stage>\t<path>
    const tab = rec.indexOf('\t')
    if (tab < 0) continue
    const path = rec.slice(tab + 1)
    if (path && !byPath.has(path)) byPath.set(path, { path, gitMode: rec.slice(0, rec.indexOf(' ')) })
  }
  for (const path of others.split('\0')) if (path && !byPath.has(path)) byPath.set(path, { path })
  return [...byPath.values()].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
}

/** A symlink git tracks that a checkout without symlinks (core.symlinks=false) wrote as a file holding the target: at most this long */
const MAX_LINK_FILE = 4096

const kb = (n: number): string => `${Math.round(n / 1024)} KB`
const mbOrKb = (n: number): string => (n >= 1024 * 1024 ? `${Math.round(n / (1024 * 1024))} MB` : kb(n))

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0'
}

function pax(records: Record<string, string>): Buffer {
  let body = ''
  for (const [k, v] of Object.entries(records)) {
    const rest = ` ${k}=${v}\n`
    let len = Buffer.byteLength(rest) + 1
    while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest)
    body += `${len}${rest}`
  }
  return Buffer.from(body, 'utf8')
}

function header(name: string, opts: { size: number; mode: number; mtime: number; type: '0' | '2' | 'x'; linkname?: string }): Buffer {
  const h = Buffer.alloc(512, 0)
  h.write(name.slice(0, 100), 0, 100, 'utf8')
  h.write(octal(opts.mode & 0o7777, 8), 100, 8, 'ascii')
  h.write(octal(0, 8), 108, 8, 'ascii')
  h.write(octal(0, 8), 116, 8, 'ascii')
  h.write(octal(opts.size, 12), 124, 12, 'ascii')
  h.write(octal(Math.max(0, Math.floor(opts.mtime)), 12), 136, 12, 'ascii')
  h.fill(' ', 148, 156)
  h.write(opts.type, 156, 1, 'ascii')
  if (opts.linkname) h.write(opts.linkname.slice(0, 100), 157, 100, 'utf8')
  h.write('ustar\0', 257, 6, 'ascii')
  h.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const b of h) sum += b
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return h
}

const padTo512 = (n: number): Buffer => Buffer.alloc((512 - (n % 512)) % 512, 0)
const ascii = (s: string): boolean => /^[\x20-\x7e]*$/.test(s)

export interface SnapshotResult {
  bytes: number
  files: number
}

/** Writes `files` (relative to `root`) into `outFile` as a tar.gz; throws BAD_REQUEST reason too-large past `maxBytes` gzip bytes (the partial file removed). */
export async function writeSnapshot(root: string, files: readonly (string | SnapshotEntry)[], outFile: string, opts: { maxBytes: number }): Promise<SnapshotResult> {
  let bytes = 0
  let tooLarge = false
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length
      if (bytes > opts.maxBytes) {
        tooLarge = true
        cb(new Error('too large'))
        return
      }
      cb(null, chunk)
    }
  })
  const gzip = createGzip({ level: 6 })
  const out = createWriteStream(outFile, { mode: 0o600 })
  // pipeline destroys every stream on any error (the counter's cap included, even in the final
  // flush after gzip.end()) and settles only then; `failure` is how a write learns of it.
  const done = pipeline(gzip, counter, out)
  let failure: Error | null = null
  done.catch((e: Error) => {
    failure ??= e
  })
  const settled = async (): Promise<Error> => {
    try {
      await done
    } catch (e) {
      return e as Error
    }
    return new Error('the snapshot stream closed early')
  }

  const write = async (buf: Buffer): Promise<void> => {
    if (failure || gzip.destroyed) throw await settled()
    if (!gzip.write(buf)) await drainOrClose(gzip)
    if (failure || gzip.destroyed) throw await settled()
  }

  let count = 0
  try {
    for (const file of files) {
      const rel = typeof file === 'string' ? file : file.path
      const gitMode = typeof file === 'string' ? undefined : file.gitMode
      if (gitMode === '160000') continue // a submodule
      const abs = join(root, rel)
      let st: Stats
      try {
        st = lstatSync(abs)
      } catch {
        continue // deleted since git listed it
      }
      const mtime = st.mtimeMs / 1000
      if (st.isSymbolicLink()) {
        const target = readlinkSync(abs)
        await writeEntryHeader(write, rel, { size: 0, mode: 0o777, mtime, type: '2', linkname: target })
        count++
        continue
      }
      if (!st.isFile()) continue // a submodule's directory, a socket…
      if (gitMode === '120000' && st.size <= MAX_LINK_FILE) {
        // git says symlink, the checkout wrote a file: its content is the target (as git stores it)
        const target = readFileSync(abs, 'utf8')
        await writeEntryHeader(write, rel, { size: 0, mode: 0o777, mtime, type: '2', linkname: target })
        count++
        continue
      }
      // a tracked file takes git's mode (a Windows checkout has no executable bit); an untracked one its own
      const mode = gitMode === '100755' ? 0o755 : gitMode === '100644' ? 0o644 : st.mode & 0o111 ? 0o755 : 0o644
      await writeEntryHeader(write, rel, { size: st.size, mode, mtime, type: '0' })
      let written = 0
      for await (const chunk of createReadStream(abs)) {
        const c = chunk as Buffer
        const take = Math.min(c.length, st.size - written)
        if (take > 0) await write(take === c.length ? c : c.subarray(0, take))
        written += take
        if (written >= st.size) break
      }
      if (written < st.size) await write(Buffer.alloc(st.size - written, 0)) // shrank while read
      await write(padTo512(st.size))
      count++
    }
    await write(Buffer.alloc(1024, 0))
    gzip.end()
    await done
    return { bytes, files: count }
  } catch (err) {
    gzip.destroy()
    counter.destroy()
    out.destroy()
    await done.catch(() => undefined)
    // a stream destroyed before its open finished still opens, then closes: remove the file after that
    if (!out.closed) await new Promise((resolve) => out.once('close', resolve))
    rmSync(outFile, { force: true })
    if (tooLarge) throw pluginError('BAD_REQUEST', `the snapshot is over ${mbOrKb(opts.maxBytes)} (gzip); add big folders to .gitignore`, { reason: 'too-large' })
    throw err
  }
}

/** Resolves on the stream's next 'drain' or 'close' (pipeline destroys it on any error), removing both listeners: nothing piles up per wait. */
function drainOrClose(stream: Writable): Promise<void> {
  if (stream.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      stream.off('drain', done)
      stream.off('close', done)
      resolve()
    }
    stream.on('drain', done)
    stream.on('close', done)
  })
}

async function writeEntryHeader(
  write: (b: Buffer) => Promise<void>,
  name: string,
  opts: { size: number; mode: number; mtime: number; type: '0' | '2'; linkname?: string }
): Promise<void> {
  const needsPax = Buffer.byteLength(name) > 100 || !ascii(name) || (opts.linkname !== undefined && (Buffer.byteLength(opts.linkname) > 100 || !ascii(opts.linkname)))
  if (needsPax) {
    const records: Record<string, string> = { path: name }
    if (opts.linkname !== undefined) records.linkpath = opts.linkname
    const body = pax(records)
    await write(header('PaxHeader', { size: body.length, mode: 0o644, mtime: opts.mtime, type: 'x' }))
    await write(body)
    await write(padTo512(body.length))
  }
  await write(header(name, opts))
}
