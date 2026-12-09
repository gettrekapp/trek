// F1 (worker servers, same path): what each connection is sent of the shared topics. A client that keys worktree rows
// by path (one whose hello declares no `rowsById`: a desktop or phone older than the same-path follow-up) gets the
// project and attention topics with the worker rows at one of home's paths left out (the old overlay's rule); every
// other connection gets them whole. The overlay itself is not forked: the hub's views filter the published topic.
import { parseTopic, type AttentionTopic, type Topic } from '../../src/shared/model/topics.ts'
import type { Project } from '../../src/shared/model/types'
import { CLIENT_CAPABILITY } from '../../src/shared/protocolV2.ts'
import type { TopicHub } from './topicHub.ts'
import { legacyAttentionView, legacyPathView } from './workers/overlay.ts'

/** The TopicHub view a path-keyed client's subscriptions go through */
export const LEGACY_PATH_VIEW = 'legacyPaths'

const MAX_CAPABILITIES = 64
const MAX_CAPABILITY_LENGTH = 64

/** The hello's `capabilities`: [] when absent, null when not an array of at most 64 strings of at most 64 characters. */
export function helloCapabilities(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_CAPABILITIES) return null
  if (!value.every((c) => typeof c === 'string' && c.length <= MAX_CAPABILITY_LENGTH)) return null
  return [...value]
}

/** The view a connection with these hello capabilities subscribes through; undefined: the topics whole. */
export function connectionView(capabilities: readonly string[]): string | undefined {
  return capabilities.includes(CLIENT_CAPABILITY.rowsById) ? undefined : LEGACY_PATH_VIEW
}

/**
 * Registers the legacy path view on `hub`. `hiddenRows` is each project's rows a path-keyed client must not see
 * (`legacyHiddenRows` of its published project), read on each attention publish while such a client follows it.
 */
export function registerClientViews(hub: TopicHub, hiddenRows: () => ReadonlyMap<string, ReadonlySet<string>>): void {
  hub.setView(LEGACY_PATH_VIEW, (topic: Topic, snapshot: unknown) => {
    const parsed = parseTopic(topic)
    if (parsed?.kind === 'project') return legacyPathView(snapshot as Project)
    if (parsed?.kind === 'attention') return legacyAttentionView(snapshot as AttentionTopic, hiddenRows())
    return snapshot
  })
}
