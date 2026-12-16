// A run step's hand actions in a sheet (run handling, H3). On the step an active run is on: Mark complete (asking which
// way out when it has several), Retry step and Fail step. On a live record of a failed or cancelled run: Run from here.
// Retry, Fail and Run from here ask first, in the sheet, in the desktop's words (stepAskText). The sheet uses no Alert:
// an Alert over a sheet is fragile, and Android's shows at most three buttons. One send at a time; a refusal stays in the
// sheet. The sheet closes once the action is taken. The run screen closes it when the run moves on and the step offers
// nothing, and a question whose action is no longer offered goes.
import { useEffect, useRef, useState } from 'react'
import { Modal, Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { STEP_ASK_WORDS, stepAskText, type StepAsk } from '../shared.ts'
import type { StepMenuItem } from '../logic/workflows.ts'
import { Button } from './Button.tsx'
import { ErrorLine } from './ErrorLine.tsx'
import { colors, ui } from './theme.ts'

export interface WorkflowStepActionSheetProps {
  /** The step's label ("Request decision · pass 2") */
  label: string
  /** What the step offers now (stepMenu) */
  items: readonly StepMenuItem[]
  /** Mark complete's ways out, by label (completePorts) */
  ports: readonly { port: string; label: string }[]
  /** The workflow's saved version, for Run from here's question */
  version: number
  /** The run screen holds its controls (another hand action on its way, or the run not caught up), or it is offline */
  disabled: boolean
  /** Sends the action: null once taken, else the refusal's words */
  onSend: (what: StepAsk, port?: string) => Promise<string | null>
  onClose: () => void
}

export function WorkflowStepActionSheet({ label, items, ports, version, disabled, onSend, onClose }: WorkflowStepActionSheetProps): React.JSX.Element {
  const insets = useSafeAreaInsets()
  const [asked, setAsked] = useState<StepAsk | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // One send at a time, also for two taps before the buttons are drawn disabled
  const busy = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // A question whose action the step no longer offers (the run moved on) goes
  const asking = asked !== null && items.some((i) => i.what === asked) ? asked : null
  const send = async (what: StepAsk, port?: string): Promise<void> => {
    if (busy.current) return
    busy.current = true
    setSending(true)
    setError(null)
    const refusal = await onSend(what, port)
    busy.current = false
    if (!mounted.current) return
    if (refusal === null) {
      onClose()
      return
    }
    setError(refusal)
    setSending(false)
  }
  const pick = (what: StepAsk): void => {
    setError(null)
    // One way out: nothing to choose, so it is sent at once (as on the desktop)
    if (what === 'complete' && ports.length === 1) void send('complete', ports[0].port)
    else setAsked(what)
  }
  const off = disabled || sending
  return (
    <Modal transparent animationType="slide" visible onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: 'flex-end' }}>
        <Pressable style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' }} accessible={false} importantForAccessibility="no" onPress={onClose} />
        <View
          style={{ backgroundColor: colors.bg, borderTopLeftRadius: 14, borderTopRightRadius: 14, borderTopWidth: 1, borderColor: colors.border, maxHeight: '85%', paddingBottom: insets.bottom }}
          accessibilityViewIsModal
        >
          <ScrollView contentContainerStyle={ui.pad}>
            <View style={[ui.row, { justifyContent: 'space-between' }]}>
              <Text style={[ui.title, { flex: 1 }]} accessibilityRole="header">
                {label}
              </Text>
              <Button ghost label="Close" accessibilityLabel="Close the step's actions" onPress={onClose} />
            </View>
            {asking === null ? (
              items.map((i) => (
                <View key={i.what} style={ui.row}>
                  <Button ghost danger={i.danger} label={sending && i.what === 'complete' ? 'Sending…' : i.label} disabled={off} onPress={() => pick(i.what)} />
                </View>
              ))
            ) : (
              <View style={{ gap: 8 }} accessibilityLabel={`${label}: ${STEP_ASK_WORDS[asking]}`}>
                <Text style={ui.text}>{stepAskText(asking, label, version)}</Text>
                {asking === 'complete' ? (
                  ports.map((o) => (
                    <View key={o.port} style={ui.row}>
                      <Button label={o.label} accessibilityLabel={`Go on by ${o.label}`} disabled={off} onPress={() => void send('complete', o.port)} />
                    </View>
                  ))
                ) : (
                  <View style={ui.row}>
                    <Button danger={asking === 'fail'} label={sending ? 'Sending…' : STEP_ASK_WORDS[asking]} disabled={off} onPress={() => void send(asking)} />
                  </View>
                )}
                <View style={ui.row}>
                  <Button
                    ghost
                    label="Back"
                    disabled={sending}
                    onPress={() => {
                      setError(null)
                      setAsked(null)
                    }}
                  />
                </View>
              </View>
            )}
            <ErrorLine text={error} />
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}
