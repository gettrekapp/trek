// server/src/tunnel/ports.ts — which ports a worktree may tunnel to (remote stack port forwarding): its dev stack's
// block while that stack runs, and every TCP port a running container publishes whose compose working dir is the
// worktree or below it (the main checkout's plain compose, or the stack's own compose files). Nothing else: the
// tunnel never reaches trek-server itself or another service on the server's loopback.
import { sep } from 'node:path'
import type { StackStatus } from '../../../src/shared/types'
import type { PublishedContainer } from '../../../src/host/dockerService.ts'
import { stackBlockPorts, type TunnelPort } from '../../../src/shared/tunnel.ts'

export interface TunnelPortDeps {
  stackStatus(worktreePath: string): Promise<StackStatus>
  publishedContainers(): Promise<PublishedContainer[]>
  realpath(path: string): Promise<string>
}

const under = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)

export async function allowedTunnelPorts(deps: TunnelPortDeps, worktreePath: string): Promise<TunnelPort[]> {
  const [status, containers, root] = await Promise.all([
    deps.stackStatus(worktreePath).catch(() => null),
    deps.publishedContainers().catch(() => [] as PublishedContainer[]),
    deps.realpath(worktreePath).catch(() => worktreePath)
  ])
  const out = new Map<number, TunnelPort>()
  // A root of / (or nothing) would make every container "under" the worktree
  const noRoot = root === '' || root === sep
  for (const p of status ? stackBlockPorts(status) : []) out.set(p.port, p)
  for (const c of noRoot ? [] : containers) {
    if (!c.workingDir) continue
    const dir = await deps.realpath(c.workingDir).catch(() => c.workingDir!)
    if (!under(dir, root)) continue
    for (const port of c.ports) if (!out.has(port)) out.set(port, { port, label: c.service ?? 'container' })
  }
  return [...out.values()]
}
