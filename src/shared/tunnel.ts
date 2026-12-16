// src/shared/tunnel.ts — remote stack port forwarding (spec 2026-12-16): the tunnel socket's path, query, frames
// and close codes, and the port helpers the server's allow-list and the app's panels share.
import type { StackStatus } from './types'
import { stackState } from './stacks.ts'

/** The tunnel's upgrade path on trek-server: one socket per forwarded TCP connection */
export const TUNNEL_PATH = '/_tunnel'
/** The port is not one the worktree has running on the server */
export const TUNNEL_CLOSE_REFUSED = 4404
/** The server could not connect to 127.0.0.1:<port> (the service is still starting) */
export const TUNNEL_CLOSE_CONNECT_FAILED = 4502
/** Bad query or hello */
export const TUNNEL_CLOSE_BAD_REQUEST = 4400
/** The text frame the server sends once its TCP connection is up; binary frames follow */
export const TUNNEL_READY = '{"type":"ready"}'
/** The largest binary frame either side sends (and the server's maxPayload) */
export const TUNNEL_MAX_FRAME = 256 * 1024
/** Pause reading TCP while the socket has more than this unsent */
export const TUNNEL_HIGH_WATER = 1024 * 1024

export interface TunnelTarget {
  projectId: string
  worktreeId: string
  port: number
}

/** A port the worktree may tunnel to, with what it is (App, API, a compose service) */
export interface TunnelPort {
  port: number
  label: string
}

const validPort = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= 65535
const ID_RE = /^[A-Za-z0-9_:.-]{1,128}$/

export function tunnelQuery(t: TunnelTarget): string {
  return new URLSearchParams({ projectId: t.projectId, worktreeId: t.worktreeId, port: String(t.port) }).toString()
}

export function parseTunnelQuery(q: URLSearchParams): TunnelTarget | null {
  const projectId = q.get('projectId') ?? ''
  const worktreeId = q.get('worktreeId') ?? ''
  const port = Number(q.get('port'))
  if (!ID_RE.test(projectId) || !ID_RE.test(worktreeId) || !validPort(port)) return null
  return { projectId, worktreeId, port }
}

// Host IPs a bind may have for the tunnel (which connects to 127.0.0.1) to reach it: a bind to one LAN address
// is not on loopback, and 127.0.0.1:<port> there could be a different service.
const REACHABLE_HOSTS = new Set(['', '0.0.0.0', '::', '[::]', '127.0.0.1', '::1', '[::1]'])

/** Published TCP host ports from `docker ps`'s Ports column, deduped (IPv4 and IPv6 binds repeat them) */
export function parsePublishedPorts(ports: string): number[] {
  const out = new Set<number>()
  for (const part of ports.split(',')) {
    const m = part.trim().match(/^(.*):(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/tcp$/)
    if (!m || !REACHABLE_HOSTS.has(m[1])) continue
    const first = Number(m[2])
    const last = m[3] ? Number(m[3]) : first
    // A range can be thousands wide; the first 100 are plenty and keep the allow-list small
    for (let p = first; p <= last && p - first < 100; p++) if (validPort(p)) out.add(p)
  }
  return [...out]
}

const BLOCK_LABELS = ['App', 'API', 'Port +2', 'Port +3', 'Port +4', 'Admin']

/** The stack's six-port block (stack.sh), only while it is starting or running */
export function stackBlockPorts(status: StackStatus): TunnelPort[] {
  if (!status.port) return []
  const state = stackState(status)
  if (state !== 'running' && state !== 'starting') return []
  return BLOCK_LABELS.map((label, i) => ({ port: status.port! + i, label })).filter((p) => validPort(p.port))
}
