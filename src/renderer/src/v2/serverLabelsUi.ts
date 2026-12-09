// Server labels (L) in the renderer: Settings → Servers' chips, the Needs labels field. Pure.
import { allLabels, isLabel, parseRequires, type ServerLabels } from '../../../shared/serverLabels.ts'

export interface LabelChip {
  text: string
  /** detected: found on the machine (muted, fixed); custom: a user tag (removable) */
  kind: 'detected' | 'custom'
}

export function labelChips(labels: ServerLabels | undefined): LabelChip[] {
  if (!labels) return []
  return [
    ...labels.detected.filter((l) => !labels.custom.includes(l)).map((text) => ({ text, kind: 'detected' as const })),
    ...labels.custom.map((text) => ({ text, kind: 'custom' as const }))
  ]
}

/** What the Needs labels field offers: every label of every server, the bare names, and name>=ver for versioned ones. */
export function suggestLabels(servers: readonly (ServerLabels | undefined)[], typed: readonly string[]): string[] {
  const out = new Set<string>()
  for (const l of servers.flatMap((s) => allLabels(s))) {
    out.add(l)
    const i = l.indexOf(':')
    if (i > 0) {
      out.add(l.slice(0, i))
      out.add(`${l.slice(0, i)}>=${l.slice(i + 1)}`)
    }
  }
  for (const t of typed) out.delete(t)
  return [...out].sort()
}

/** Why a tag typed in Settings can't be added, or null. */
export function tagInputProblem(input: string, existing: readonly string[]): string | null {
  const tag = input.trim().toLowerCase()
  if (!isLabel(tag)) return 'A tag is a name or name:version: lowercase letters, digits, . _ -'
  if (existing.includes(tag)) return `${tag} is already a tag`
  return null
}

/** Why the Needs labels list isn't valid, or null. */
export function requirementsProblem(requires: readonly string[]): string | null {
  return parseRequires(requires).error ?? null
}
