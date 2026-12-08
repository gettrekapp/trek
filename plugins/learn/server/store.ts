// The knowledge base (learn plugin): one JSON file for the server, keyed by project — entries and the
// sessions already learned from. Read once, written whole after each change (temp file + rename).
// A file that can't be read is set aside as knowledge.json.bad-<time> and the store starts empty.
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { pluginError, writeFileAtomic } from '../../../src/shared/plugins/server.ts'
import { KNOWLEDGE_KINDS, LIMITS, type KnowledgeEntry, type KnowledgeKind, type KnowledgeSource } from '../shared/types.ts'

interface ProjectKnowledge { entries: KnowledgeEntry[]; learned: string[] }
interface FileShape { version: 1; projects: Record<string, ProjectKnowledge> }

export interface EntryInput {
  id?: string
  kind: KnowledgeKind
  title: string
  body: string
  tags?: string[]
  paths?: string[]
  supersedes?: string
  status?: 'active' | 'superseded'
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const bad = (message: string): Error => pluginError('BAD_REQUEST', message)

function stringList(v: unknown, field: string, max: number, maxLen: number, lower: boolean): string[] {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) throw bad(`${field} must be a list of strings`)
  const out = [...new Set((v as string[]).map((s) => (lower ? s.trim().toLowerCase() : s.trim())).filter(Boolean))]
  if (out.length > max) throw bad(`${field}: at most ${max}`)
  if (out.some((s) => s.length > maxLen)) throw bad(`${field}: each at most ${maxLen} characters`)
  return out
}

/** Checks and normalises an entry's fields (save_knowledge, learn.save). Throws BAD_REQUEST naming the field. */
export function checkEntryInput(raw: unknown): EntryInput {
  if (!isRecord(raw)) throw bad('entry must be an object')
  if (!KNOWLEDGE_KINDS.includes(raw.kind as KnowledgeKind)) throw bad('kind must be "decision" or "convention"')
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (!title || title.length > LIMITS.title) throw bad(`title is required, at most ${LIMITS.title} characters`)
  const body = typeof raw.body === 'string' ? raw.body.trim() : ''
  if (!body || body.length > LIMITS.body) throw bad(`body is required, at most ${LIMITS.body} characters`)
  const optId = (v: unknown, field: string): string | undefined => {
    if (v === undefined || v === null || v === '') return undefined
    if (typeof v !== 'string') throw bad(`${field} must be an entry id`)
    return v
  }
  const status = raw.status === undefined ? undefined : raw.status === 'active' || raw.status === 'superseded' ? raw.status : (() => { throw bad('status must be "active" or "superseded"') })()
  return {
    id: optId(raw.id, 'id'),
    kind: raw.kind as KnowledgeKind,
    title,
    body,
    tags: stringList(raw.tags, 'tags', LIMITS.tags, LIMITS.tag, true),
    paths: stringList(raw.paths, 'paths', LIMITS.paths, LIMITS.path, false),
    supersedes: optId(raw.supersedes, 'supersedes'),
    status
  }
}

export interface KnowledgeStore {
  list(projectId: string): KnowledgeEntry[]
  get(projectId: string, id: string): KnowledgeEntry | undefined
  /**
   * Creates or (with id) updates an entry; the input is checked and normalised with checkEntryInput.
   * An update merges tags and paths into the entry's, unless replaceLists sets them to the input's.
   */
  save(projectId: string, input: EntryInput, sources: KnowledgeSource[], opts?: { replaceLists?: boolean }): { id: string; created: boolean }
  delete(projectId: string, id: string): void
  isLearned(projectId: string, sessionId: string): boolean
  markLearned(projectId: string, sessionIds: readonly string[]): void
  /** Un-learns the sessions; how many of them were learned */
  forget(projectId: string, sessionIds: readonly string[]): number
}

export function createKnowledgeStore(opts: { file: string; now?: () => string; newId?: () => string; warn: (m: string) => void }): KnowledgeStore {
  const now = opts.now ?? (() => new Date().toISOString())
  const newId = opts.newId ?? randomUUID
  let data: FileShape = { version: 1, projects: {} }
  if (existsSync(opts.file)) {
    try {
      const parsed = JSON.parse(readFileSync(opts.file, 'utf8'))
      if (!isRecord(parsed) || !isRecord(parsed.projects)) throw new Error('not a knowledge file')
      for (const [id, p] of Object.entries(parsed.projects)) {
        if (!isRecord(p)) throw new Error(`project ${id} is not an object`)
        p.entries ??= []
        p.learned ??= []
      }
      data = parsed as unknown as FileShape
    } catch (err) {
      const aside = `${opts.file}.bad-${Date.now()}`
      let where: string
      try {
        renameSync(opts.file, aside)
        where = `kept as ${aside}`
      } catch (renameErr) {
        // left in place; the next write replaces it
        where = `could not set aside (${(renameErr as Error).message})`
      }
      opts.warn(`[learn] knowledge file unreadable (${(err as Error).message}); ${where}, starting empty`)
    }
  }
  const write = (): void => writeFileAtomic(opts.file, `${JSON.stringify(data, null, 2)}\n`, 0o600)
  const project = (id: string): ProjectKnowledge => (data.projects[id] ??= { entries: [], learned: [] })
  const find = (projectId: string, id: string): KnowledgeEntry => {
    const e = data.projects[projectId]?.entries.find((x) => x.id === id)
    if (!e) throw pluginError('NOT_FOUND', `No knowledge entry "${id}"`)
    return e
  }
  const union = (a: string[], b: string[] = []): string[] => [...new Set([...a, ...b])]
  /** Sources not already there: one per session and worktree, the first kept */
  const addSources = (have: KnowledgeSource[], more: readonly KnowledgeSource[]): KnowledgeSource[] => {
    const out = [...have]
    const seen = new Set(have.map((s) => `${s.worktreeId}\0${s.sessionId}`))
    for (const s of more) {
      const k = `${s.worktreeId}\0${s.sessionId}`
      if (seen.has(k)) continue
      seen.add(k)
      out.push(s)
    }
    return out
  }

  return {
    list: (projectId) => structuredClone(data.projects[projectId]?.entries ?? []),
    get(projectId, id) {
      const e = data.projects[projectId]?.entries.find((x) => x.id === id)
      return e && structuredClone(e)
    },
    save(projectId, raw, sources, saveOpts = {}) {
      const input = checkEntryInput(raw)
      if (input.id && input.id === input.supersedes) throw bad('an entry cannot supersede itself')
      const at = now()
      const old = input.supersedes ? find(projectId, input.supersedes) : undefined
      let id: string
      let created: boolean
      if (input.id) {
        const e = find(projectId, input.id)
        // Check the merged lists before changing anything
        const tags = saveOpts.replaceLists ? (input.tags ?? []) : union(e.tags, input.tags)
        const paths = saveOpts.replaceLists ? (input.paths ?? []) : union(e.paths, input.paths)
        if (tags.length > LIMITS.tags) throw bad(`tags: at most ${LIMITS.tags} after merging with the entry's ${e.tags.length}`)
        if (paths.length > LIMITS.paths) throw bad(`paths: at most ${LIMITS.paths} after merging with the entry's ${e.paths.length}`)
        e.kind = input.kind
        e.title = input.title
        e.body = input.body
        e.tags = tags
        e.paths = paths
        e.sources = addSources(e.sources, sources)
        if (input.status) e.status = input.status
        if (e.status === 'active') delete e.supersededBy
        e.updatedAt = at
        id = e.id
        created = false
      } else {
        id = newId()
        project(projectId).entries.push({ id, kind: input.kind, title: input.title, body: input.body, tags: input.tags ?? [], paths: input.paths ?? [], sources: addSources([], sources), status: 'active', createdAt: at, updatedAt: at })
        created = true
      }
      if (old && old.id !== id) {
        old.status = 'superseded'
        old.supersededBy = id
        old.updatedAt = at
      }
      write()
      return { id, created }
    },
    delete(projectId, id) {
      find(projectId, id)
      const p = data.projects[projectId]
      p.entries = p.entries.filter((e) => e.id !== id)
      write()
    },
    isLearned: (projectId, sessionId) => data.projects[projectId]?.learned.includes(sessionId) ?? false,
    markLearned(projectId, sessionIds) {
      const p = project(projectId)
      p.learned = union(p.learned, [...sessionIds])
      write()
    },
    forget(projectId, sessionIds) {
      const p = data.projects[projectId]
      if (!p) return 0
      const drop = new Set(sessionIds)
      const before = p.learned.length
      p.learned = p.learned.filter((s) => !drop.has(s))
      const removed = before - p.learned.length
      if (removed > 0) write()
      return removed
    }
  }
}
