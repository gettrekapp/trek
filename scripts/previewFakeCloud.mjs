// scripts/previewFakeCloud.mjs — an in-memory trek-cloud (the Trek-facing half of /v1) on loopback,
// for the preview plugin's tests and smoke (hosted previews P2). Same paths, answers and error shape
// ({ code, message } with UNAUTHORIZED 401, NOT_FOUND 404, TOO_LARGE 413, BUSY 409, BAD_REQUEST 400)
// as ~/_repos/trek-cloud/src/api/api.ts. Deploys stay `building` until the test calls finish().
// `delays` holds an answer back per route (create, list, status, delete, upload, deploy, log) after the
// work is done, as the real cloud's slow Fly calls do; hang(route) makes a route never answer nor act.
// `urlFor` makes a new environment's URL from its subdomain.
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'

const SIZES = ['shared-1x', 'shared-2x', 'performance-2x']

/** trek-cloud's sanitizeLabel (src/ids.ts): one DNS label of lowercase letters, digits and single dashes, ≤ 30 chars */
const sanitizeLabel = (label) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '') || 'env'

const routeOf = (method, path) => {
  if (path === '/v1/environments') return method === 'POST' ? 'create' : 'list'
  if (/^\/v1\/environments\/[^/]+$/.test(path)) return method === 'DELETE' ? 'delete' : 'status'
  if (/\/snapshot$/.test(path)) return 'upload'
  if (/\/deploys$/.test(path)) return 'deploy'
  if (/\/log$/.test(path)) return 'log'
  return 'other'
}

export async function startFakeCloud({ key = 'test-key-123', maxSnapshotBytes = 500 * 1024 * 1024, delays = {}, urlFor = (sub) => `https://${sub}.preview.test` } = {}) {
  const envs = new Map()
  const calls = []
  let hung = null
  let lose = false
  let n = 0
  const id = (p) => `${p}${(++n).toString(36).padStart(8, '0')}`
  const send = (res, status, body) => {
    const write = () => {
      if (res.destroyed) return
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(body === undefined ? '' : JSON.stringify(body))
    }
    const ms = delays[res.route] ?? 0
    if (ms > 0) setTimeout(write, ms)
    else write()
  }
  const fail = (res, status, code, message) => send(res, status, { code, message })
  const readBody = (req, cap) =>
    new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (c) => {
        size += c.length
        if (size > cap) {
          req.destroy()
          reject(Object.assign(new Error('too large'), { tooLarge: true }))
          return
        }
        chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  const view = (e) => {
    const d = e.deploys.at(-1)
    return {
      id: e.id, url: e.url, label: e.label, size: e.size, state: e.sleeping && e.state === 'live' ? 'sleeping' : e.state,
      latestDeploy: d ? { id: d.id, state: d.state, startedAt: d.startedAt, finishedAt: d.finishedAt, ...(d.error ? { error: d.error } : {}) } : null
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const path = url.pathname.replace(/\/+$/, '')
    calls.push(`${req.method} ${path}`)
    res.route = routeOf(req.method, path)
    if (hung === res.route) return // never answers, never acts
    if (req.headers.authorization !== `Bearer ${key}`) return fail(res, 401, 'UNAUTHORIZED', 'missing or wrong API key')
    let m
    try {
      if (path === '/v1/environments' && req.method === 'POST') {
        const b = JSON.parse((await readBody(req, 1e6)).toString() || '{}')
        const label = typeof b.label === 'string' ? b.label.trim().slice(0, 100) : ''
        if (!label) return fail(res, 400, 'BAD_REQUEST', 'label is required')
        const size = b.size === undefined ? 'shared-1x' : b.size
        if (typeof size !== 'string' || !SIZES.includes(size)) return fail(res, 400, 'BAD_REQUEST', `size must be one of ${SIZES.join(', ')}`)
        const eid = id('e')
        const sub = `${sanitizeLabel(label)}-abcdef` // the real cloud's suffix is 6 random letters
        const e = { id: eid, label, size, url: urlFor(sub), state: 'creating', deploys: [], snapshots: new Map(), sleeping: false }
        envs.set(eid, e)
        return send(res, 201, { id: eid, url: e.url })
      }
      if (path === '/v1/environments' && req.method === 'GET') {
        return send(res, 200, [...envs.values()].map((e) => ({ id: e.id, url: e.url, state: e.state, label: e.label, lastDeployAt: e.deploys.at(-1)?.startedAt ?? null })))
      }
      if ((m = /^\/v1\/environments\/([^/]+)$/.exec(path))) {
        const e = envs.get(m[1])
        if (!e) return fail(res, 404, 'NOT_FOUND', `no environment ${m[1]}`)
        if (req.method === 'GET') return send(res, 200, view(e))
        if (req.method === 'DELETE') {
          envs.delete(e.id)
          return send(res, 204)
        }
      }
      if ((m = /^\/v1\/environments\/([^/]+)\/snapshot$/.exec(path)) && req.method === 'PUT') {
        const e = envs.get(m[1])
        if (!e) return fail(res, 404, 'NOT_FOUND', `no environment ${m[1]}`)
        const len = Number(req.headers['content-length'] ?? NaN)
        if (Number.isFinite(len) && len > maxSnapshotBytes) return fail(res, 413, 'TOO_LARGE', `snapshot is over ${maxSnapshotBytes} bytes`)
        const body = await readBody(req, maxSnapshotBytes)
        const sid = id('s')
        if (!lose) e.snapshots.set(sid, body)
        return send(res, 201, { snapshotId: sid, bytes: body.length })
      }
      if ((m = /^\/v1\/environments\/([^/]+)\/deploys$/.exec(path)) && req.method === 'POST') {
        const e = envs.get(m[1])
        if (!e) return fail(res, 404, 'NOT_FOUND', `no environment ${m[1]}`)
        const b = JSON.parse((await readBody(req, 1e6)).toString() || '{}')
        if (typeof b.snapshotId !== 'string' || !b.snapshotId) return fail(res, 400, 'BAD_REQUEST', 'snapshotId is required')
        if (!e.snapshots.has(b.snapshotId)) return fail(res, 404, 'NOT_FOUND', `no snapshot ${b.snapshotId}`)
        if (e.deploys.at(-1)?.state === 'building') return fail(res, 409, 'BUSY', 'a deploy is already running')
        const d = { id: id('d'), state: 'building', startedAt: Date.now(), finishedAt: null, request: b, lines: [] }
        e.deploys.push(d)
        e.state = 'building'
        e.sleeping = false
        return send(res, 201, { deployId: d.id })
      }
      if ((m = /^\/v1\/environments\/([^/]+)\/deploys\/([^/]+)\/log$/.exec(path)) && req.method === 'GET') {
        const e = envs.get(m[1])
        const d = e?.deploys.find((x) => x.id === m[2])
        if (!d) return fail(res, 404, 'NOT_FOUND', `no deploy ${m[2]}`)
        const after = Number(url.searchParams.get('after') ?? 0)
        const lines = d.lines.filter((l) => l.seq > (Number.isFinite(after) ? after : 0)).slice(0, 1000) // pages of 1000, like the real cloud
        return send(res, 200, { lines, done: d.state !== 'building' && lines.length < 1000 })
      }
      return fail(res, 404, 'NOT_FOUND', `no route ${req.method} ${path}`)
    } catch (err) {
      if (err.tooLarge) return fail(res, 413, 'TOO_LARGE', 'snapshot is over the limit')
      return fail(res, 500, 'INTERNAL', String(err.message))
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}`
  return {
    url,
    key,
    envs,
    calls,
    /** Ends the environment's latest deploy: 'live' or 'failed' (with error), adding log lines first */
    finish(envId, state, { lines = [], error } = {}) {
      const e = envs.get(envId)
      const d = e.deploys.at(-1)
      for (const text of lines) d.lines.push({ seq: d.lines.length + 1, text })
      d.state = state
      d.finishedAt = Date.now()
      if (error) d.error = error
      e.state = state
    },
    log(envId, ...texts) {
      const d = envs.get(envId).deploys.at(-1)
      for (const text of texts) d.lines.push({ seq: d.lines.length + 1, text })
    },
    /** Makes a route ('deploy', 'create', …) never answer nor act; null undoes it */
    hang(route) {
      hung = route
    },
    /** While on, uploads answer a snapshotId but keep nothing (a deploy then meets "no snapshot") */
    loseSnapshots(on) {
      lose = on
    },
    sleep(envId) {
      envs.get(envId).sleeping = true
    },
    /** The names in the latest snapshot's tar (uncompressed headers, ustar + PAX paths) */
    snapshotNames(envId) {
      const e = envs.get(envId)
      const buf = gunzipSync([...e.snapshots.values()].at(-1))
      const names = []
      let pending = null
      for (let off = 0; off + 512 <= buf.length; ) {
        const h = buf.subarray(off, off + 512)
        if (h.every((b) => b === 0)) break
        const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
        const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8)
        const type = String.fromCharCode(h[156])
        const body = buf.subarray(off + 512, off + 512 + size)
        if (type === 'x') pending = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null
        else {
          names.push(pending ?? name)
          pending = null
        }
        off += 512 + Math.ceil(size / 512) * 512
      }
      return names
    },
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r)))
  }
}
