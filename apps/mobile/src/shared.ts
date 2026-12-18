// What the phone takes from the repo's shared protocol code and from the ticket and PR plugins'
// pure shared files (Metro watches ../../src/shared and ../../plugins).
// Keep in step with MOBILE_ENTRIES in scripts/sharedForMobile.test.mjs.
export * from '../../../src/shared/client/index.ts'
export type * from '../../../src/shared/model/topics.ts'
export type * from '../../../src/shared/model/types.ts'
export type * from '../../../src/shared/model/workflows.ts'
export { MAX_RUN_INPUT_TEXT, MAX_RUN_NOTE, MAX_RUN_NOTES } from '../../../src/shared/model/workflows.ts'
export { CAPABILITY, CLIENT_CAPABILITIES, CLOSE_UNAUTHORIZED } from '../../../src/shared/protocolV2.ts'
export { agentCatalog, agentNote, expectedDefault } from '../../../src/shared/agents/catalog.ts'
export type { LlmSelection } from '../../../src/shared/providers/types.ts'
export type { AgentInfo, ServerAgents } from '../../../src/shared/protocolV2.ts'
export type { MethodNameV2, MethodParamsV2, MethodResultsV2, PtyInfo, WireErrorCode } from '../../../src/shared/protocolV2.ts'
export { parseTopic, projectTopic } from '../../../src/shared/model/topics.ts'
export type { ChangedFile, ChangesSource, CommitInfo, WorktreeChanges, SessionType, StackStatus, TerminalQuickButton, WorktreeTag } from '../../../src/shared/types.ts'
export { DEFAULT_WORKTREE_TAGS } from '../../../src/shared/types.ts'
export { fillTemplate, parseTemplate, planQuickButton, resolveBuiltins, templateInputs } from '../../../src/shared/quickButtonTemplate.ts'
export type { BuiltinContext, BuiltinValues, QuickButtonPlan } from '../../../src/shared/quickButtonTemplate.ts'
export { missingPatchNote, numberedLines, patchBody } from '../../../src/shared/changes.ts'
export type { NumberedLine } from '../../../src/shared/changes.ts'
export { BRANCH_SOURCE, DEFAULT_SOURCE, MAX_REVIEW_BODY, commentAuthorLabel, placeComments, reviewLineText, reviewPrompt, sameSource, sourceKey, sourceLabel } from '../../../src/shared/review.ts'
export { describeCron, formatWall, nextSlots, parseCron, slotsBetween } from '../../../src/shared/cron.ts'
// Workflows (W4b): a workflow's problems and trigger as the desktop and the server read them, and a run's words and Run form rules.
export { hasErrors, validateWorkflow } from '../../../src/shared/workflows/validate.ts'
export { NODE_DEFS, anyTicketLabel, isNodeKind, ticketScopeOf, ticketSearchFilter, triggerNeedsWorktree } from '../../../src/shared/workflows/registry.ts'
export { agentSessionsOf, agentsLabel, answeredByText, initialRunForm, ordinal, primaryBlockedText, primaryLines, readsText, runBlockedText, runInputsFrom, shownRunStatus, shownStepStatus, stackLines, startedByText, ticketSearchProblem } from '../../../src/shared/workflows/runs.ts'
export { stepServerText } from '../../../src/shared/workflows/workerSteps.ts'
export { isMainOn, mainCheckoutOf, mainTagText, serverIdOf, workerCan } from '../../../src/shared/workerRows.ts'
export type { RunForm } from '../../../src/shared/workflows/runs.ts'
// Run handling (H3): pause, a step's hand actions and Run from here, in the desktop's words and rules.
export {
  RUN_STATE_WORDS,
  RUN_STATUS_WORDS,
  SEND_HOLD_MS,
  STEP_ASK_WORDS,
  completePorts,
  holdLeft,
  nodeKindLabel,
  runFollowKey,
  runStepLabel,
  runsListKey,
  sendHold,
  stepActions,
  stepAskOffered,
  stepAskText,
  stepLabels,
  stepPasses
} from '../../../src/shared/workflows/handling.ts'
export type { SendHold, StepActions, StepAsk } from '../../../src/shared/workflows/handling.ts'
export { manualText, pausedHeld, pausedText, shownRunState, summaryRunState } from '../../../src/shared/workflows/runs.ts'
export type { RunState } from '../../../src/shared/workflows/runs.ts'
// W7b: a run's findings, as the desktop and the server read them
export { findingGroups, findingLocation, findingsAt, findingsCountText, fixedLabel, FINDING_STEPS } from '../../../src/shared/workflows/findings.ts'
export type { FindingGroup, FindingItem } from '../../../src/shared/workflows/findings.ts'
export type { HistoryActor, HistoryAddedEvent, HistoryEvent, HistoryPage, HistoryValue } from '../../../src/shared/model/history.ts'
export { actorLabel, describeEvent, describeParts, historyDay, mergeHistory } from '../../../src/shared/historyText.ts'
export type { HistoryPart } from '../../../src/shared/historyText.ts'
export type { PromotePlan, PromoteRequestEvent, PromoteResult, PromoteSettledEvent } from '../../../src/shared/promote.ts'
export { demotePrompt, promoteErrorText, promotePrompt, resultNotes } from '../../../src/shared/promoteText.ts'
export type { PromoteQuestion } from '../../../src/shared/promoteText.ts'
export { TEARDOWN_REQUEST_TIMEOUT_MS, WORKTREE_OPS, defaultTeardown, promoteTeardownFailure, teardownFailed, teardownNote, teardownSentence, tornDownBefore, withTeardownBypass } from '../../../src/shared/teardown.ts'
export type { TeardownItem, WorktreeOp } from '../../../src/shared/teardown.ts'
export type { UiFocusEvent, UiReportParams } from '../../../src/shared/ui.ts'
export { ALL_PUSH_KINDS_ON, PUSH_GROUPS } from '../../../src/shared/push.ts'
export type { PushKinds, PushGroup, PushData } from '../../../src/shared/push.ts'
export type { PushStatusResult } from '../../../src/shared/protocolV2.ts'
export { legacyCapabilitiesOf, pluginEnabled } from '../../../src/shared/plugins/manifest.ts'
export type { PluginManifest, PluginPresence, ProjectPluginSettings } from '../../../src/shared/plugins/manifest.ts'
export type { TicketProvider } from '../../../src/shared/plugins/tickets.ts'
export { ticketLinkPlan, ticketView as providerTicketView } from '../../../src/shared/tickets.ts'
export { LINEAR_MANIFEST } from '../../../plugins/linear/manifest.ts'
export { linearTickets } from '../../../plugins/linear/shared/ticket.ts'
export { AZURE_DEVOPS_MANIFEST } from '../../../plugins/azure-devops/manifest.ts'
export { azureDevOpsTickets } from '../../../plugins/azure-devops/shared/ticket.ts'
export type { PrProvider } from '../../../src/shared/plugins/pullRequests.ts'
export { genericPrLabel, parsePrWith, prLabel, prLinkToSave, prOwner, resolvePrInput } from '../../../src/shared/plugins/pullRequests.ts'
export { GITHUB_MANIFEST } from '../../../plugins/github/manifest.ts'
export { githubPrs } from '../../../plugins/github/shared/pr.ts'
export { UNTAGGED, cleanTagFilter, cycledTagFilter, matchesTagFilter, tagFilterLabel, tagFilterMode } from '../../../src/shared/tagFilter.ts'
export type { TagFilter, TagFilterEntry, TagFilterMode } from '../../../src/shared/tagFilter.ts'
export { allLabels } from '../../../src/shared/serverLabels.ts'
