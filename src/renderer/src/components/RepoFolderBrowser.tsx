import { useCallback, useEffect, useRef, useState } from 'react'
import { pathCrumbs } from '../../../shared/pathCrumbs'
import { isWindowsPath } from '../../../shared/pathName'
import type { DirListing } from '../../../shared/protocolV2'
import type { ListDirs } from '../v2/repoPathPrompt'
import { errorText } from '../v2/errors'

interface Props {
  list: ListDirs
  /** The path in the dialog's field: its row shows selected */
  selected: string
  /** Browsing into a folder, or clicking a repository, puts its path in the field */
  onSelect: (path: string) => void
  /** Double-clicking a repository adds it */
  onChoose: (path: string) => void
}

/**
 * The Add repository folder browser: the server's folders, from its allowed roots down. A
 * repository (a folder holding `.git`) is marked; clicking one selects it, double-clicking adds
 * it, and its › opens it. Any other folder opens on a click.
 */
export function RepoFolderBrowser({ list, selected, onSelect, onChoose }: Props): React.JSX.Element {
  const [listing, setListing] = useState<DirListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Only the latest navigation's answer lands.
  const seq = useRef(0)

  const open = useCallback(
    async (path: string | undefined, select: boolean): Promise<void> => {
      const mine = ++seq.current
      setLoading(true)
      try {
        const next = await list(path)
        if (mine !== seq.current) return
        setListing(next)
        setError(null)
        if (select) onSelect(next.path)
      } catch (err) {
        if (mine === seq.current) setError(errorText(err))
      } finally {
        if (mine === seq.current) setLoading(false)
      }
    },
    [list, onSelect]
  )

  useEffect(() => {
    void open(undefined, false)
    // Unmounted: a late answer is dropped.
    return () => {
      seq.current++
    }
  }, [open])

  const go = (path: string): void => void open(path, true)
  const crumbs = listing ? pathCrumbs(listing.path) : []
  const sep = listing && isWindowsPath(listing.path) && listing.path.includes('\\') ? '\\' : '/'

  return (
    <div className="folder-browser">
      <div className="folder-browser-bar">
        <button className="folder-browser-up" title="Up one folder" aria-label="Up one folder" disabled={!listing?.parent} onClick={() => listing?.parent && go(listing.parent)}>
          ↑
        </button>
        <div className="folder-browser-crumbs" aria-label="Folder">
          {crumbs.map((crumb, i) => (
            <span key={crumb.path} className="folder-browser-crumb">
              {i > 1 && <span className="folder-browser-sep">{sep}</span>}
              <button disabled={i === crumbs.length - 1} title={crumb.path} onClick={() => go(crumb.path)}>
                {crumb.label}
              </button>
            </span>
          ))}
        </div>
      </div>
      {listing && listing.roots.length > 1 && (
        <div className="folder-browser-roots">
          <span className="muted">Roots</span>
          {listing.roots.map((root) => (
            <button key={root} className="folder-browser-root" title={root} onClick={() => go(root)}>
              {root}
            </button>
          ))}
        </div>
      )}
      <div className="folder-browser-list" role="list" aria-label="Folders" aria-busy={loading}>
        {!listing && loading && <div role="listitem" className="folder-browser-note muted">Loading…</div>}
        {listing && listing.entries.length === 0 && !loading && <div role="listitem" className="folder-browser-note muted">No folders here.</div>}
        {listing?.entries.map((entry) =>
          entry.repo ? (
            <div role="listitem" key={entry.path} className={entry.path === selected ? 'folder-browser-row repo selected' : 'folder-browser-row repo'}>
              <button className="folder-browser-name" title={entry.path} onClick={() => onSelect(entry.path)} onDoubleClick={() => onChoose(entry.path)}>
                <span className="folder-browser-icon" aria-hidden="true">
                  ⎇
                </span>
                {entry.name}
                <span className="folder-browser-tag">git repo</span>
              </button>
              <button className="folder-browser-open" title={`Open ${entry.name}`} aria-label={`Open ${entry.name}`} onClick={() => go(entry.path)}>
                ›
              </button>
            </div>
          ) : (
            <div role="listitem" key={entry.path} className="folder-browser-row">
              <button className="folder-browser-name" title={entry.path} onClick={() => go(entry.path)}>
                <span className="folder-browser-icon" aria-hidden="true">
                  ▸
                </span>
                {entry.name}
              </button>
            </div>
          )
        )}
        {listing?.truncated && <div role="listitem" className="folder-browser-note muted">Only the first {listing.entries.length} folders are shown.</div>}
      </div>
      {error && <div className="error">{error}</div>}
    </div>
  )
}
