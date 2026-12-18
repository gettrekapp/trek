// A workflow run (W4b): its workflow's name, worktree, status, who started it and when, Cancel run
// while it is going; then its steps in order, each with its mark and short result, the Request
// decision it waits on as a card answered right here; tapping a step opens it in a sheet. The run is
// asked for (workflowRun.get) when the screen opens or comes back into view, and again whenever the
// snapshot's summary of it changes (runFollowKey), so it follows a run as it goes. The lines are
// logic/workflows.ts'. Run handling (H3, a server with `workflowRunHandling`): Pause / Resume beside Cancel run and
// the pause line; a ⋯ on the step the run is on (Mark complete, Retry, Fail) and on each live step of a failed or
// cancelled run (Run from here), in an action sheet; set-aside steps greyed and tagged, and who acted by hand. After a
// hand action, the run it answered with is shown at once, and an older copy of the run (a workflowRun.get sent before
// the action, landing after its answer) never replaces it (newerRun), so the old controls don't come back. The hand
// controls are held only while an action is on its way. A Pause or Resume refusal stays until Dismiss or the next send.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { CAPABILITY, completePorts, primaryLines, runBlockedText, stackLines, type StepAsk, type WorkflowRun } from '../../../../../src/shared.ts'
import {
  CANCEL_QUESTION,
  RUN_GONE,
  SET_ASIDE,
  STEP_HINT,
  isRunGone,
  newerRun,
  pauseControl,
  pauseRequest,
  requestWait,
  runFollowKey,
  runHeader,
  savedVersion,
  shownSteps,
  stepMenu,
  stepRequest,
  stepRows,
  stepSheet,
  stepWords,
  type HandRequest
} from '../../../../../src/logic/workflows.ts'
import { sessionRoute, workflowRunRoute } from '../../../../../src/logic/routes.ts'
import { errorMessage, useConnectionNotice, useServer, useServerStatus, useTopic } from '../../../../../src/state/hooks.ts'
import { useServers } from '../../../../../src/state/ServersProvider.tsx'
import { confirmAlert } from '../../../../../src/ui/alerts.ts'
import { Button } from '../../../../../src/ui/Button.tsx'
import { ErrorLine } from '../../../../../src/ui/ErrorLine.tsx'
import { WorkflowDecisionCard } from '../../../../../src/ui/WorkflowDecisionCard.tsx'
import { WorkflowStepActionSheet } from '../../../../../src/ui/WorkflowStepActionSheet.tsx'
import { WorkflowStepSheet } from '../../../../../src/ui/WorkflowStepSheet.tsx'
import { colors, ui } from '../../../../../src/ui/theme.ts'
import { TONE_COLOR } from '../../../../../src/ui/workflowTone.ts'

export default function WorkflowRunScreen(): React.JSX.Element {
  const { serverId, projectId, runId } = useLocalSearchParams<{ serverId: string; projectId: string; runId: string }>()
  const server = useServer(serverId)
  // The registry's connection at the time of a request: the phone replaces its connections after a while in the background.
  // Held in a ref: the provider hands a new `get` on each of its renders, which must not ask for the run again.
  const { get: currentServer } = useServers()
  const getServer = useRef(currentServer)
  getServer.current = currentServer
  const topic = useTopic(serverId, `project:${projectId}`)
  const notice = useConnectionNotice(serverId)
  const connected = useServerStatus(serverId) === 'connected'
  // The ages ("4 min ago") move on while the screen is open.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const [fetched, setFetched] = useState<WorkflowRun | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  // workflowRun.get answered NOT_FOUND: the run was deleted
  const [gone, setGone] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [allSteps, setAllSteps] = useState(false)
  const [open, setOpen] = useState<number | null>(null)
  /** Run handling: the step whose action sheet is open (its index) */
  const [menuStep, setMenuStep] = useState<number | null>(null)
  /** A hand action on its way (Pause, Resume, a step's) */
  const [handSending, setHandSending] = useState<HandRequest['what'] | null>(null)
  /** Pause's or Resume's refusal */
  const [pauseError, setPauseError] = useState<string | null>(null)
  // One hand action at a time, also for two taps before the buttons are drawn disabled
  const handBusy = useRef(false)
  // Coming back into view asks again (a run moves on while another screen is on top); the first focus
  // is the screen opening, which the load below already covers.
  const [focus, setFocus] = useState(0)
  const focusedOnce = useRef(false)
  useFocusEffect(
    useCallback(() => {
      if (!focusedOnce.current) {
        focusedOnce.current = true
        return
      }
      setFocus((n) => n + 1)
    }, [])
  )
  // Try again after a failed first load asks again.
  const [attempt, setAttempt] = useState(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // Only the newest workflowRun.get's reply is taken: an older one (the follow, a focus, the fetch
  // after Cancel run) that comes back later would show an older state of the run.
  const asked = useRef(0)
  // Cancel run's confirm and request: one at a time, also for two taps before the button is drawn disabled.
  const cancelBusy = useRef(false)

  const project = topic.state === 'ready' ? topic.snapshot : null
  const followKey = runFollowKey(runId, project?.workflowRuns)
  // A Promote waiting for the main checkout: what blocks it there (uncommitted changes, another branch), live from the summaries
  const blocked = runBlockedText(runId, project?.workflowRuns)
  // A reply for another run (the route's params changed) is not this one.
  const run = fetched && fetched.id === runId ? fetched : null

  const fetchRun = useCallback(async (): Promise<void> => {
    const n = ++asked.current
    try {
      const s = getServer.current(serverId)
      if (!s) throw new Error('Not connected')
      const r = await s.connection.request('workflowRun.get', { projectId, runId })
      if (!mounted.current || n !== asked.current) return
      // A reply that left before a hand action's answer and lands after it is older: it doesn't replace the answer
      setFetched((shown) => newerRun(shown, r.run))
      setGone(false)
      setLoadError(null)
      // A fresh state of the run: an earlier Cancel run refusal no longer applies (a Pause or Resume refusal stays until
      // Dismiss or the next send, as the desktop's)
      setCancelError(null)
    } catch (err) {
      if (!mounted.current || n !== asked.current) return
      if (isRunGone(err)) {
        setGone(true)
        setFetched(null)
        setLoadError(null)
        setOpen(null)
      } else setLoadError(errorMessage(err))
    }
  }, [serverId, projectId, runId])

  useEffect(() => {
    if (!server || !connected) return
    void fetchRun()
  }, [server, connected, fetchRun, followKey, focus, attempt])

  const cancel = async (): Promise<void> => {
    if (cancelBusy.current) return
    cancelBusy.current = true
    try {
      if (!(await confirmAlert(CANCEL_QUESTION.title, CANCEL_QUESTION.message, CANCEL_QUESTION.confirm, true))) return
      if (!mounted.current) return
      setCancelling(true)
      setCancelError(null)
      setPauseError(null)
      const s = getServer.current(serverId)
      if (!s) throw new Error('Not connected')
      await s.connection.request('workflowRun.cancel', { projectId, runId })
      await fetchRun()
    } catch (err) {
      if (mounted.current) setCancelError(errorMessage(err))
    } finally {
      cancelBusy.current = false
      if (mounted.current) setCancelling(false)
    }
  }

  // Held while the server reconnects (no welcome yet), so the card doesn't flash "Answer this on the desktop".
  const canAnswerRef = useRef(false)
  const welcome = server?.connection.welcome
  if (welcome) canAnswerRef.current = welcome.capabilities.includes(CAPABILITY.workflowRequest)
  const canAnswer = canAnswerRef.current

  // Run handling: the server pauses runs and takes a step's hand actions. Held while it reconnects, as canAnswer
  const canHandleRef = useRef(false)
  if (welcome) canHandleRef.current = welcome.capabilities.includes(CAPABILITY.workflowRunHandling)
  const canHandle = canHandleRef.current

  /** The hand controls are held while an action is on its way. Its answer is shown at once (newerRun keeps it over an older copy) */
  const handHeld = handSending !== null
  const pauseSending = handSending === 'pause' || handSending === 'resume'

  /** Sends a hand action and shows the run it answers with; resolves to null once taken, else the refusal's words */
  const sendHand = async (req: HandRequest): Promise<string | null> => {
    if (handBusy.current) return 'Another action is on its way'
    handBusy.current = true
    setHandSending(req.what)
    try {
      const s = getServer.current(serverId)
      if (!s) throw new Error('Not connected')
      const { run: answer } = await s.connection.request(req.method, req.params)
      if (!mounted.current) return null
      // The run as the action left it, at once; a workflowRun.get sent before it and landing later doesn't replace it
      setFetched((shown) => newerRun(shown, answer))
      return null
    } catch (err) {
      return errorMessage(err)
    } finally {
      handBusy.current = false
      if (mounted.current) setHandSending(null)
    }
  }

  const togglePause = async (action: 'pause' | 'resume'): Promise<void> => {
    setPauseError(null)
    setCancelError(null)
    const refusal = await sendHand(pauseRequest(action, projectId, runId))
    if (refusal !== null && mounted.current) setPauseError(refusal)
  }

  const menuItems = run && canHandle && menuStep !== null ? stepMenu(run, menuStep) : []
  // The run moved on and the step offers nothing (another client acted, or the step ended): the sheet goes
  useEffect(() => {
    if (menuStep !== null && run && menuItems.length === 0) setMenuStep(null)
  }, [menuStep, run, menuItems.length])
  const pause = run ? pauseControl(run, canHandle, pauseSending) : null

  const header = run ? runHeader(run, project, now) : null
  const wait = run ? requestWait(run) : null
  const rows = run ? stepRows(run) : []
  const shown = shownSteps(rows, allSteps)
  const sheet = run && open !== null ? stepSheet(run, open) : null

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.pad}>
      <Stack.Screen options={{ title: header?.title ?? 'Run' }} />
      {notice ? <Text style={ui.warn}>{notice}</Text> : null}
      {gone ? <Text style={ui.muted}>{RUN_GONE}</Text> : null}
      <ErrorLine text={loadError} />
      {loadError && !run && !gone ? (
        <View style={ui.row}>
          <Button
            ghost
            label="Try again"
            disabled={!connected}
            onPress={() => {
              setLoadError(null)
              setAttempt((a) => a + 1)
            }}
          />
        </View>
      ) : null}
      {!run && !loadError && !gone ? <Text style={ui.muted}>Loading…</Text> : null}
      {header ? (
        <View style={{ gap: 4 }}>
          {header.where ? <Text style={ui.text}>{header.where}</Text> : null}
          <Text style={{ color: TONE_COLOR[header.tone], fontSize: 14 }} accessibilityLabel={header.status}>
            {header.mark} {header.status}
          </Text>
          <Text style={ui.muted}>{header.line}</Text>
          {header.paused ? <Text style={ui.warn}>{header.paused}</Text> : null}
          {header.parent ? <Button ghost label={header.parent.label} onPress={() => router.push(workflowRunRoute(serverId, projectId, header.parent!.runId))} /> : null}
          {run?.error ? (
            <Text style={ui.error} selectable>
              {run.error}
            </Text>
          ) : null}
          {run
            ? primaryLines(run).map((text) => (
                <Text key={text} style={ui.muted}>
                  {text}
                </Text>
              ))
            : null}
          {blocked ? (
            <Text style={ui.warn} accessibilityRole="alert">
              {blocked}
            </Text>
          ) : null}
          {run
            ? stackLines(run).map((text) => (
                <Text key={text} style={ui.muted}>
                  {text}
                </Text>
              ))
            : null}
          {run?.notes?.map((text, i) => (
            <Text key={i} style={ui.muted} selectable>
              {text}
            </Text>
          ))}
          {header.cancellable || pause ? (
            <View style={ui.row}>
              {pause ? <Button ghost label={pause.label} disabled={handHeld || !connected} onPress={() => void togglePause(pause.action)} /> : null}
              {header.cancellable ? (
                <Button ghost danger label={cancelling ? 'Cancelling…' : 'Cancel run'} disabled={cancelling || !connected} onPress={() => void cancel()} />
              ) : null}
            </View>
          ) : null}
          <ErrorLine text={header.cancellable ? cancelError : null} />
          {pause && pauseError ? (
            <View style={{ gap: 4 }}>
              <ErrorLine text={pauseError} />
              <View style={ui.row}>
                <Button ghost label="Dismiss" accessibilityLabel="Dismiss the refusal" onPress={() => setPauseError(null)} />
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {run ? <Text style={ui.heading}>Steps</Text> : null}
      {run && run.steps.length === 0 ? <Text style={ui.muted}>No steps yet</Text> : null}
      {shown.earlier > 0 ? (
        <View style={ui.row}>
          <Button ghost label={`Show earlier steps (${shown.earlier})`} onPress={() => setAllSteps(true)} />
        </View>
      ) : null}
      {shown.rows.map((row) => {
        const status = run ? stepWords(run.steps[row.index].status) : ''
        return (
          <View key={row.index} style={{ gap: 8 }}>
            <View style={[{ flexDirection: 'row', alignItems: 'center' }, row.setAside ? { opacity: 0.55 } : null]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${row.label}, ${status}${row.result ? `, ${row.result}` : ''}${row.setAside ? `, ${SET_ASIDE.toLowerCase()}` : ''}${row.manual ? `, ${row.manual}` : ''}`}
                accessibilityHint="Opens the step"
                style={({ pressed }) => [ui.listRow, { flex: 1, alignItems: 'baseline', gap: 8, paddingHorizontal: 4 }, pressed ? { backgroundColor: colors.panel } : null]}
                onPress={() => setOpen(row.index)}
              >
                <Text style={{ color: TONE_COLOR[row.tone], fontSize: 15, width: 16 }}>{row.mark}</Text>
                <Text style={{ flex: 1, color: colors.text, fontSize: 15 }}>{row.label}</Text>
                {row.setAside ? <Text style={{ color: colors.muted, fontSize: 12 }}>{SET_ASIDE}</Text> : null}
                {row.result ? (
                  <Text style={{ color: colors.muted, fontSize: 13 }} numberOfLines={1}>
                    {row.result}
                  </Text>
                ) : null}
              </Pressable>
              {canHandle && row.menu ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Actions for ${row.label}`}
                  accessibilityState={{ disabled: handHeld || !connected }}
                  disabled={handHeld || !connected}
                  onPress={() => setMenuStep(row.index)}
                  style={{ paddingHorizontal: 14, paddingVertical: 10, opacity: handHeld || !connected ? 0.4 : 1 }}
                >
                  <Text style={{ color: colors.muted, fontSize: 18, lineHeight: 20 }}>⋯</Text>
                </Pressable>
              ) : null}
            </View>
            {row.manual ? <Text style={[ui.muted, { paddingLeft: 28 }]}>{row.manual}</Text> : null}
            {wait && wait.step === row.index ? (
              <WorkflowDecisionCard
                key={`${runId}:${wait.step}`}
                serverId={serverId}
                projectId={projectId}
                runId={runId}
                nodeId={wait.nodeId}
                step={wait.step}
                question={wait.question}
                options={wait.options}
                canAnswer={canAnswer}
              />
            ) : null}
          </View>
        )
      })}

      {run && run.steps.length > 0 ? <Text style={ui.muted}>{STEP_HINT}</Text> : null}

      {sheet ? (
        <WorkflowStepSheet
          sheet={sheet}
          onClose={() => setOpen(null)}
          onOpenSession={(sessionId) => {
            setOpen(null)
            router.push(sessionRoute(serverId, projectId, sessionId))
          }}
          onOpenRun={(runId) => {
            setOpen(null)
            router.push(workflowRunRoute(serverId, projectId, runId))
          }}
        />
      ) : null}
      {run && menuStep !== null && menuItems.length > 0 ? (
        <WorkflowStepActionSheet
          key={`${runId}:${menuStep}`}
          label={rows[menuStep]?.label ?? ''}
          items={menuItems}
          ports={completePorts(run, menuStep)}
          version={savedVersion(project?.workflows, run)}
          disabled={handHeld || !connected}
          onSend={(what: StepAsk, port?: string) => sendHand(stepRequest(what, projectId, runId, menuStep, port))}
          onClose={() => setMenuStep(null)}
        />
      ) : null}
    </ScrollView>
  )
}
