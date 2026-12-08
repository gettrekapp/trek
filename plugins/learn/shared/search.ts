// Ranked keyword search over the knowledge base (learn plugin): search_knowledge and the Settings view.
// Per query term: a title hit 5, a tag hit 4, a path hit 3, a body hit 1. A `paths` filter adds 6 for
// an entry with a path under or above one of them, and with no query lists only those entries.
// Ties: newest updatedAt first. Pure.
import type { KnowledgeEntry, KnowledgeKind } from './types.ts'

export interface SearchQuery {
  query: string
  kind?: KnowledgeKind
  paths?: string[]
  includeSuperseded?: boolean
  limit?: number
  /** The most `limit` may ask for; 50 unless the caller allows more (the Settings view's list) */
  maxLimit?: number
}

export interface SearchResult {
  id: string
  kind: KnowledgeKind
  title: string
  tags: string[]
  paths: string[]
  status: KnowledgeEntry['status']
  snippet: string
  score: number
  updatedAt: string
}

const SNIPPET = 200
export const terms = (q: string): string[] => [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}_./-]+/u).filter((t) => t.length > 1))]
/** A path as compared: forward slashes, lower case, no leading ./ or /, no trailing / */
const trimSlash = (p: string): string => p.replace(/\\/g, '/').toLowerCase().replace(/^\.?\/+|\/+$/g, '')
const related = (a: string, b: string): boolean => {
  const x = trimSlash(a)
  const y = trimSlash(b)
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)
}

export function snippet(body: string, words: readonly string[]): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  if (flat.length <= SNIPPET) return flat
  const lower = flat.toLowerCase()
  const hit = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0
  const start = Math.max(0, Math.min(hit - 60, flat.length - SNIPPET))
  return `${start > 0 ? '…' : ''}${flat.slice(start, start + SNIPPET - 1)}…`
}

export function searchKnowledge(entries: readonly KnowledgeEntry[], q: SearchQuery): SearchResult[] {
  const words = terms(q.query)
  const paths = (q.paths ?? []).filter(Boolean)
  if (words.length === 0 && paths.length === 0) return []
  const out: SearchResult[] = []
  for (const e of entries) {
    if (!q.includeSuperseded && e.status === 'superseded') continue
    if (q.kind && e.kind !== q.kind) continue
    const title = e.title.toLowerCase()
    const body = e.body.toLowerCase()
    const tags = e.tags.map((t) => t.toLowerCase())
    const ps = e.paths.map((p) => p.toLowerCase())
    let score = 0
    for (const w of words) {
      if (title.includes(w)) score += 5
      if (tags.some((t) => t.includes(w))) score += 4
      if (ps.some((p) => p.includes(w))) score += 3
      if (body.includes(w)) score += 1
    }
    const pathHit = paths.some((p) => e.paths.some((ep) => related(ep, p)))
    if (words.length === 0 && !pathHit) continue
    if (pathHit) score += 6
    if (score === 0) continue
    out.push({ id: e.id, kind: e.kind, title: e.title, tags: e.tags, paths: e.paths, status: e.status, snippet: snippet(e.body, words), score, updatedAt: e.updatedAt })
  }
  out.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
  const max = Number.isFinite(q.maxLimit) ? Math.max(1, Math.floor(q.maxLimit as number)) : 50
  const limit = Number.isFinite(q.limit) ? Math.min(Math.max(1, Math.floor(q.limit as number)), max) : Math.min(10, max)
  return out.slice(0, limit)
}
