// src/shared/serverLabels.ts — server labels (phase L): what a server has (detected + custom tags)
// and what a worktree needs (`requires`). Pure; shared by the server, the renderer and the phone.

/** A server's labels: found on its machine, and set by the user (saved in its config). */
export interface ServerLabels {
  /** Found on this machine (probes + plugins); [] until the first detection pass ends */
  detected: string[]
  /** Set by the user; saved in the server's config */
  custom: string[]
}

export const MAX_TAGS = 32
export const MAX_REQUIRES = 16
const MAX_LABEL = 64
const NAME = '[a-z0-9][a-z0-9._-]{0,47}'
const VERSION = '[0-9a-z][0-9a-z._-]{0,31}'
const LABEL_RE = new RegExp(`^${NAME}(?::${VERSION})?$`)
const REQ_RE = new RegExp(`^(${NAME})(?:(:|>=)(${VERSION}))?$`)

/** `name` or `name:version`, lowercase, at most 64 characters. */
export function isLabel(s: string): boolean {
  return s.length <= MAX_LABEL && LABEL_RE.test(s)
}

/** A custom tag list as `server.setTags` stores it: trimmed, lowercased, deduped. Throws an Error naming the first bad tag. */
export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== 'string')) throw new Error('tags must be an array of strings')
  const out: string[] = []
  for (const t of raw as string[]) {
    const tag = t.trim().toLowerCase()
    if (!isLabel(tag)) throw new Error(`"${t}" is not a valid tag (name or name:version: lowercase letters, digits, . _ -)`)
    if (!out.includes(tag)) out.push(tag)
  }
  if (out.length > MAX_TAGS) throw new Error(`at most ${MAX_TAGS} tags`)
  return out
}

export interface Requirement {
  /** As written, normalized (`xcode>=27`) */
  text: string
  name: string
  op: 'any' | 'eq' | 'gte'
  version?: string
}

/** `name`, `name:ver` or `name>=ver`; null when malformed. */
export function parseRequirement(s: string): Requirement | null {
  const text = s.trim().toLowerCase()
  if (text.length > MAX_LABEL + 1) return null
  const m = REQ_RE.exec(text)
  if (!m) return null
  const [, name, sep, version] = m
  if (!sep) return { text, name, op: 'any' }
  return { text, name, op: sep === ':' ? 'eq' : 'gte', version }
}

/** `worktree.create`'s `requires`: up to 16 strings, deduped by text. */
export function parseRequires(raw: unknown): { requires: Requirement[]; error?: undefined } | { error: string; requires?: undefined } {
  if (!Array.isArray(raw) || raw.some((r) => typeof r !== 'string')) return { error: 'requires must be an array of strings' }
  const out: Requirement[] = []
  for (const s of raw as string[]) {
    const r = parseRequirement(s)
    if (!r) return { error: `"${s}" is not a valid requirement (name, name:version or name>=version)` }
    if (!out.some((x) => x.text === r.text)) out.push(r)
  }
  if (out.length > MAX_REQUIRES) return { error: `at most ${MAX_REQUIRES} requirements` }
  return { requires: out }
}

/** Part by part on '.': both numeric compare as numbers, else as strings; a missing part is 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.')
  const pb = b.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0'
    const y = pb[i] ?? '0'
    const nx = /^\d+$/.test(x) ? Number(x) : NaN
    const ny = /^\d+$/.test(y) ? Number(y) : NaN
    const c = !Number.isNaN(nx) && !Number.isNaN(ny) ? nx - ny : x < y ? -1 : x > y ? 1 : 0
    if (c !== 0) return c
  }
  return 0
}

function split(label: string): { name: string; version?: string } {
  const i = label.indexOf(':')
  return i < 0 ? { name: label } : { name: label.slice(0, i), version: label.slice(i + 1) }
}

/** Whether some label meets `req`: any (name), eq (the version or a longer one by whole parts), gte. */
export function matches(labels: readonly string[], req: Requirement): boolean {
  return labels.some((label) => {
    const { name, version } = split(label)
    if (name !== req.name) return false
    if (req.op === 'any') return true
    if (version === undefined || req.version === undefined) return false
    if (req.op === 'eq') return version === req.version || version.startsWith(`${req.version}.`)
    return compareVersions(version, req.version) >= 0
  })
}

/** The requirements `labels` doesn't meet, as written. */
export function missing(labels: readonly string[], requires: readonly Requirement[]): string[] {
  return requires.filter((r) => !matches(labels, r)).map((r) => r.text)
}

/** Detected then custom, deduped. */
export function allLabels(labels: ServerLabels | undefined): string[] {
  if (!labels) return []
  return [...new Set([...labels.detected, ...labels.custom])]
}

/** The OS label for a `process.platform` value (an older server's welcome has only that). */
export function osLabelOf(platform: string | undefined): string | undefined {
  if (!platform) return undefined
  return platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform
}
