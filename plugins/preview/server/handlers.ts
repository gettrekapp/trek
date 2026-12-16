// The preview plugin's methods (hosted previews P2): preview.account, setAccount, clearAccount, test
// (the settings page), deploy, status, log, delete (a worktree's branch) and services (the compose
// file's services, for the "which one is public?" prompt). The key is write-only: never answered.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginError, requireApiKey, type PluginHandler, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { DEFAULT_CLOUD_URL } from '../shared/types.ts'
import { composeServices } from './compose.ts'
import { composeFilesFor } from './settings.ts'
import type { PreviewService } from './service.ts'

const projectOf = (p: Record<string, unknown>): string => {
  if (typeof p.projectId !== 'string' || !p.projectId) throw pluginError('BAD_REQUEST', 'projectId is required')
  return p.projectId
}

export function previewHandlers(host: Pick<ServerPluginHost, 'changed' | 'checkedWorktree' | 'repoSettings'>, svc: PreviewService): Record<string, PluginHandler> {
  return {
    account: () => svc.account(),

    setAccount: (p) => {
      const key = requireApiKey(p.key)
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

    deploy: (p) => svc.deploy(projectOf(p), p.worktreeId),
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
      let text = ''
      try {
        text = readFileSync(join(w.path, composeFiles[0]), 'utf8')
      } catch {
        return { composeFiles, services: [] }
      }
      return { composeFiles, services: composeServices(text) }
    }
  }
}
