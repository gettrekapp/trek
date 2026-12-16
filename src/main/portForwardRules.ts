// Pure rules for the port forwarder's IPC (portForwardIpc.ts): the renderer's request, checked field by field.
import type { PortForwardRequest } from '../shared/types.ts'

/** More ports than a stack block plus a compose file publish is not a real request */
export const MAX_REQUEST_PORTS = 64
export const MAX_ID_LENGTH = 256
/** A request's optional scope (which panel forwards): 'stack', 'docker' */
export const PORT_FORWARD_SCOPE_RE = /^[a-z]{1,16}$/
/** forwardKey() of three ids at most MAX_ID_LENGTH long, and a scope */
export const MAX_KEY_LENGTH = MAX_ID_LENGTH * 3 + 2 + 17

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH
const isPort = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535

/** The renderer's request with only its fields (four, and the scope when it has one), or a throw */
export function parsePortForwardRequest(req: unknown): PortForwardRequest {
  const r = (req && typeof req === 'object' && !Array.isArray(req) ? req : {}) as Record<string, unknown>
  const { serverEntryId, projectId, worktreeId, ports, scope } = r
  if (!isId(serverEntryId) || !isId(projectId) || !isId(worktreeId)) throw new Error('bad port forward request')
  if (!Array.isArray(ports) || ports.length > MAX_REQUEST_PORTS || !ports.every(isPort)) throw new Error('bad port forward request')
  if (scope !== undefined && (typeof scope !== 'string' || !PORT_FORWARD_SCOPE_RE.test(scope))) throw new Error('bad port forward request')
  return { serverEntryId, projectId, worktreeId, ports: [...ports], ...(scope !== undefined ? { scope } : {}) }
}
