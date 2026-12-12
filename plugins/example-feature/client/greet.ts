// The example feature's one request shape: `example-feature.greet` for the window's project.
import type { ClientPluginHost } from '@gettrek/plugin-sdk/client'

export interface Greet {
  greeting: string
  /** null: the server couldn't read its secrets */
  secretSet: boolean | null
}

/** A handler gets `ctx.projectId` only when the params name it: the host does not add it. */
export const requestGreet = (host: Pick<ClientPluginHost, 'request' | 'projectId'>): Promise<Greet> => host.request<Greet>('greet', { projectId: host.projectId })
