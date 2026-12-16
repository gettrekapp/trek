// The preview plugin's settings (hosted previews P2): the repository's values and the branch's env
// lines become the deploy request trek-cloud takes (composeFiles, service, port, size, env).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pluginError } from '../../../src/shared/plugins/server.ts'
import type { PluginSettingValues } from '../../../src/shared/plugins/manifest.ts'
import { DEFAULT_SIZE, PREVIEW_SIZES, type PreviewSize } from '../shared/types.ts'

const bad = (message: string, reason?: string): Error => pluginError('BAD_REQUEST', message, reason ? { reason } : undefined)
const notConfigured = (message: string): Error => bad(message, 'not-configured')

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** trek-cloud's rule for a compose service name */
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/
export const DEFAULT_COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yaml', 'compose.yml'] as const

export interface DeploySettings {
  composeFiles: string[]
  service: string
  port: number
  size: PreviewSize
  env: Record<string, string>
}

/** `KEY=value` lines; blank lines and `#` lines skipped; the value as typed (trek-cloud passes it literally). */
export function parseEnvLines(text: unknown, scope: 'repo' | 'branch'): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof text !== 'string') return out
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) throw bad(`${scope} env, line ${i + 1}: expected KEY=value`)
    const key = line.slice(0, eq)
    if (!ENV_NAME.test(key)) throw bad(`${scope} env, line ${i + 1}: ${JSON.stringify(key)} is not a variable name`)
    out[key] = line.slice(eq + 1)
  }
  return out
}

/** The repository's env lines with the branch's on top */
export function mergedEnv(repoText: unknown, branchText: unknown): Record<string, string> {
  return { ...parseEnvLines(repoText, 'repo'), ...parseEnvLines(branchText, 'branch') }
}

/** The compose files: the setting (comma separated), else the first default that exists in the worktree */
export function composeFilesFor(setting: unknown, worktreePath: string): string[] {
  const listed = typeof setting === 'string' ? setting.split(',').map((f) => f.trim()).filter(Boolean) : []
  for (const f of listed) {
    if (f.startsWith('/') || f.startsWith('\\') || /^[A-Za-z]:/.test(f) || f.split(/[\\/]/).includes('..')) {
      throw bad(`compose file ${JSON.stringify(f)} must be a relative path inside the worktree`)
    }
  }
  if (listed.length > 10) throw bad('at most 10 compose files')
  if (listed.length > 0) return listed
  const found = DEFAULT_COMPOSE_FILES.find((f) => existsSync(join(worktreePath, f)))
  if (!found) throw notConfigured(`no compose file: none of ${DEFAULT_COMPOSE_FILES.join(', ')} is in the worktree; set one in the preview settings`)
  return [found]
}

/** The deploy request from the repository's and the branch's values */
export function resolveDeploySettings(repo: PluginSettingValues, branch: PluginSettingValues, worktreePath: string): DeploySettings {
  const service = typeof repo.service === 'string' ? repo.service.trim() : ''
  if (!service) throw notConfigured('choose the compose service to make public in the preview settings')
  if (!SERVICE.test(service)) throw bad(`${JSON.stringify(service)} is not a compose service name`)
  if (repo.port === undefined || repo.port === null || repo.port === '') throw notConfigured('set the port the service listens on in the preview settings')
  const port = Number(repo.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('the port must be a whole number from 1 to 65535')
  const sizeSetting = typeof repo.size === 'string' && repo.size.trim() !== '' ? repo.size.trim() : DEFAULT_SIZE
  if (!(PREVIEW_SIZES as readonly string[]).includes(sizeSetting)) throw bad(`size must be one of ${PREVIEW_SIZES.join(', ')}`)
  return {
    composeFiles: composeFilesFor(repo.composeFiles, worktreePath),
    service,
    port,
    size: sizeSetting as PreviewSize,
    env: mergedEnv(repo.env, branch.env)
  }
}
