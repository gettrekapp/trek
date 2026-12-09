// server/src/serverLabels/detect.ts — what this machine has, as labels (server labels L). Each probe is
// small and takes its exec/files from deps, so its parser is tested on canned output. A probe that fails
// adds nothing; detection as a whole never throws.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { arch as osArch, homedir as osHomedir, release as osRelease } from 'node:os'
import { join } from 'node:path'
import { hidden } from '../../../src/host/childOptions.ts'
import { commandPath } from '../../../src/host/commandPath.ts'
import { shellQuote } from '../../../src/shared/providers/shell.ts'
import { isLabel } from '../../../src/shared/serverLabels.ts'

export const PROBE_TIMEOUT_MS = 10_000

/** stdout of a command; rejects on a non-zero exit, a missing program or the timeout */
export type ProbeExec = (command: string, args: readonly string[]) => Promise<string>

export interface ProbeDeps {
  platform: string
  /** os.release() (Windows build) */
  release?: string
  exec: ProbeExec
  readFile: (path: string) => Promise<string>
  exists: (path: string) => boolean
  env: Record<string, string | undefined>
  homedir: string
  warn?: (message: string) => void
}

export type PluginLabels = () => string[] | Promise<string[]>

export interface DetectDeps extends ProbeDeps {
  arch: string
  plugins?: readonly PluginLabels[]
  timeoutMs?: number
  warn: (message: string) => void
}

const lineMatch = (s: string, re: RegExp): string | undefined => {
  for (const line of s.split(/\r?\n/)) {
    const m = re.exec(line.trim())
    if (m) return m[1]
  }
  return undefined
}
/** versioned(), warning once when a probe's command ran but gave no version */
const found = (d: ProbeDeps, name: string, version: string | undefined): string[] => {
  const labels = versioned(name, version)
  if (labels.length === 0) d.warn?.(`[labels] ${name}: could not read a version from its output`)
  return labels
}
const versioned = (name: string, version: string | undefined): string[] => {
  const v = version?.toLowerCase()
  return v && isLabel(`${name}:${v}`) ? [`${name}:${v}`] : []
}

export async function probeOs(d: ProbeDeps): Promise<string[]> {
  if (d.platform === 'darwin') {
    const out = await d.exec('sw_vers', ['-productVersion']).catch(() => null)
    return out === null ? ['macos'] : ['macos', ...found(d, 'macos', lineMatch(out, /^(\d+(?:\.\d+)*)$/))]
  }
  if (d.platform === 'win32') {
    const build = Number((d.release ?? '').split('.')[2])
    if (!Number.isInteger(build) || build <= 0) return ['windows']
    return ['windows', `windows:${build >= 22000 ? 11 : 10}`, `windows-build:${build}`]
  }
  if (d.platform === 'linux') {
    const text = await d.readFile('/etc/os-release').catch(() => '')
    const field = (key: string): string | undefined => {
      const m = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
      return m ? m[1].trim().replace(/^(["'])(.*)\1$/, '$2').toLowerCase() : undefined
    }
    const id = field('ID')
    if (!id || !isLabel(id)) return ['linux']
    return ['linux', id, ...versioned(id, field('VERSION_ID'))]
  }
  return isLabel(d.platform) ? [d.platform] : []
}

export function probeArch(arch: string): string[] {
  return isLabel(arch) ? [arch] : []
}

export async function probeXcode(d: ProbeDeps): Promise<string[]> {
  if (d.platform !== 'darwin') return []
  const out = await d.exec('xcodebuild', ['-version']).catch(() => null)
  if (out === null) return []
  return ['xcode', ...found(d, 'xcode', /^Xcode\s+([\d.]+)/m.exec(out)?.[1])]
}

export async function probeDocker(d: ProbeDeps): Promise<string[]> {
  const out = await d.exec('docker', ['--version']).catch(() => null)
  if (out === null) return []
  return ['docker', ...found(d, 'docker', /Docker version\s+([\d.]+)/i.exec(out)?.[1])]
}

export async function probeNode(d: ProbeDeps): Promise<string[]> {
  const out = await d.exec('node', ['--version']).catch(() => null)
  return out === null ? [] : found(d, 'node', lineMatch(out, /^v?(\d+\.[\d.]+)$/))
}

export async function probeGh(d: ProbeDeps): Promise<string[]> {
  const out = await d.exec('gh', ['--version']).catch(() => null)
  return out === null ? [] : found(d, 'gh', /gh version\s+([\d.]+)/.exec(out)?.[1])
}

export function probeAndroidSdk(d: Pick<ProbeDeps, 'env' | 'exists' | 'homedir' | 'platform'>): string[] {
  const fromEnv = [d.env.ANDROID_HOME, d.env.ANDROID_SDK_ROOT].filter((p): p is string => !!p)
  const defaults = d.platform === 'darwin' ? [join(d.homedir, 'Library/Android/sdk')] : d.platform === 'linux' ? [join(d.homedir, 'Android/Sdk')] : d.platform === 'win32' ? [join(d.homedir, 'AppData/Local/Android/Sdk')] : []
  return [...fromEnv, ...defaults].some((p) => d.exists(p)) ? ['android-sdk'] : []
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)))
  })
}

/** Every probe in parallel, then the plugins' labels; deduped, in probe order. */
export async function detectLabels(d: DetectDeps): Promise<string[]> {
  const ms = d.timeoutMs ?? PROBE_TIMEOUT_MS
  const safe = (name: string, p: () => Promise<string[]> | string[]): Promise<string[]> =>
    withTimeout(Promise.resolve().then(p), ms).catch((err) => {
      d.warn(`[labels] ${name}: ${err instanceof Error ? err.message : String(err)}`)
      return []
    })
  const groups = await Promise.all([
    safe('os', () => probeOs(d)),
    safe('arch', () => probeArch(d.arch)),
    safe('xcode', () => probeXcode(d)),
    safe('docker', () => probeDocker(d)),
    safe('node', () => probeNode(d)),
    safe('gh', () => probeGh(d)),
    safe('android-sdk', () => probeAndroidSdk(d)),
    ...(d.plugins ?? []).map((p, i) =>
      safe(`plugin ${i}`, async () => {
        const raw = await p()
        const good = Array.isArray(raw) ? raw.filter((l) => typeof l === 'string' && isLabel(l)) : []
        if (!Array.isArray(raw) || good.length !== raw.length) d.warn(`[labels] plugin ${i}: labels that are not valid were left out`)
        return good
      })
    )
  ])
  return [...new Set(groups.flat())]
}

/** The real exec: POSIX runs the command in the user's login shell (the PATH agents get); Windows runs it directly. */
export function realExec(platform: string = process.platform): ProbeExec {
  return (command, args) =>
    new Promise((resolve, reject) => {
      const done = (err: Error | null, stdout: string): void => (err ? reject(err) : resolve(String(stdout)))
      try {
        if (platform === 'win32') execFile(commandPath(command), [...args], hidden({ timeout: PROBE_TIMEOUT_MS }), done)
        else {
          const shell = process.env.SHELL || '/bin/sh'
          const line = [command, ...args].map((a) => shellQuote(a)).join(' ')
          execFile(commandPath(shell), ['-ilc', line], hidden({ timeout: PROBE_TIMEOUT_MS }), done)
        }
      } catch (err) {
        reject(err as Error)
      }
    })
}

/** The deps on this machine. */
export function realProbeDeps(plugins: readonly PluginLabels[], warn: (m: string) => void): DetectDeps {
  return {
    platform: process.platform,
    release: osRelease(),
    arch: osArch(),
    exec: realExec(),
    readFile: (p) => readFile(p, 'utf8'),
    exists: existsSync,
    env: process.env,
    homedir: osHomedir(),
    plugins,
    warn
  }
}
