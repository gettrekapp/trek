// The Run sheet (W4b): runs a Run by hand workflow from the phone. Its worktree as the desktop's Run
// dialog picks it (a worktree with a branch checked out; "No worktree" only when the trigger allows
// it), preselected when the screen was opened from a worktree; then one field per declared input,
// by type. The values are checked with the shared rules before anything is sent; the server's refusal
// shows under the field it names (an input, the worktree), else at the top. On success the sheet
// closes and the new run opens (onStarted). The rules are logic/workflows.ts'.
import { useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { initialRunForm, type Project, type RunForm, type Workflow } from '../shared.ts'
import { NO_WORKTREE, TOP_FIELD, WORKTREE_FIELD, allowsNoWorktree, initialWorktree, keptWorktree, runFields, runRefusal, runRequest, runWorktreeChoices } from '../logic/workflows.ts'
import { useServers } from '../state/ServersProvider.tsx'
import { Button } from './Button.tsx'
import { colors, ui } from './theme.ts'

export interface WorkflowRunSheetProps {
  serverId: string
  projectId: string
  workflow: Workflow
  project: Pick<Project, 'repositories'>
  /** The worktree the screen was opened from */
  askedWorktree?: string
  onClose: () => void
  onStarted: (runId: string) => void
}

export function WorkflowRunSheet({ serverId, projectId, workflow, project, askedWorktree, onClose, onStarted }: WorkflowRunSheetProps): React.JSX.Element {
  const insets = useSafeAreaInsets()
  const { get: currentServer } = useServers()
  const choices = runWorktreeChoices(project)
  const allowNone = allowsNoWorktree(workflow)
  const fields = runFields(workflow.inputs)
  // '' is No worktree, null nothing picked yet (Run waits for one)
  const [worktree, setWorktree] = useState<string | null>(() => initialWorktree(choices, allowNone, askedWorktree))
  const [form, setForm] = useState<RunForm>(() => initialRunForm(workflow.inputs))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  // A picked worktree that leaves the choices (removed, or its branch gone) is not run on: the pick goes back to the first pick's rule.
  const choiceIds = choices.map((c) => c.id).join('\0')
  useEffect(() => {
    setWorktree((held) => keptWorktree(held, choices, allowNone, askedWorktree))
    // choices is rebuilt every render; its ids say when it changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choiceIds, allowNone, askedWorktree])
  // While the run is being started the sheet stays (no backdrop tap, no back gesture).
  const close = busy ? undefined : onClose
  // One request at a time, also for two taps before the button is drawn disabled.
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const set = (key: string, value: string | boolean): void => {
    setForm((held) => ({ ...held, [key]: value }))
    setErrors((held) => {
      const { [key]: _gone, ...rest } = held
      return rest
    })
  }
  const pick = (id: string): void => {
    setWorktree(id)
    setErrors((held) => {
      const { [WORKTREE_FIELD]: _gone, ...rest } = held
      return rest
    })
  }

  const run = async (): Promise<void> => {
    if (running.current) return
    const checked = runRequest(form, workflow.inputs, worktree, allowNone)
    if (!checked.ok) {
      setErrors(checked.errors)
      return
    }
    running.current = true
    setBusy(true)
    setErrors({})
    try {
      const server = currentServer(serverId)
      if (!server) throw new Error('Not connected')
      const { runId } = await server.connection.request('workflow.run', {
        projectId,
        workflowId: workflow.id,
        ...(checked.worktreeId !== null ? { worktreeId: checked.worktreeId } : {}),
        inputs: checked.inputs
      })
      if (mounted.current) onStarted(runId)
    } catch (err) {
      const refusal = runRefusal(err, workflow.inputs)
      if (mounted.current) setErrors({ [refusal.field]: refusal.text })
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const choice = (id: string, label: string) => {
    const on = worktree === id
    return (
      <Pressable
        key={id || '#none'}
        accessibilityRole="radio"
        accessibilityLabel={label}
        accessibilityState={{ checked: on, disabled: busy }}
        disabled={busy}
        onPress={() => pick(id)}
        style={({ pressed }) => [ui.row, { paddingVertical: 8, paddingHorizontal: 4 }, pressed ? { opacity: 0.7 } : null]}
      >
        <Text style={{ width: 18, color: colors.accent, fontSize: 15 }}>{on ? '✓' : ''}</Text>
        <Text style={[ui.text, { flex: 1 }]}>{label}</Text>
      </Pressable>
    )
  }

  return (
    <Modal transparent animationType="slide" visible onRequestClose={close}>
      <KeyboardAvoidingView style={{ flex: 1, justifyContent: 'flex-end' }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Pressable style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' }} accessible={false} importantForAccessibility="no" onPress={close} />
        <View style={{ backgroundColor: colors.bg, borderTopLeftRadius: 14, borderTopRightRadius: 14, borderTopWidth: 1, borderColor: colors.border, maxHeight: '85%', paddingBottom: insets.bottom }} accessibilityViewIsModal>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.pad}>
            <Text style={ui.title}>Run {workflow.name}</Text>
            <ErrorLine text={errors[TOP_FIELD]} />

            <Text style={ui.heading}>Worktree</Text>
            <View accessibilityRole="radiogroup">
              {allowNone ? choice('', NO_WORKTREE) : null}
              {choices.map((c) => choice(c.id, c.label))}
            </View>
            {choices.length === 0 && !allowNone ? <Text style={ui.muted}>No worktree has a branch checked out.</Text> : null}
            <ErrorLine text={errors[WORKTREE_FIELD]} />

            {fields.length > 0 ? <Text style={ui.heading}>Inputs</Text> : null}
            {fields.map((f) => (
              <View key={f.key} style={{ gap: 6 }}>
                {f.kind === 'switch' ? (
                  <View style={[ui.row, { justifyContent: 'space-between' }]}>
                    <Text style={[ui.text, { flex: 1 }]}>{f.title}</Text>
                    <Switch value={form[f.key] === true} onValueChange={(v) => set(f.key, v)} disabled={busy} trackColor={{ false: colors.border, true: colors.accent }} accessibilityLabel={f.title} />
                  </View>
                ) : (
                  <Text style={ui.muted}>{f.title}</Text>
                )}
                {f.kind === 'text' ? (
                  <TextInput
                    style={[ui.input, { minHeight: 44, maxHeight: 140 }]}
                    value={typeof form[f.key] === 'string' ? (form[f.key] as string) : ''}
                    onChangeText={(v) => set(f.key, v)}
                    editable={!busy}
                    autoCapitalize="none"
                    autoCorrect={false}
                    multiline
                    textAlignVertical="top"
                    placeholderTextColor={colors.placeholder}
                    accessibilityLabel={f.title}
                  />
                ) : null}
                {f.kind === 'number' ? (
                  <TextInput
                    style={ui.input}
                    value={typeof form[f.key] === 'string' ? (form[f.key] as string) : ''}
                    onChangeText={(v) => set(f.key, v)}
                    editable={!busy}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType={Platform.OS === 'ios' ? 'numbers-and-punctuation' : 'numeric'}
                    placeholderTextColor={colors.placeholder}
                    accessibilityLabel={f.title}
                  />
                ) : null}
                {f.kind === 'choice' ? (
                  <View style={[ui.row, { flexWrap: 'wrap' }]}>
                    {f.options.map((o) => {
                      const on = form[f.key] === o
                      // Tapping the chosen option again clears it (an optional input is then not sent)
                      return <Button key={o} ghost={!on} selected={on} label={o} accessibilityLabel={`${f.title}: ${o}`} disabled={busy} onPress={() => set(f.key, on ? '' : o)} />
                    })}
                  </View>
                ) : null}
                <ErrorLine text={errors[f.key]} />
              </View>
            ))}

            <View style={[ui.row, { justifyContent: 'flex-end', marginTop: 8 }]}>
              <Button ghost label="Cancel" disabled={busy} onPress={onClose} />
              <Button label={busy ? 'Starting…' : 'Run'} disabled={busy || worktree === null} onPress={() => void run()} />
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

/** An error under a field or at the top, read out by a screen reader when it appears or changes */
function ErrorLine({ text }: { text: string | undefined }): React.JSX.Element | null {
  useEffect(() => {
    // Android reads the live region; iOS has none, so it is announced there
    if (text && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(text)
  }, [text])
  if (!text) return null
  return (
    <Text style={ui.error} accessibilityLiveRegion="polite">
      {text}
    </Text>
  )
}
