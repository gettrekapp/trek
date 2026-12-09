// The worktree list's tag filter, shared by the desktop sidebar's "Tag" menu
// (src/renderer/src/components/Sidebar.tsx) and the phone's (apps/mobile/src/logic/worktreeFilter.ts).
// Each picked tag (a workflow or custom tag id, or Untagged) is included or excluded: clicking a
// tag in the menu cycles it none → include → exclude → none, but a custom tag only toggles
// none ↔ exclude. A worktree shows when it matches any included tag (every worktree when none is
// included) and no excluded one. Pure.
import type { WorktreeTag } from './types.ts'

/** The filter's id for worktrees whose branch has no workflow tag. */
export const UNTAGGED = 'untagged'

export type TagFilterMode = 'include' | 'exclude'
export interface TagFilterEntry {
  id: string
  mode: TagFilterMode
}
/** The picked tags in the order they were picked; empty shows every worktree. */
export type TagFilter = readonly TagFilterEntry[]

/** How `id` is picked in the filter, or undefined when it is not. */
export function tagFilterMode(filter: TagFilter, id: string): TagFilterMode | undefined {
  return filter.find((e) => e.id === id)?.mode
}

/**
 * The filter after a click on `id`: none → include → exclude → none, or with `excludeOnly` (a
 * custom tag) none → exclude → none. An include an older filter left on such a tag clears.
 */
export function cycledTagFilter(filter: TagFilter, id: string, excludeOnly = false): TagFilterEntry[] {
  const mode = tagFilterMode(filter, id)
  if (mode === undefined) return [...filter, { id, mode: excludeOnly ? 'exclude' : 'include' }]
  if (excludeOnly) return filter.filter((e) => e.id !== id)
  if (mode === 'include') return filter.map((e) => (e.id === id ? { id, mode: 'exclude' } : e))
  return filter.filter((e) => e.id !== id)
}

/**
 * Whether a worktree with workflow tag `tag` (undefined: none) and custom tags `customs` shows.
 * The caller passes only tags the project still has.
 */
export function matchesTagFilter(filter: TagFilter, tag: string | undefined, customs: readonly string[]): boolean {
  const has = (id: string): boolean => (id === UNTAGGED ? !tag : id === tag || customs.includes(id))
  const included = filter.filter((e) => e.mode === 'include')
  if (included.length > 0 && !included.some((e) => has(e.id))) return false
  return !filter.some((e) => e.mode === 'exclude' && has(e.id))
}

/** The filter without tags the project no longer has (Untagged always stays). */
export function cleanTagFilter(filter: TagFilter, tags: readonly Pick<WorktreeTag, 'id'>[]): TagFilterEntry[] {
  return filter.filter((e) => e.id === UNTAGGED || tags.some((t) => t.id === e.id))
}

/**
 * The chip's text ("Tag: All", "Tag: WIP", "Tag: not WIP", "Tag: Untagged", "Tag: 3 tags") and
 * the picked tags' colours, in the filter's order. Expects a cleaned filter.
 */
export function tagFilterLabel(filter: TagFilter, tags: readonly WorktreeTag[]): { text: string; colors: string[] } {
  const colors = filter.flatMap((e) => tags.find((t) => t.id === e.id)?.color ?? [])
  if (filter.length === 0) return { text: 'Tag: All', colors }
  if (filter.length > 1) return { text: `Tag: ${filter.length} tags`, colors }
  const only = filter[0]
  const name = only.id === UNTAGGED ? 'Untagged' : (tags.find((t) => t.id === only.id)?.name ?? '')
  return { text: `Tag: ${only.mode === 'exclude' ? 'not ' : ''}${name}`, colors }
}
