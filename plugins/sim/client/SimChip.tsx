// The worktree header's Simulator toggle (iOS Simulator S1b-1): shows and hides the column. Always there while the
// plugin is on, so the column (which explains any problem) can always be found.
import type { WorktreeSlotProps } from '../../../src/shared/plugins/client.ts'

export function SimChip({ toggleSide, sideOpen }: WorktreeSlotProps & { openPanel(): void; toggleSide(): void; sideOpen: boolean }): React.JSX.Element {
  return (
    <button
      type="button"
      className={`chip sim-chip${sideOpen ? ' open' : ''}`}
      title="Simulator"
      aria-label="Simulator"
      aria-pressed={sideOpen}
      onClick={() => toggleSide()}
    >
      <svg width="10" height="14" viewBox="0 0 10 14" aria-hidden="true">
        <rect x="0.75" y="0.75" width="8.5" height="12.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <rect x="3.5" y="10.5" width="3" height="1" rx="0.5" fill="currentColor" />
      </svg>
    </button>
  )
}
