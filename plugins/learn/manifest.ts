// The Learn plugin (Learn From): the worktree menu's Learn From has an agent distill the worktree's
// sessions into the project's knowledge base of decisions and conventions; agents look it up with
// search_knowledge and get_knowledge.
import type { PluginManifest } from '../../src/shared/plugins/manifest.ts'

export const LEARN_MANIFEST: PluginManifest = {
  id: 'learn',
  version: '1.0.0',
  name: 'Learn',
  description: "Learn From on a worktree has an agent read its sessions and record the decisions made (and why) and the conventions you set, in this project's knowledge base. Agents look them up before making choices. Suggest improvements has an agent read a worktree's sessions and suggest quick buttons, workflows, automations, session types and tasks for you to accept.",
  defaultEnabled: false
}
