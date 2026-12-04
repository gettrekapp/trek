// A workflow's Request decision as a card (W4b): the Workflows list's "Waiting on you" cards and the run
// view's waiting step. Its question, one button per option (the first in the accent style), and Open run
// where the screen offers it. One answer at a time: the buttons are off while it is sent, and stay off
// once it was taken (the card leaves when the snapshot drops the decision). A refusal ("Someone already
// answered this") shows on the card. On a server without `workflowRequest` the buttons are a line instead.
import { useEffect, useRef, useState } from 'react'
import { Text, View } from 'react-native'
import type { RequestOption } from '../shared.ts'
import { ANSWER_ON_DESKTOP, answerRefusal } from '../logic/workflows.ts'
import { useServers } from '../state/ServersProvider.tsx'
import { Button } from './Button.tsx'
import { ErrorLine } from './ErrorLine.tsx'
import { colors, ui } from './theme.ts'

export interface WorkflowDecisionCardProps {
  serverId: string
  projectId: string
  runId: string
  nodeId: string
  step: number
  question: string
  options: readonly RequestOption[]
  /** The workflow's name (the list's card); none in the run view, which is the run */
  title?: string
  /** "<branch> · <age>" */
  line?: string
  /** The server takes an answer from the phone (`workflowRequest`) */
  canAnswer: boolean
  onOpenRun?: () => void
}

export function WorkflowDecisionCard({ serverId, projectId, runId, nodeId, step, question, options, title, line, canAnswer, onOpenRun }: WorkflowDecisionCardProps): React.JSX.Element {
  // The registry's connection at the time of the request: the phone replaces its connections after a while in the background.
  const { get: currentServer } = useServers()
  const [sending, setSending] = useState<string | null>(null)
  const [answered, setAnswered] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // One answer at a time, also for two taps before the buttons are drawn disabled; it stays set once
  // an answer was taken, and is only let go after a refusal.
  const busy = useRef(false)
  // A card reused for another decision (a later visit to the same node) starts fresh; a reply for the
  // decision it showed before is then ignored.
  const decision = `${runId}\0${step}\0${nodeId}`
  const current = useRef(decision)
  current.current = decision
  useEffect(() => {
    busy.current = false
    setSending(null)
    setAnswered(false)
    setError(null)
  }, [runId, step, nodeId])
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const answer = async (key: string): Promise<void> => {
    if (busy.current || answered) return
    busy.current = true
    const asked = current.current
    setSending(key)
    setError(null)
    try {
      const server = currentServer(serverId)
      if (!server) throw new Error('Not connected')
      await server.connection.request('workflowRun.answer', { projectId, runId, nodeId, step, key })
      if (mounted.current && current.current === asked) setAnswered(true)
    } catch (err) {
      if (current.current !== asked) return
      busy.current = false
      if (mounted.current) setError(answerRefusal(err))
    } finally {
      if (mounted.current && current.current === asked) setSending(null)
    }
  }

  return (
    <View style={[ui.card, { gap: 8, borderColor: colors.attention, borderWidth: 1 }]}>
      {title ? <Text style={ui.title}>{title}</Text> : null}
      {line ? <Text style={ui.muted}>{line}</Text> : null}
      <Text style={ui.text} selectable>
        {question}
      </Text>
      {canAnswer ? (
        <View style={[ui.row, { flexWrap: 'wrap' }]}>
          {options.map((o, i) => (
            <Button
              key={o.key}
              ghost={i > 0}
              label={sending === o.key ? 'Sending…' : o.label}
              accessibilityLabel={`Answer: ${o.label}`}
              disabled={sending !== null || answered}
              onPress={() => void answer(o.key)}
            />
          ))}
        </View>
      ) : (
        <Text style={ui.muted}>{ANSWER_ON_DESKTOP}</Text>
      )}
      <ErrorLine text={error} />
      {onOpenRun ? (
        <View style={ui.row}>
          <Button ghost label="Open run" accessibilityLabel={title ? `Open ${title}'s run` : 'Open run'} onPress={onOpenRun} />
        </View>
      ) : null}
    </View>
  )
}
