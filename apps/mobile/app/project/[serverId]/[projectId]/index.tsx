// A project (6a): its repositories and worktrees as rows, like the desktop's sidebar: one mark for
// the worktree's sessions, its branch and git marks, then its branch's tag, custom tags, ticket and
// pull request on a line — or the reason it wants you (missing, a decision, its pull request's
// notice). Add worktree beside each repository's name. A Tag filter above them, as the desktop's
// (ui/TagFilter.tsx; while filtering, a repository with no match is left out). Under them, a
// Project section, never filtered: on a server with automations a row that opens them, and on one
// with workflows (W4b), when the project has any or a decision waits, a row that opens them. The
// project's Global sessions are in the Global tray at the bottom.
// While it is open, the phone also answers promote_to_primary's confirmations for it. While it is
// the screen shown, the server knows the phone shows this project and no worktree (ui/useUiSelection.ts).
// On a wide window the sidebar is the list, and this is a placeholder under the screen it opened.
import { useRef } from 'react'
import { ScrollView, Pressable, Text, View, useWindowDimensions } from 'react-native'
import { router, Stack, useNavigation } from 'expo-router'
import { CAPABILITY } from '../../../../src/shared.ts'
import { automationsRow } from '../../../../src/logic/automations.ts'
import { workflowsRow } from '../../../../src/logic/workflows.ts'
import { isWide } from '../../../../src/logic/layout.ts'
import { activeTicketProviders } from '../../../../src/logic/tickets.ts'
import { activePrProviders } from '../../../../src/logic/pullRequests.ts'
import { cleanTagFilter, matchesTagFilter } from '../../../../src/logic/worktreeFilter.ts'
import { addWorktreeRoute, automationsRoute, workflowsRoute, worktreeRoute } from '../../../../src/logic/routes.ts'
import { useConnectionNotice, useServer, useTopic } from '../../../../src/state/hooks.ts'
import { useTagFilter } from '../../../../src/state/worktreeFilter.ts'
import { PromotePrompt } from '../../../../src/ui/PromotePrompt.tsx'
import { TagFilter } from '../../../../src/ui/TagFilter.tsx'
import { useUiSelection } from '../../../../src/ui/useUiSelection.ts'
import { HeaderBack } from '../../../../src/ui/HeaderBack.tsx'
import { useProjectIds } from '../../../../src/ui/projectContext.tsx'
import { WorktreeRow } from '../../../../src/ui/WorktreeRow.tsx'
import { colors, ui } from '../../../../src/ui/theme.ts'

export default function ProjectScreen(): React.JSX.Element {
  const navigation = useNavigation()
  const { serverId, projectId } = useProjectIds()
  const topic = useTopic(serverId, `project:${projectId}`)
  useUiSelection(serverId, projectId, { worktreeId: null, sessionId: null })
  // While the server is not connected the topic's error is that: the notice says it instead.
  const notice = useConnectionNotice(serverId)
  // The ticket's label comes from the trackers on for the project.
  const welcome = useServer(serverId)?.connection.welcome
  const trackers = topic.state === 'ready' ? activeTicketProviders(welcome, topic.snapshot.settings) : []
  const prHosts = topic.state === 'ready' ? activePrProviders(welcome, topic.snapshot.settings) : []
  // Whether the server has automations, as its current welcome says; while its connection is being
  // made again the last answer holds, so the row does not come and go with a reconnect.
  const hasAutomations = useRef(false)
  if (welcome) hasAutomations.current = welcome.capabilities.includes(CAPABILITY.automations)
  const automations = topic.state === 'ready' && hasAutomations.current ? automationsRow(topic.snapshot.automations) : null
  // The same for workflows; the row shows once the project has one, or a decision waits.
  const hasWorkflows = useRef(false)
  if (welcome) hasWorkflows.current = welcome.capabilities.includes(CAPABILITY.workflows)
  const workflows = topic.state === 'ready' && hasWorkflows.current ? workflowsRow(topic.snapshot.workflows, topic.snapshot.pendingDecisions) : null
  // Shared with the tablet sidebar; ids of tags the project no longer has drop out.
  const [rawFilter, setFilter] = useTagFilter(serverId, projectId)
  const settings = topic.state === 'ready' ? topic.snapshot.settings : null
  const filter = settings ? cleanTagFilter(settings, rawFilter) : []
  // While filtering, a repository with no matching worktree is not drawn.
  const repositories =
    topic.state === 'ready' && settings
      ? topic.snapshot.repositories
          .map((repo) => ({ repo, rows: repo.worktrees.filter((wt) => matchesTagFilter(settings, repo, wt, filter)) }))
          .filter(({ rows }) => filter.length === 0 || rows.length > 0)
      : []
  const wide = isWide(useWindowDimensions().width)
  // After every hook, so their order never changes when the window crosses the breakpoint.
  if (wide) {
    return (
      <View style={[ui.screen, { alignItems: 'center', justifyContent: 'center', padding: 24 }]}>
        <Stack.Screen options={{ title: '', headerLeft: () => null }} />
        <Text style={ui.muted}>Choose a worktree or session.</Text>
      </View>
    )
  }
  return (
    <ScrollView style={ui.screen} contentContainerStyle={{ paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
      <Stack.Screen
        options={{
          title: topic.state === 'ready' ? topic.snapshot.name : 'Project',
          headerLeft: () => <HeaderBack onPress={() => navigation.getParent()?.goBack()} />
        }}
      />
      <PromotePrompt serverId={serverId} projectId={projectId} project={topic.state === 'ready' ? topic.snapshot : null} />
      {notice || topic.state !== 'ready' ? (
        <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
          {notice ? <Text style={ui.warn}>{notice}</Text> : topic.state === 'error' ? <Text style={ui.error}>{topic.message}</Text> : null}
          {topic.state === 'loading' ? <Text style={ui.muted}>Loading…</Text> : null}
        </View>
      ) : null}
      {topic.state === 'ready' ? <TagFilter settings={topic.snapshot.settings} filter={filter} onChange={setFilter} /> : null}
      {topic.state === 'ready' && filter.length > 0 && repositories.length === 0 ? (
        <Text style={[ui.muted, { paddingHorizontal: 16, paddingVertical: 12 }]}>No worktrees match the tag filter.</Text>
      ) : null}
      {topic.state === 'ready'
        ? repositories.map(({ repo, rows }) => (
            <View key={repo.id}>
              <View style={ui.section}>
                <Text style={ui.sectionText}>{repo.name}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Add worktree to ${repo.name}`}
                  hitSlop={10}
                  onPress={() => router.push(addWorktreeRoute(serverId, projectId, repo.id))}
                >
                  <Text style={{ color: colors.accent, fontSize: 13 }}>Add worktree</Text>
                </Pressable>
              </View>
              {repo.worktrees.length === 0 ? <Text style={[ui.muted, { paddingHorizontal: 16, paddingVertical: 8 }]}>No worktrees.</Text> : null}
              {rows.map((wt) => (
                <WorktreeRow
                  key={wt.id}
                  settings={topic.snapshot.settings}
                  repo={repo}
                  worktree={wt}
                  trackers={trackers}
                  prHosts={prHosts}
                  onPress={() => router.push(worktreeRoute(serverId, projectId, wt.id))}
                />
              ))}
            </View>
          ))
        : null}
      {automations || workflows ? (
        <View>
          <View style={ui.section}>
            <Text style={ui.sectionText}>Project</Text>
          </View>
          {automations ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={automations.missed ? `${automations.text}, missed runs` : automations.text}
              accessibilityHint="Opens the project's automations"
              style={({ pressed }) => [ui.listRow, { alignItems: 'baseline' }, pressed ? { backgroundColor: colors.panel } : null]}
              onPress={() => router.push(automationsRoute(serverId, projectId))}
            >
              <Text style={{ flex: 1, color: colors.text, fontSize: 15 }}>{automations.text}</Text>
              {automations.missed ? <Text style={{ color: colors.attention, fontSize: 13 }}>missed runs</Text> : null}
              <Text style={{ color: colors.muted, fontSize: 15 }}>›</Text>
            </Pressable>
          ) : null}
          {workflows ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={workflows.waiting ? `${workflows.text}, ${workflows.waiting}` : workflows.text}
              accessibilityHint="Opens the project's workflows"
              style={({ pressed }) => [ui.listRow, { alignItems: 'baseline' }, pressed ? { backgroundColor: colors.panel } : null]}
              onPress={() => router.push(workflowsRoute(serverId, projectId))}
            >
              <Text style={{ flex: 1, color: colors.text, fontSize: 15 }}>{workflows.text}</Text>
              {workflows.waiting ? <Text style={{ color: colors.attention, fontSize: 13 }}>{workflows.waiting}</Text> : null}
              <Text style={{ color: colors.muted, fontSize: 15 }}>›</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  )
}
