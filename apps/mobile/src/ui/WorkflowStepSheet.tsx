// A run's step in a sheet (W4b): its node's label, status and times, its error, a Start agent's
// findings by severity (W7b), a Request decision's answer and who gave it, its inputs and outputs
// (command output in a scrollable monospace block, cut at 20 000 characters, wrapped), and Open
// session for a step that started or prompted one, and whether it was set aside or acted on by hand (run handling).
// Read-only.
import { Modal, Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { SET_ASIDE_TEXT, type StepField, type StepSheet } from '../logic/workflows.ts'
import { Button } from './Button.tsx'
import { colors, ui } from './theme.ts'
import { TONE_COLOR } from './workflowTone.ts'

export interface WorkflowStepSheetProps {
  sheet: StepSheet
  onClose: () => void
  onOpenSession: (sessionId: string) => void
  onOpenRun: (runId: string) => void
}

function Fields({ title, list }: { title: string; list: readonly StepField[] }): React.JSX.Element | null {
  if (list.length === 0) return null
  return (
    <View style={{ gap: 6 }}>
      <Text style={ui.heading} accessibilityRole="header">
        {title}
      </Text>
      {list.map((f) => (
        <View key={f.name} style={{ gap: 2 }}>
          <Text style={ui.muted}>{f.name}</Text>
          {f.long ? (
            // A height-capped block that scrolls down; the text wraps (one very wide line can draw blank on iOS)
            <ScrollView style={{ maxHeight: 220, backgroundColor: colors.panel, borderRadius: 8 }} contentContainerStyle={{ padding: 8 }} nestedScrollEnabled>
              <Text style={ui.mono} selectable>
                {f.text}
              </Text>
            </ScrollView>
          ) : (
            <Text style={ui.text} selectable>
              {f.text}
            </Text>
          )}
        </View>
      ))}
    </View>
  )
}

export function WorkflowStepSheet({ sheet, onClose, onOpenSession, onOpenRun }: WorkflowStepSheetProps): React.JSX.Element {
  const insets = useSafeAreaInsets()
  const sessionId = sheet.sessionId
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
                {sheet.label}
              </Text>
              <Button ghost label="Close" accessibilityLabel="Close the step" onPress={onClose} />
            </View>
            <Text style={{ color: TONE_COLOR[sheet.tone], fontSize: 14 }} accessibilityLabel={sheet.status}>
              {sheet.mark} {sheet.status}
            </Text>
            <Text style={ui.muted}>
              {sheet.times} · {sheet.nodeId}
            </Text>
            {sheet.reads ? <Text style={ui.muted}>{sheet.reads}</Text> : null}
            {sheet.server !== '' ? <Text style={ui.muted}>{sheet.server}</Text> : null}
            {sheet.setAside ? <Text style={ui.muted}>{SET_ASIDE_TEXT}</Text> : null}
            {sheet.manual ? <Text style={ui.muted}>{sheet.manual}</Text> : null}
            {sheet.error ? (
              <Text style={ui.error} selectable>
                {sheet.error}
              </Text>
            ) : null}
            {sheet.findings.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={ui.heading} accessibilityRole="header">
                  Findings · {sheet.findingsText}
                </Text>
                {sheet.findings.map((g) => (
                  <View key={g.severity} style={{ gap: 4 }}>
                    <Text style={ui.text}>
                      {g.label} ({g.items.length})
                    </Text>
                    {g.items.map((f, i) => (
                      <View key={`${f.agent}:${f.title}:${i}`} style={{ paddingLeft: 8, gap: 2 }}>
                        <Text style={ui.text} selectable>
                          {f.title}
                        </Text>
                        <Text style={ui.muted}>{[f.agent, f.where].filter(Boolean).join(' · ')}</Text>
                        {f.detail ? (
                          <Text style={ui.muted} selectable>
                            {f.detail}
                          </Text>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            ) : null}
            {sheet.answeredBy ? (
              <Text style={ui.text}>
                {sheet.answer ? `${sheet.answer} · ` : ''}
                {sheet.answeredBy}
              </Text>
            ) : null}
            {sessionId ? (
              <View style={ui.row}>
                <Button label="Open session" onPress={() => onOpenSession(sessionId)} />
              </View>
            ) : null}
            {sheet.childRunId ? (
              <View style={ui.row}>
                <Button label="Open run" onPress={() => onOpenRun(sheet.childRunId as string)} />
              </View>
            ) : null}
            <Fields title="Inputs" list={sheet.inputs} />
            <Fields title="Outputs" list={sheet.outputs} />
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}
