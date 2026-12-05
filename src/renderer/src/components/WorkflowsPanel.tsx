import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Workflow } from '../../../shared/model/workflows'
import { useAppStore } from '../store'
import { getBackend } from '../backend'
import { nextSettingsTab, type SettingsTab } from '../settingsTabs'
import { deletedHere, workflowSaves } from '../workflowSaves'
import {
  ENABLE_BLOCKED,
  RUN_MARK_WORDS,
  activeRunsOf,
  deleteErrorText,
  duplicateDraft,
  isInvalid,
  listRowState,
  newWorkflowDraft,
  nextRunText,
  pickSelection,
  runBlocked,
  saveErrorText,
  saveNotice,
  sortWorkflows,
  triggerProblemText,
  triggerSummary,
  withSettings
} from '../workflows'
import { localTimeZone } from '../workflowGraph'
import { useListDetail } from './useListDetail'
import { useWorkflowRefs } from './useWorkflowRefs'
import { WorkflowEditorTab } from './WorkflowEditorTab'
import { WorkflowMark, WorkflowRunsTab } from './WorkflowRunsTab'
import { WorkflowSettingsTab } from './WorkflowSettingsTab'
import { WorkflowRunDialog } from './WorkflowRunDialog'

interface Props {
  visible: boolean
}

type DetailTab = 'editor' | 'runs' | 'settings'

const NONE: Workflow[] = []
const DETAIL_TABS: readonly SettingsTab[] = [
  { id: 'editor', label: 'Editor' },
  { id: 'runs', label: 'Runs' },
  { id: 'settings', label: 'Settings' }
]
const ABOUT =
  'A workflow is a set of steps the server runs one after another on a worktree: run commands, start agents, set the worktree’s tag or note, and branch on what happened.'
const tabDomId = (tab: string): string => `workflow-tab-${tab}`

/**
 * The project's workflows: a list (a run mark, its trigger and state, ⚠ when it has errors, a switch)
 * and the selected one beside it, with Run, Duplicate and Delete, and three tabs: Editor (its steps,
 * read-only until the canvas), Runs and Settings. Saves of an existing workflow go through the
 * window's save queue (workflowSaves); New and Duplicate create one, which the queue can't (it
 * builds each draft from the stored workflow), so they call the backend's save directly.
 */
export function WorkflowsPanel({ visible }: Props): React.JSX.Element {
  const workflows = useAppStore((s) => s.project?.workflows ?? NONE)
  const active = useAppStore((s) => s.project?.workflowRuns)
  // The project's quick buttons, session types and tags: a step naming one it lacks is a problem, as a save says (W6a)
  const refs = useWorkflowRefs()
  const offline = useAppStore((s) => s.serverOffline)
  const chosen = useAppStore((s) => s.workflowChosen)
  const setChosen = useAppStore((s) => s.setWorkflowChosen)
  // A run already chosen when the page mounts (a notification's click in a window still loading:
  // showWorkflow ran before this mounted, so the `shown` effect below never sees it): its Runs tab.
  const [tab, setTab] = useState<DetailTab>(() => (useAppStore.getState().workflowRunChosen ? 'runs' : 'editor'))
  const [error, setError] = useState<string | null>(null)
  /** Not an error: the switch's save left it off, or the workflow the page was on is gone */
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** The workflow whose Run dialog is open */
  const [running, setRunning] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const loaded = useAppStore((s) => s.project !== null)
  const rows = sortWorkflows(workflows)
  const { selected, missing, notice: missingNotice } = pickSelection(rows, chosen, deletedHere)
  // The selection is pinned to a workflow: with nothing chosen it is the first row, which a rename
  // could move away from mid-typing. A chosen workflow that is gone (deleted elsewhere, a stale id)
  // says so, and the page goes on with the first row, its open run forgotten.
  useEffect(() => {
    if (!loaded) return
    if (missing) {
      if (missingNotice) setNotice(missingNotice)
      useAppStore.getState().setWorkflowRunChosen(null)
      setChosen(selected?.id ?? null)
      return
    }
    if (selected && chosen !== selected.id) setChosen(selected.id)
  }, [loaded, missing, missingNotice, selected?.id, chosen, setChosen])
  const pane = useListDetail({ hasSelection: selected !== undefined, scroller: '.workflows-panel', selectedRow: '.ld-row.selected .ld-row-main' })
  // Shown from elsewhere (the Run dialog, a History chip, a worktree's menu): a narrow page shows the
  // detail, and a run asked for opens the Runs tab.
  const shown = useAppStore((s) => s.workflowShown)
  const handledShown = useRef(shown)
  useEffect(() => {
    if (shown === handledShown.current) return
    handledShown.current = shown
    if (useAppStore.getState().workflowRunChosen) setTab('runs')
    pane.open()
  })
  // …and a narrow page shows its detail, as a showWorkflow after mount would.
  useEffect(() => {
    if (useAppStore.getState().workflowRunChosen) pane.open()
    // Once, on mount: later ones come through `shown` above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Another workflow selected: no delete question carries over to it.
  const selectedId = selected?.id
  useEffect(() => setConfirmDelete(false), [selectedId])
  // The delete question opens on Keep, and Keep puts the focus back on Delete…
  const keepButton = useRef<HTMLButtonElement>(null)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const focusNext = useRef<'keep' | 'delete' | null>(null)
  useLayoutEffect(() => {
    const target = focusNext.current
    focusNext.current = null
    if (target === 'keep') keepButton.current?.focus()
    else if (target === 'delete') deleteButton.current?.focus()
  }, [confirmDelete])
  const askDelete = (open: boolean): void => {
    focusNext.current = open ? 'keep' : 'delete'
    setConfirmDelete(open)
  }

  const act = async (fn: () => Promise<void>, explain?: (err: unknown) => string | undefined): Promise<void> => {
    setError(null)
    setNotice(null)
    setBusy(true)
    const backend = getBackend()
    try {
      await fn()
    } catch (err) {
      setError(explain?.(err) ?? backend.errors.inline(err))
    } finally {
      setBusy(false)
    }
  }
  /** The user picks a workflow: its Runs tab starts on the list, not on a run of the one before */
  const choose = (id: string): void => {
    setNotice(null)
    // The row already shown keeps its open run
    if (id !== selected?.id) useAppStore.getState().setWorkflowRunChosen(null)
    setChosen(id)
    pane.open()
  }
  const create = (): Promise<void> =>
    act(async () => {
      const { id } = await getBackend().workflows.save(newWorkflowDraft())
      choose(id)
      setTab('settings')
    }, saveErrorText)
  const duplicate = (w: Workflow): Promise<void> =>
    act(async () => {
      const { id } = await getBackend().workflows.save(duplicateDraft(w, workflows.map((x) => x.name)))
      choose(id)
    }, saveErrorText)
  const remove = (w: Workflow): Promise<void> =>
    act(async () => {
      // Before the list drops it: its Settings tab's pending edit goes quietly, and no "isn't here" notice
      deletedHere.add(w.id)
      try {
        await getBackend().workflows.remove(w.id)
      } catch (err) {
        deletedHere.delete(w.id)
        throw err
      }
      setConfirmDelete(false)
      if (useAppStore.getState().workflowChosen === w.id) setChosen(null)
      useAppStore.getState().setWorkflowRunChosen(null)
      pane.back()
    }, deleteErrorText)
  // The switch: through the save queue, on the newest stored workflow, not this render's copy.
  const toggle = (w: Workflow, enabled: boolean): Promise<void> =>
    act(async () => {
      const patch = { enabled }
      const done = await workflowSaves.enqueue(w.id, (latest) => withSettings(latest, patch))
      if (!done.sent) return
      setNotice(saveNotice(done.from, patch, done.result.problems))
    }, saveErrorText)

  const onTabKey = (e: React.KeyboardEvent): void => {
    const next = nextSettingsTab(DETAIL_TABS, tab, e.key)
    if (!next) return
    e.preventDefault()
    setTab(next as DetailTab)
    document.getElementById(tabDomId(next))?.focus()
  }

  const runningWorkflow = running ? workflows.find((w) => w.id === running) : undefined
  // Its workflow went (deleted elsewhere): the Run dialog closes, and does not come back with it
  useEffect(() => {
    if (running && !runningWorkflow) setRunning(null)
  }, [running, runningWorkflow])
  const empty = workflows.length === 0

  return (
    <div className="workflows-panel list-detail-host" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="workflows-header">
        <h2>Workflows</h2>
        {!empty && (
          <span className="muted" title={ABOUT}>
            {workflows.length} workflow{workflows.length === 1 ? '' : 's'}
          </span>
        )}
        {!empty && (
          <button className="primary primary-action" disabled={offline || busy} onClick={() => void create()}>
            + New workflow
          </button>
        )}
      </div>
      {offline && <div className="workflows-offline muted">Not connected. Runs go on on the server.</div>}
      {notice && (
        <div className="workflow-notice" role="status">
          {notice}
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {empty ? (
        <div className="workflows-empty">
          <strong>Build a process the server runs for you</strong>
          <span className="muted">{ABOUT}</span>
          <button className="primary primary-action" disabled={offline || busy} onClick={() => void create()}>
            + New workflow
          </button>
        </div>
      ) : (
        <div className={`list-detail workflows-body${pane.showDetail ? ' detail-open' : ''}`} ref={pane.root}>
          <nav className="list-detail-list workflows-list" aria-label="Workflows">
            {rows.map((w) => {
              const state = listRowState(w, active, refs)
              const isSelected = w.id === selected?.id
              const blocked = state.invalid && !w.enabled
              return (
                <div key={w.id} className={`ld-row workflow-row${isSelected ? ' selected' : ''}${w.enabled ? '' : ' dim'}`} data-workflow={w.id}>
                  <button type="button" className="ld-row-main" aria-current={isSelected ? 'true' : undefined} onClick={() => choose(w.id)}>
                    <WorkflowMark status={state.mark} label={RUN_MARK_WORDS[state.mark]} />
                    <span className="ld-row-text">
                      <span className="ld-row-name">
                        {w.name}
                        {state.invalid && (
                          <span className="workflow-invalid" role="img" aria-label="Has problems" title="Has problems: open it to see them">
                            ⚠
                          </span>
                        )}
                      </span>
                      <span className="ld-row-line" title={state.line}>
                        {state.line}
                      </span>
                    </span>
                  </button>
                  {/* A disabled input shows no title of its own: its wrapper carries why. */}
                  <span title={blocked ? ENABLE_BLOCKED : undefined}>
                    <input
                      type="checkbox"
                      role="switch"
                      className="plugin-switch"
                      aria-label={`${w.name} enabled`}
                      checked={w.enabled}
                      disabled={offline || busy || blocked}
                      onChange={(e) => void toggle(w, e.target.checked)}
                    />
                  </span>
                  <span className="list-detail-chevron" aria-hidden="true">
                    ›
                  </span>
                </div>
              )
            })}
            <p className="muted workflows-how">{ABOUT}</p>
          </nav>
          <section className="list-detail-detail workflow-detail" aria-label={selected?.name}>
            {selected && (
              <>
                <button type="button" className="list-detail-back" ref={pane.backButton} onClick={pane.back}>
                  ‹ Workflows
                </button>
                <div className="automation-detail-head">
                  <div className="automation-detail-title">
                    <h3>{selected.name}</h3>
                    <span className="muted">
                      {triggerSummary(selected)} · version {selected.version}
                      {selected.description ? ` · ${selected.description}` : ''}
                    </span>
                    {nextRunText(selected) && <span className="muted workflow-next-run">{nextRunText(selected)}</span>}
                    {selected.lastTriggerProblem && (
                      <span className="muted workflow-trigger-problem" title={selected.lastTriggerProblem.text}>
                        {triggerProblemText(selected.lastTriggerProblem, localTimeZone())}
                      </span>
                    )}
                  </div>
                  <span className="automation-actions">
                    <button disabled={offline || runBlocked(selected) !== null} title={runBlocked(selected) ?? undefined} onClick={() => setRunning(selected.id)}>
                      Run…
                    </button>
                    <button disabled={offline || busy} onClick={() => void duplicate(selected)}>
                      Duplicate
                    </button>
                    {confirmDelete ? (
                      <>
                        <span className="workflow-confirm">Delete “{selected.name}” and its runs?</span>
                        <button className="danger-button" disabled={offline || busy} onClick={() => void remove(selected)}>
                          Delete
                        </button>
                        <button ref={keepButton} onClick={() => askDelete(false)}>
                          Keep
                        </button>
                      </>
                    ) : (
                      <button
                        ref={deleteButton}
                        className="danger-button"
                        disabled={offline || busy}
                        title={activeRunsOf(selected.id, active).length > 0 ? 'A run of it is still going: cancel the run first' : undefined}
                        onClick={() => askDelete(true)}
                      >
                        Delete…
                      </button>
                    )}
                  </span>
                </div>
                <div className="settings-tabs workflow-tabs" role="tablist" aria-label="Workflow" onKeyDown={onTabKey}>
                  {DETAIL_TABS.map((t) => (
                    <button
                      key={t.id}
                      id={tabDomId(t.id)}
                      role="tab"
                      aria-selected={t.id === tab}
                      aria-controls="workflow-tabpanel"
                      tabIndex={t.id === tab ? 0 : -1}
                      className={`settings-tab ${t.id === tab ? 'active' : ''}`}
                      onClick={() => setTab(t.id as DetailTab)}
                    >
                      {t.label}
                      {t.id === 'editor' && isInvalid(selected, refs) ? ' ⚠' : ''}
                    </button>
                  ))}
                </div>
                <div id="workflow-tabpanel" role="tabpanel" aria-labelledby={tabDomId(tab)} className="workflow-tabpanel">
                  {tab === 'editor' && <WorkflowEditorTab key={selected.id} workflow={selected} offline={offline} visible={visible} />}
                  {tab === 'runs' && <WorkflowRunsTab key={selected.id} workflow={selected} offline={offline} visible={visible} />}
                  {tab === 'settings' && <WorkflowSettingsTab key={selected.id} workflow={selected} offline={offline} />}
                </div>
              </>
            )}
          </section>
        </div>
      )}
      {runningWorkflow && <WorkflowRunDialog workflow={runningWorkflow} onClose={() => setRunning(null)} />}
    </div>
  )
}
