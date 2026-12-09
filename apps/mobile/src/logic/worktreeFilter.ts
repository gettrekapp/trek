// The worktree list's tag filter (the project screen and the tablet sidebar), as the desktop
// sidebar's "Tag" menu (src/renderer/src/components/Sidebar.tsx); the rules live in
// src/shared/tagFilter.ts: each picked tag (workflow, custom, or Untagged) is included or
// excluded, a tap cycles it none → include → exclude → none, and a worktree shows when it has one
// of the included workflow tags (or Untagged), every included custom tag, and no excluded one. Pure.
import {
  DEFAULT_WORKTREE_TAGS,
  UNTAGGED,
  cleanTagFilter as cleanShared,
  cycledTagFilter,
  matchesTagFilter as matchesShared,
  tagFilterLabel as labelShared,
  tagFilterMode,
  type ProjectSettings,
  type Repository,
  type TagFilter,
  type TagFilterEntry,
  type TagFilterMode,
  type Worktree,
  type WorktreeTag
} from '../shared.ts'

export { UNTAGGED, cycledTagFilter, tagFilterMode }
export type { TagFilter, TagFilterEntry, TagFilterMode }

type Tags = Pick<ProjectSettings, 'worktreeTags' | 'customTags'>

/** The sheet's tags: the workflow ones (the defaults for a project that never set them), then the custom ones. */
export function tagFilterOptions(settings: Tags): { workflow: readonly WorktreeTag[]; custom: readonly WorktreeTag[] } {
  return { workflow: settings.worktreeTags ?? DEFAULT_WORKTREE_TAGS, custom: settings.customTags ?? [] }
}

const allTags = (settings: Tags): WorktreeTag[] => {
  const { workflow, custom } = tagFilterOptions(settings)
  return [...workflow, ...custom]
}

/** Whether the worktree's branch passes `filter` (an empty filter passes every worktree). */
export function matchesTagFilter(settings: Tags, repo: Pick<Repository, 'branchData'>, worktree: Pick<Worktree, 'branch'>, filter: TagFilter): boolean {
  if (filter.length === 0) return true
  const { workflow, custom } = tagFilterOptions(settings)
  const branch = worktree.branch
  const data = branch !== undefined && Object.hasOwn(repo.branchData, branch) ? repo.branchData[branch] : undefined
  const tag = data?.tag && workflow.some((t) => t.id === data.tag) ? data.tag : undefined
  const customs = (data?.customTags ?? []).filter((id) => custom.some((t) => t.id === id))
  return matchesShared(filter, tag, customs, custom.map((t) => t.id))
}

/** The filter without tags the project no longer has (Untagged always stays). */
export function cleanTagFilter(settings: Tags, filter: TagFilter): TagFilterEntry[] {
  return cleanShared(filter, allTags(settings))
}

/** The chip's text ("Tag: All", "Tag: WIP", "Tag: not WIP", "Tag: Untagged", "Tag: 3 tags") and the picked tags' colours. Expects a cleaned filter. */
export function tagFilterLabel(settings: Tags, filter: TagFilter): { text: string; colors: string[] } {
  return labelShared(filter, allTags(settings))
}
