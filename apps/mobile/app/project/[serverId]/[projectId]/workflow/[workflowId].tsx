// A workflow (W4b): its name, description, what starts it, Off, ⚠ when it can't run; Run… for a Run by
// hand workflow that can run (the Run sheet), else the line that says why not; then its runs, newest
// first: the snapshot's active ones merged with workflowRun.list, which is asked again when a run starts,
// changes state or ends (runsListKey), with Show more raising the limit. Tapping a run opens it.
// `?worktreeId=` preselects the Run sheet's worktree. The lines are logic/workflows.ts'.
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { router, Stack, useLocalSearchParams } from 'expo-router'
import type { WorkflowRunSummary } from '../../../../../src/shared.ts'
import { RUNS_PAGE, WORKFLOW_GONE, firstProblem, hasMoreRuns, mergeRuns, nextRunsLimit, runBlock, runRow, runsListKey, triggerLine } from '../../../../../src/logic/workflows.ts'
import { workflowRunRoute } from '../../../../../src/logic/routes.ts'
import { errorMessage, useConnectionNotice, useServer, useServerStatus, useTopic } from '../../../../../src/state/hooks.ts'
import { Button } from '../../../../../src/ui/Button.tsx'
import { WorkflowRunSheet } from '../../../../../src/ui/WorkflowRunSheet.tsx'
import { colors, ui } from '../../../../../src/ui/theme.ts'
import { TONE_COLOR } from '../../../../../src/ui/workflowTone.ts'

export default function WorkflowScreen(): React.JSX.Element {
  const { serverId, projectId, workflowId, worktreeId } = useLocalSearchParams<{ serverId: string; projectId: string; workflowId: string; worktreeId?: string }>()
  const server = useServer(serverId)
  const topic = useTopic(serverId, `project:${projectId}`)
  const notice = useConnectionNotice(serverId)
  const connected = useServerStatus(serverId) === 'connected'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const [sheet, setSheet] = useState(false)
  const [limit, setLimit] = useState(RUNS_PAGE)
  // The last reply, with the limit it was asked for: Show more pages on from that, and stays while the next page loads
  const [listed, setListed] = useState<{ runs: WorkflowRunSummary[]; limit: number } | null>(null)
  // Show more after a failed page asks again
  const [attempt, setAttempt] = useState(0)
  const [listError, setListError] = useState<string | null>(null)

  const project = topic.state === 'ready' ? topic.snapshot : null
  const workflow = project?.workflows?.find((w) => w.id === workflowId)
  const listKey = runsListKey(workflowId, workflow?.lastRun, project?.workflowRuns)

  // The runs list: asked again for a larger page, and when a run starts, changes state or ends.
  useEffect(() => {
    if (!server || !connected) return
    let cancelled = false
    server.connection
      .request('workflowRun.list', { projectId, workflowId, limit })
      .then((r) => {
        if (cancelled) return
        setListed({ runs: r.runs, limit })
        setListError(null)
      })
      .catch((err: unknown) => {
        if (!cancelled) setListError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [server, connected, projectId, workflowId, limit, listKey, attempt])

  if (project && !workflow) {
    return (
      <View style={[ui.screen, ui.pad]}>
        <Stack.Screen options={{ title: 'Workflow' }} />
        <Text style={ui.muted}>{WORKFLOW_GONE}</Text>
      </View>
    )
  }

  const problem = workflow ? firstProblem(workflow) : null
  const block = workflow ? runBlock(workflow) : null
  const runs = workflow ? mergeRuns(workflow.id, project?.workflowRuns, listed?.runs ?? []) : []

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.pad}>
      <Stack.Screen options={{ title: workflow?.name ?? 'Workflow' }} />
      {notice ? <Text style={ui.warn}>{notice}</Text> : topic.state === 'error' ? <Text style={ui.error}>{topic.message}</Text> : null}
      {topic.state === 'loading' ? <Text style={ui.muted}>Loading…</Text> : null}
      {workflow ? (
        <View style={{ gap: 6 }}>
          <Text style={ui.title}>{workflow.name}</Text>
          {workflow.description ? <Text style={ui.text}>{workflow.description}</Text> : null}
          <Text style={ui.muted}>
            {triggerLine(workflow)}
            {workflow.enabled ? '' : ' · Off'}
          </Text>
          {problem ? (
            <Text style={ui.warn}>⚠ Can't run: {problem}</Text>
          ) : block ? (
            <Text style={ui.muted}>{block}</Text>
          ) : (
            <View style={ui.row}>
              <Button label="Run…" accessibilityLabel={`Run ${workflow.name}`} disabled={!server || !connected} onPress={() => setSheet(true)} />
            </View>
          )}
        </View>
      ) : null}

      {workflow ? <Text style={ui.heading}>Runs</Text> : null}
      {listError ? <Text style={ui.error}>{listError}</Text> : null}
      {listError && listed === null ? (
        <View style={ui.row}>
          <Button
            ghost
            label="Try again"
            disabled={!connected}
            onPress={() => {
              setListError(null)
              setAttempt((a) => a + 1)
            }}
          />
        </View>
      ) : null}
      {workflow && listed !== null && runs.length === 0 ? <Text style={ui.muted}>Not run yet</Text> : null}
      {runs.map((r) => {
        const row = runRow(r, project, project?.pendingDecisions, now)
        return (
          <Pressable
            key={row.id}
            accessibilityRole="button"
            accessibilityLabel={`${row.status}, ${row.where}, ${row.age}${row.waiting ? ', waiting on you' : ''}`}
            accessibilityHint="Opens the run"
            style={({ pressed }) => [ui.listRow, { alignItems: 'baseline', gap: 8 }, pressed ? { backgroundColor: colors.panel } : null]}
            onPress={() => router.push(workflowRunRoute(serverId, projectId, row.id))}
          >
            <Text style={{ color: TONE_COLOR[row.tone], fontSize: 15, width: 16 }}>{row.mark}</Text>
            <Text style={{ color: TONE_COLOR[row.tone], fontSize: 13 }}>{row.status}</Text>
            <Text style={{ flex: 1, color: colors.text, fontSize: 15 }} numberOfLines={1}>
              {row.where}
            </Text>
            {row.waiting ? <Text style={{ color: colors.attention, fontSize: 13 }}>waiting on you</Text> : null}
            <Text style={{ color: colors.muted, fontSize: 13 }}>{row.age}</Text>
          </Pressable>
        )
      })}
      {listed !== null && hasMoreRuns(listed.runs.length, listed.limit) ? (
        <View style={ui.row}>
          <Button
            ghost
            label={limit > listed.limit && !listError ? 'Loading…' : 'Show more'}
            disabled={!connected || (limit > listed.limit && !listError)}
            onPress={() => {
              setLimit(nextRunsLimit(listed.limit))
              setListError(null)
              setAttempt((a) => a + 1)
            }}
          />
        </View>
      ) : null}

      {sheet && workflow && project ? (
        <WorkflowRunSheet
          serverId={serverId}
          projectId={projectId}
          workflow={workflow}
          project={project}
          askedWorktree={typeof worktreeId === 'string' ? worktreeId : undefined}
          onClose={() => setSheet(false)}
          onStarted={(runId) => {
            setSheet(false)
            router.push(workflowRunRoute(serverId, projectId, runId))
          }}
        />
      ) : null}
    </ScrollView>
  )
}
