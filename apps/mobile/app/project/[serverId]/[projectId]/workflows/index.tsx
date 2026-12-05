// A project's workflows (W4b): on top, one "Waiting on you" card per Request decision waiting for an
// answer (newest first), answered right there; then one card per workflow in the desktop's order: its
// name, what starts it, Off, ⚠ when it can't run, and its last run. Tapping one opens it. Building and
// editing workflows is the desktop's. The lines are logic/workflows.ts'.
import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, Text } from 'react-native'
import { router, Stack, useLocalSearchParams } from 'expo-router'
import { CAPABILITY } from '../../../../../src/shared.ts'
import { NO_WORKFLOWS, sortWorkflows, waitingCards, workflowCard } from '../../../../../src/logic/workflows.ts'
import { workflowRoute, workflowRunRoute } from '../../../../../src/logic/routes.ts'
import { useConnectionNotice, useServer, useTopic } from '../../../../../src/state/hooks.ts'
import { WorkflowDecisionCard } from '../../../../../src/ui/WorkflowDecisionCard.tsx'
import { TONE_COLOR } from '../../../../../src/ui/workflowTone.ts'
import { ui } from '../../../../../src/ui/theme.ts'

export default function WorkflowsScreen(): React.JSX.Element {
  const { serverId, projectId } = useLocalSearchParams<{ serverId: string; projectId: string }>()
  const server = useServer(serverId)
  const topic = useTopic(serverId, `project:${projectId}`)
  const notice = useConnectionNotice(serverId)
  // The ages ("2 h ago") move on while the screen is open.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  const project = topic.state === 'ready' ? topic.snapshot : null
  // Held while the server reconnects (no welcome yet), as the project screen holds its capabilities,
  // so the cards don't flash "Answer this on the desktop".
  const canAnswerRef = useRef(false)
  const welcome = server?.connection.welcome
  if (welcome) canAnswerRef.current = welcome.capabilities.includes(CAPABILITY.workflowRequest)
  const canAnswer = canAnswerRef.current
  const cards = waitingCards(project?.pendingDecisions, project, now)
  const workflows = sortWorkflows(project?.workflows)

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.pad}>
      <Stack.Screen options={{ title: 'Workflows' }} />
      {notice ? <Text style={ui.warn}>{notice}</Text> : topic.state === 'error' ? <Text style={ui.error}>{topic.message}</Text> : null}
      {topic.state === 'loading' ? <Text style={ui.muted}>Loading…</Text> : null}

      {cards.length > 0 ? <Text style={ui.heading}>Waiting on you</Text> : null}
      {cards.map((c) => (
        <WorkflowDecisionCard
          key={c.key}
          serverId={serverId}
          projectId={projectId}
          runId={c.runId}
          nodeId={c.nodeId}
          step={c.step}
          question={c.question}
          options={c.options}
          title={c.workflowName}
          line={c.line}
          canAnswer={canAnswer}
          onOpenRun={() => router.push(workflowRunRoute(serverId, projectId, c.runId))}
        />
      ))}

      {cards.length > 0 && workflows.length > 0 ? <Text style={ui.heading}>Workflows</Text> : null}
      {project && workflows.length === 0 ? <Text style={ui.muted}>{NO_WORKFLOWS}</Text> : null}
      {workflows.map((w) => {
        const card = workflowCard(w, project?.workflowRuns, now)
        return (
          <Pressable
            key={card.id}
            accessibilityRole="button"
            accessibilityLabel={[card.name, `${card.trigger}${card.off ? ', Off' : ''}`, card.problem, card.last].filter(Boolean).join(', ')}
            accessibilityHint="Opens the workflow"
            style={({ pressed }) => [ui.card, pressed ? { opacity: 0.7 } : null]}
            onPress={() => router.push(workflowRoute(serverId, projectId, card.id))}
          >
            <Text style={ui.title}>{card.name}</Text>
            <Text style={ui.muted}>
              {card.trigger}
              {card.off ? ' · Off' : ''}
            </Text>
            {card.problem ? <Text style={ui.warn}>⚠ {card.problem}</Text> : null}
            <Text style={[ui.text, { color: TONE_COLOR[card.lastTone] }]}>{card.last}</Text>
          </Pressable>
        )
      })}
    </ScrollView>
  )
}
