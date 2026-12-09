import { useEffect, useState } from 'react'
import { pathBaseName } from '../../../shared/pathName'
import { repoById, useAppStore } from '../store'
import { getBackend } from '../backend'
import { errorText } from '../v2/errors'
import { useFeatures } from '../useFeatures'
import { useAppServerLinks } from '../useAppServerLinks'
import { autoBlockedReasons, pickedServer, serverChoices } from '../v2/workers'
import { usePrProviders, usePrProvidersKnown } from '../plugins/usePrProviders'
import { parsePrWith } from '../../../shared/plugins/pullRequests.ts'
import { useHomeLabels } from './settings/useHomeLabels'
import { requirementsProblem, suggestLabels } from '../v2/serverLabelsUi'

interface Props {
  repoId: string
  onClose: () => void
}

const baseName = pathBaseName

export function AddWorktreeModal({ repoId, onClose }: Props): React.JSX.Element {
  const project = useAppStore((s) => s.project)!

  const [branches, setBranches] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [newBranch, setNewBranch] = useState('')
  const [baseExisting, setBaseExisting] = useState(false)
  const [creating, setCreating] = useState(false)

  const [prUrl, setPrUrl] = useState('')
  const [addingPr, setAddingPr] = useState(false)
  const providers = usePrProviders()
  const providersKnown = usePrProvidersKnown()
  const features = useFeatures()
  const pr = parsePrWith(providers, prUrl)

  const repo = repoById(project, repoId)!

  // Worker servers: where to create it. No picker (and no `server` sent) when the project has none.
  const appServers = useAppServerLinks()
  const ownEntry = useAppStore((s) => s.serverWindow?.serverEntryId ?? '')
  const ownLink = appServers.servers?.find((s) => s.id === ownEntry)
  const homeName = ownLink?.serverName || ownLink?.name || 'This server'
  const home = useHomeLabels()
  const projectWithLabels = { ...project, homeLabels: project.homeLabels ?? home.labels }
  const [typedRequires, setRequires] = useState<string[]>([])
  // An older server has no labels (and would ignore `requires`): no Needs labels field, nothing sent.
  const requires = features.serverLabels ? typedRequires : []
  const [reqInput, setReqInput] = useState('')
  const hasWorkers = (project.workers ?? []).length > 0
  const choices = serverChoices(projectWithLabels, repoId, homeName, requires)
  const [server, setServer] = useState('auto')
  const fallback = pickedServer(choices, server)
  // Only Auto can be blocked: a worker picked by name that has the labels creates there. Without workers
  // the only target is home, and Auto is disabled exactly when home lacks them.
  const autoBlocked = requires.length > 0 && choices.length > 0 && fallback === 'auto' && choices[0].disabled
  useEffect(() => {
    // The picked worker went offline (or lost its clone, or was detached) while the dialog was open.
    if (fallback !== server) setServer(fallback)
  }, [fallback, server])
  const workerPicked = choices.length > 0 && fallback !== 'auto' && fallback !== 'home'

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    getBackend()
      .git.listBranches(repoId)
      .then((branchList) => {
        if (cancelled) return
        setBranches(branchList)
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        setError(errorText(err))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [repoId])

  /**
   * Opens the worktree with a first session. The server window's mirror
   * already lists the worktree (`create` waited for it), so it is selected
   * and started by path.
   */
  const addInstance = async (info: { path: string }) => {
    useAppStore.getState().selectWorktree({ path: info.path })
    await getBackend().sessions.start({ path: info.path })
    onClose()
  }

  const createNew = async (): Promise<void> => {
    const branch = newBranch.trim()
    if (!branch) return
    setCreating(true)
    setError(null)
    try {
      const { path } = await getBackend().worktrees.create({
        repoId,
        branch,
        createBranch: !baseExisting,
        // What the picker offers now (the effect that resets the pick lands a render later)
        ...(choices.length > 0 ? { server: fallback } : {}),
        ...(requires.length > 0 ? { requires } : {})
      })
      await addInstance({ path })
    } catch (err) {
      setError(errorText(err))
      setCreating(false)
    }
  }

  const createFromPr = async (): Promise<void> => {
    // A second Enter while the first is in flight would create the worktree twice.
    if (!pr || addingPr) return
    setAddingPr(true)
    setError(null)
    try {
      // The server's providers name the PR's head branch; null (or an older server) → pr/<n>.
      const resolved = features.prResolve ? await getBackend().pullRequests.resolve(repoId, pr.url) : null
      const branch = resolved?.headBranch ?? `pr/${pr.number}`
      const linkPr = (): void => {
        useAppStore.getState().setBranchPullRequest(repoId, branch, pr.url)
      }
      // The PR's branch may already be checked out: the project lists that worktree already.
      const rows = await getBackend().git.listWorktrees(repoId)
      if (rows.some((w) => w.branch === branch)) {
        linkPr()
        onClose()
        return
      }
      const { path } = await getBackend().worktrees.create({
        repoId,
        branch,
        createBranch: false,
        fromPr: pr.number,
        ...(features.prResolve ? { prUrl: pr.url } : {})
      })
      linkPr()
      await addInstance({ path })
    } catch (err) {
      setError(errorText(err))
      setAddingPr(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Add Worktree — {repo.name}</h2>
        {error && <div className="error">{error}</div>}
        {loading ? (
          <p className="muted">Loading branches…</p>
        ) : (
          <>
            <h3>Create new worktree</h3>
            {hasWorkers && choices.length > 0 && (
              <label className="create-server">
                Server
                <select value={server} onChange={(e) => setServer(e.target.value)} aria-label="Server">
                  {choices.map((c) => (
                    <option key={c.value} value={c.value} disabled={c.disabled}>
                      {c.detail ? `${c.label} — ${c.detail}` : c.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {features.serverLabels && (fallback === 'auto' || !hasWorkers || requires.length > 0) && (
              <div className="create-requires">
                <span className="settings-desc">Needs labels</span>
                {requires.map((r) => (
                  <span key={r} className="server-label-chip custom">
                    {r}
                    <button type="button" aria-label={`Remove ${r}`} onClick={() => setRequires(requires.filter((x) => x !== r))}>
                      ×
                    </button>
                  </span>
                ))}
                <input
                  className="server-label-input"
                  list="needs-labels-suggestions"
                  value={reqInput}
                  placeholder="e.g. macos, xcode>=27"
                  aria-label="Needs labels"
                  onChange={(e) => setReqInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || reqInput.trim() === '') return
                    e.preventDefault()
                    const next = [...requires, reqInput.trim().toLowerCase()]
                    if (requirementsProblem(next) === null) {
                      setRequires([...new Set(next)])
                      setReqInput('')
                    }
                  }}
                />
                <datalist id="needs-labels-suggestions">
                  {suggestLabels(
                    [projectWithLabels.homeLabels, ...Object.values(project.workerStatus ?? {}).map((st) => st.labels)],
                    requires
                  ).map((sg) => (
                    <option key={sg} value={sg} />
                  ))}
                </datalist>
                {reqInput.trim() !== '' && requirementsProblem([reqInput.trim()]) && (
                  <span className="settings-desc settings-warn">{requirementsProblem([reqInput.trim()])}</span>
                )}
              </div>
            )}
            {autoBlocked && (
              <p className="settings-warn">
                No server has {requires.join(', ')}.{' '}
                {autoBlockedReasons(choices, project.workers ?? []).join('; ')}
              </p>
            )}
            <div className="create-row">
              <input
                type="text"
                placeholder="branch name"
                value={newBranch}
                onChange={(e) => setNewBranch(e.target.value)}
                list="branch-suggestions"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createNew()
                }}
              />
              <datalist id="branch-suggestions">
                {branches.map((b) => (
                  <option key={b} value={b} />
                ))}
              </datalist>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={baseExisting}
                  onChange={(e) => setBaseExisting(e.target.checked)}
                />
                use existing branch
              </label>
              <button disabled={creating || !newBranch.trim() || autoBlocked} onClick={() => void createNew()}>
                {creating ? 'Creating…' : 'Create'}
              </button>
            </div>
            {workerPicked ? (
              <p className="muted">
                New worktrees are created next to that server&apos;s clone of the repository. New branches are cut
                from origin&apos;s default branch.
              </p>
            ) : hasWorkers && fallback === 'auto' ? (
              <p className="muted">
                {requires.length > 0
                  ? 'Auto picks among the servers with these labels: the fewest running agents, then the lowest load.'
                  : 'Auto picks the server with the fewest running agents, then the lowest load.'}
              </p>
            ) : (
              <p className="muted">
                New worktrees are created next to the repository as{' '}
                <code>
                  {baseName(repo.path)}-&lt;branch&gt;
                </code>
                . New branches are cut from the latest master/main (fetched from origin first).
              </p>
            )}

            <h3>From a pull request</h3>
            {workerPicked && <p className="muted">A pull request&apos;s worktree is always created on {homeName}.</p>}
            {/* Only once the welcome is in: before it, no provider is known yet (as the phone). */}
            {providersKnown && providers.length === 0 ? (
              <p className="muted">No pull request provider is on in this project (Settings → Plugins).</p>
            ) : (
              <div className="create-row">
                <input
                  type="text"
                  placeholder={providers[0]?.hint ?? 'a pull request link'}
                  value={prUrl}
                  onChange={(e) => setPrUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void createFromPr()
                  }}
                />
                <button disabled={addingPr || !pr} onClick={() => void createFromPr()}>
                  {addingPr ? 'Adding…' : 'Add PR'}
                </button>
              </div>
            )}
            <p className="muted">
              Checks out the pull request&apos;s branch into a new worktree and links the PR to it.
            </p>
          </>
        )}
        <div className="modal-footer">
          <button onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}
