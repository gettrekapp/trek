// The preview plugin's settings (hosted previews P2): the repository's values and the branch's env
// lines become the deploy request trek-cloud takes (composeFiles, service, port, size, env).
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pluginError } from '../../../src/shared/plugins/server.ts'
import type { PluginSettingValues } from '../../../src/shared/plugins/manifest.ts'
import { DEFAULT_SIZE, PREVIEW_SIZES, type PreviewSize } from '../shared/types.ts'

const bad = (message: string, reason?: string): Error => pluginError('BAD_REQUEST', message, reason ? { reason } : undefined)
const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
const notConfigured = (message: string): Error => bad(message, 'not-configured')

// trek-cloud's rules (src/api/provisioner.ts validateDeploy), checked here so a mistake is named before the upload
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const MAX_ENV_BYTES = 64 * 1024
const COMPOSE_FILE = /^[A-Za-z0-9._/-]{1,200}$/
/** trek-cloud's rule for a compose service name */
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/

/**
 * trek-cloud's refusal for an env value, described; null if none: C0 controls other than tab, lone
 * surrogates and Unicode noncharacters (U+FDD0–U+FDEF and U+xFFFE/U+xFFFF in every plane).
 */
function disallowedChar(v: string): string | null {
  for (let i = 0; i < v.length; i++) {
    const unit = v.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdfff) {
      const next = v.charCodeAt(i + 1)
      if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        const cp = v.codePointAt(i) as number
        if ((cp & 0xfffe) === 0xfffe) return `the noncharacter U+${cp.toString(16).toUpperCase()}`
        i++
        continue
      }
      return 'a lone surrogate'
    }
    if ((unit < 0x20 && unit !== 0x09) || (unit >= 0xfdd0 && unit <= 0xfdef) || unit === 0xfffe || unit === 0xffff) {
      return `the character U+${unit.toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return null
}

/** A plain object with every key its own (a `__proto__` key included), in the map's order */
const toRecord = (m: Map<string, string>): Record<string, string> => Object.fromEntries(m)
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
  return toRecord(envMap(text, scope))
}

function envMap(text: unknown, scope: 'repo' | 'branch'): Map<string, string> {
  const out = new Map<string, string>()
  if (typeof text !== 'string') return out
  const lines = text.replace(/^\uFEFF/, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) throw bad(`${scope} env, line ${i + 1}: expected KEY=value`)
    const key = line.slice(0, eq)
    if (!ENV_NAME.test(key)) {
      throw bad(`${scope} env, line ${i + 1}: ${JSON.stringify(key)} is not a variable name${key.length > 128 ? ' (at most 128 characters)' : ''}`)
    }
    const value = line.slice(eq + 1)
    const odd = disallowedChar(value)
    if (odd) throw bad(`${scope} env, line ${i + 1}: the value of ${key} may not contain ${odd}`)
    out.set(key, value)
  }
  return out
}

/** The repository's env lines with the branch's on top; at most trek-cloud's 64 KB (as JSON) */
export function mergedEnv(repoText: unknown, branchText: unknown): Record<string, string> {
  const merged = envMap(repoText, 'repo')
  for (const [k, v] of envMap(branchText, 'branch')) merged.set(k, v)
  const env = toRecord(merged)
  if (Buffer.byteLength(JSON.stringify(env)) > MAX_ENV_BYTES) throw bad(`the env is over 64 KB (${MAX_ENV_BYTES} bytes as JSON), trek-cloud's limit`)
  return env
}

/** The compose files: the setting (comma separated), else the first default that exists in the worktree */
export function composeFilesFor(setting: unknown, worktreePath: string): string[] {
  const listed = typeof setting === 'string' ? setting.split(',').map((f) => f.trim()).filter(Boolean) : []
  for (const f of listed) {
    if (f.includes('\\')) throw bad(`compose file ${JSON.stringify(f)}: use / between folders, not \\`)
    if (f.startsWith('/') || /^[A-Za-z]:/.test(f) || f.split('/').includes('..')) {
      throw bad(`compose file ${JSON.stringify(f)} must be a relative path inside the worktree`)
    }
    if (!COMPOSE_FILE.test(f)) throw bad(`compose file ${JSON.stringify(f)}: only letters, digits, . _ - and /, at most 200 characters`)
  }
  if (listed.length > 10) throw bad('at most 10 compose files')
  for (const f of listed) {
    if (!isFile(join(worktreePath, f))) throw bad(`compose file ${f} is not in the worktree`)
  }
  if (listed.length > 0) return listed
  const found = DEFAULT_COMPOSE_FILES.find((f) => existsSync(join(worktreePath, f)))
  if (!found) throw notConfigured(`no compose file: none of ${DEFAULT_COMPOSE_FILES.join(', ')} is in the worktree; set one in the preview settings`)
  return [found]
}

/** The deploy request from the repository's and the branch's values */
export function resolveDeploySettings(
  repoValues: PluginSettingValues,
  branch: PluginSettingValues,
  worktreePath: string,
  overrides: { service?: unknown; port?: unknown } = {}
): DeploySettings {
  // service and port given on the deploy (the first-deploy prompt) win over the saved settings
  const repo: PluginSettingValues = { ...repoValues }
  if (overrides.service !== undefined) repo.service = overrides.service as PluginSettingValues[string]
  if (overrides.port !== undefined) repo.port = overrides.port as PluginSettingValues[string]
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
