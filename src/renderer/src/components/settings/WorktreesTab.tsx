import { useAppStore } from '../../store'
import { useFeatures } from '../../useFeatures'
import { MAX_STACK_LIMIT } from '../../../../shared/stacks'
import { SettingText } from '../SettingText'
import { WorktreeTagsEditor } from './WorktreeTagsEditor'
import { webviewSupported } from '../WebPagePanel'
import { PR_TAB_PRELOAD, TICKET_TAB_PRELOAD, setTabPreload, useTabPreload } from '../../tabPreload'
import type { Repository } from '../../../../shared/types'

const parseDirs = (text: string): string[] =>
  text
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean)

interface Props {
  /** The repository the per-repository rows edit */
  repo: Repository | undefined
  repoSelector: React.ReactNode
}

/** Settings → Worktrees: the tags, and what each new worktree is linked to. */
export function WorktreesTab({ repo, repoSelector }: Props): React.JSX.Element {
  // Defaults applied outside the selectors — `?? []` inside one would return a
  // fresh array every snapshot and loop React's store re-render (error #185).
  const repositories = useAppStore((s) => s.project?.repositories) ?? []
  const linkedDirs = repo?.linkedDirs ?? []
  const setLinkedDirs = useAppStore((s) => s.setLinkedDirs)
  const worktreeTags = useAppStore((s) => s.project?.worktreeTags) ?? []
  const setWorktreeTags = useAppStore((s) => s.setWorktreeTags)
  const customTags = useAppStore((s) => s.project?.customTags) ?? []
  const setCustomTags = useAppStore((s) => s.setCustomTags)
  const stackLimitOn = useFeatures().stackLimit
  const maxRunningStacks = useAppStore((s) => s.project?.maxRunningStacks)
  const setMaxRunningStacks = useAppStore((s) => s.setMaxRunningStacks)
  const prTabPreload = useTabPreload(PR_TAB_PRELOAD)
  const ticketTabPreload = useTabPreload(TICKET_TAB_PRELOAD)

  return (
    <>
      <h3>Worktree tags</h3>
      <WorktreeTagsEditor
        description="Workflow tags assignable to a worktree's branch, in menu order. New worktrees start with the first tag. Deleting a tag removes it from every branch using it."
        tags={worktreeTags}
        onChange={setWorktreeTags}
        usesOf={(id) =>
          repositories.flatMap((r) => Object.values(r.branchTags ?? {})).filter((t) => t === id).length
        }
      />
      <h3>Custom tags</h3>
      <WorktreeTagsEditor
        description="Extra tags that can be toggled on and off individually per worktree's branch, alongside its workflow tag. Deleting a tag removes it from every branch using it."
        tags={customTags}
        onChange={setCustomTags}
        usesOf={(id) =>
          repositories
            .flatMap((r) => Object.values(r.branchCustomTags ?? {}))
            .filter((ids) => ids.includes(id)).length
        }
      />
      {stackLimitOn && (
        <>
          <h3>Dev stacks</h3>
          <div className="settings-row">
            <span className="settings-label">
              <span className="settings-name">Max running dev stacks</span>
              <span className="settings-desc">
                How many worktrees&apos; docker/stack/stack.sh stacks may start or run at once, 1 to {MAX_STACK_LIMIT}.
                A workflow&apos;s Start stack waits for a free slot, and an agent&apos;s start_stack is refused at the
                limit; you can still start one by hand. Empty: no limit.
              </span>
            </span>
            <SettingText
              className="settings-select"
              placeholder="No limit"
              value={maxRunningStacks === undefined ? '' : String(maxRunningStacks)}
              onCommit={(text) => {
                const t = text.trim()
                // Anything but empty or plain digits in range is dropped: the field shows the saved value again
                if (t === '') setMaxRunningStacks(undefined)
                else if (/^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= MAX_STACK_LIMIT) setMaxRunningStacks(Number(t))
              }}
            />
          </div>
        </>
      )}
      {webviewSupported() && (
        <>
          <h3>Pull request and ticket tabs</h3>
          <label className="settings-row">
            <input type="checkbox" checked={prTabPreload} onChange={(e) => setTabPreload(PR_TAB_PRELOAD, e.target.checked)} />
            <span className="settings-label">
              <span className="settings-name">Load the pull request in the background</span>
              <span className="settings-desc">
                Load a worktree&apos;s pull request page as soon as you select the worktree (fresh each time), so the
                Pull request tab is ready when you open it. A setting of this computer, for every project.
              </span>
            </span>
          </label>
          <label className="settings-row">
            <input type="checkbox" checked={ticketTabPreload} onChange={(e) => setTabPreload(TICKET_TAB_PRELOAD, e.target.checked)} />
            <span className="settings-label">
              <span className="settings-name">Load the ticket in the background</span>
              <span className="settings-desc">
                The same for a worktree&apos;s linked ticket (its Linear issue, its Azure DevOps work item): its tab is
                ready when you open it. A setting of this computer, for every project.
              </span>
            </span>
          </label>
        </>
      )}
      <h3>Linked directories</h3>
      {repoSelector}
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Linked directories</span>
          <span className="settings-desc">
            Comma-separated repo-relative paths (e.g. .trek) symlinked from the main
            repository into every new worktree — for local-only folders like database backups
            and secrets that aren&apos;t committed. Applies to worktrees created from now on.
          </span>
        </span>
        <SettingText
          key={repo?.id}
          className="settings-select"
          placeholder=".trek"
          value={linkedDirs.join(', ')}
          onCommit={(text) => {
            if (repo) setLinkedDirs(repo.id, parseDirs(text))
          }}
        />
      </div>
    </>
  )
}
