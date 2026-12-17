// The preview plugin's methods (hosted previews P2; P3 added list and the deploy overrides): preview.account, setAccount, clearAccount, test
// (the settings page), list (this project's records, no cloud call), deploy (optionally with service and port overrides), status, log, delete (a worktree's branch) and services (the compose
// file's services, for the "which one is public?" prompt; a regular file inside the worktree, at most 1 MB). The key is write-only: never answered.
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { pluginError, requireApiKey, type PluginHandler, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { DEFAULT_CLOUD_URL } from '../shared/types.ts'
import { composeServices } from './compose.ts'
import { composeFilesFor } from './settings.ts'
import type { PreviewService } from './service.ts'

/** The most of a compose file `services` reads */
const MAX_COMPOSE_BYTES = 1024 * 1024

/** The compose file's text when it is a regular file inside the worktree of at most 1 MB, else null */
function readComposeFile(worktreePath: string, file: string): string | null {
  try {
    const full = join(worktreePath, file)
    const st = lstatSync(full)
    if (!st.isFile() || st.size > MAX_COMPOSE_BYTES) return null
    // A folder on the way may still be a link out of the worktree
    const rel = relative(realpathSync(worktreePath), realpathSync(full))
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
    const text = readFileSync(full, 'utf8')
    return Buffer.byteLength(text) > MAX_COMPOSE_BYTES ? null : text
  } catch {
    return null
  }
}

const projectOf = (p: Record<string, unknown>): string => {
  if (typeof p.projectId !== 'string' || !p.projectId) throw pluginError('BAD_REQUEST', 'projectId is required')
  return p.projectId
}

export function previewHandlers(host: Pick<ServerPluginHost, 'changed' | 'checkedWorktree' | 'repoSettings'>, svc: PreviewService): Record<string, PluginHandler> {
  return {
    account: () => svc.account(),

    setAccount: (p) => {
      let key: string
      try {
        key = requireApiKey(p.key)
      } catch (err) {
        // requireApiKey names its value apiKey; this method's param is key
        throw pluginError('BAD_REQUEST', (err instanceof Error ? err.message : String(err)).replace(/^apiKey\b/, 'key'))
      }
      const url = p.url === undefined || p.url === null || p.url === '' ? DEFAULT_CLOUD_URL : p.url
      if (typeof url !== 'string') throw pluginError('BAD_REQUEST', 'url must be a string')
      try {
        svc.setAccount(url, key)
      } catch (err) {
        throw pluginError('BAD_REQUEST', err instanceof Error ? err.message : String(err))
      }
      host.changed()
      return { ok: true }
    },

    clearAccount: () => {
      svc.clearAccount()
      host.changed()
      return null
    },

    test: () => svc.test(),

    list: (p) => svc.list(projectOf(p)),
    deploy: async (p) => {
      // Overrides are used as given: a wrong type is refused, never converted
      if (p.service !== undefined && typeof p.service !== 'string') throw pluginError('BAD_REQUEST', 'service must be a string')
      if (p.port !== undefined && (typeof p.port !== 'number' || !Number.isInteger(p.port))) throw pluginError('BAD_REQUEST', 'port must be a whole number')
      return svc.deploy(projectOf(p), p.worktreeId, { service: p.service, port: p.port })
    },
    status: (p) => svc.status(projectOf(p), p.worktreeId),
    log: (p) => svc.log(projectOf(p), p.worktreeId, { deployId: p.deployId, after: p.after }),
    delete: async (p) => {
      await svc.delete(projectOf(p), p.worktreeId)
      return null
    },

    services: async (p) => {
      const projectId = projectOf(p)
      const w = await host.checkedWorktree(projectId, p.worktreeId)
      let composeFiles: string[]
      try {
        composeFiles = composeFilesFor(host.repoSettings(projectId, w.repoId).composeFiles, w.path)
      } catch {
        return { composeFiles: [], services: [] }
      }
      const text = readComposeFile(w.path, composeFiles[0])
      return { composeFiles, services: text === null ? [] : composeServices(text) }
    }
  }
}
