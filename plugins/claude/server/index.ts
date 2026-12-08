// The claude plugin's server half (plugins A1): the Claude and Local agents, with Claude Code's
// history, skills and external MCP servers, and Local's model listing; Claude's tool calls from its
// sessions' transcripts (campsite part 4), and their usage (AI usage page); a session's transcript
// file and digest (Learn From).
import { access } from 'node:fs/promises'
import { defineServerPlugin } from '../../../src/shared/plugins/server.ts'
import { CLAUDE_MANIFEST } from '../manifest.ts'
import { claudeAgent } from '../shared/claude.ts'
import { claudeDigest } from '../shared/digest.ts'
import { localAgent } from '../shared/local.ts'
import { claudeActivity } from './activity.ts'
import { configuredServers, readConfigSources } from './externalMcp.ts'
import { claudeHistory, localHistory, transcriptFiles } from './history.ts'
import { listLocalModels } from './models.ts'
import { listSkills } from './skills.ts'
import { machineClaudeUsage } from './usage.ts'

export const claudeServerPlugin = defineServerPlugin({
  manifest: CLAUDE_MANIFEST,
  setup: (host) => {
    const usage = machineClaudeUsage()
    return {
      handlers: {},
      agentProviders: [
        {
          ...claudeAgent,
          history: claudeHistory,
          transcript: {
            file: async (cwd: string, agentSessionId: string) => {
              let candidates: string[]
              try {
                candidates = transcriptFiles(cwd, agentSessionId)
              } catch {
                return null // not a session id Claude would have made
              }
              for (const file of candidates) {
                try {
                  await access(file)
                  return file
                } catch {
                  // next candidate
                }
              }
              return null
            },
            digest: claudeDigest
          },
          skills: (worktreePath) => listSkills(worktreePath),
          // Claude Code's config names them, so core's errors send the user there.
          externalMcpServers: async (projectPaths) =>
            configuredServers(await readConfigSources(projectPaths)).map((spec) => ({ ...spec, configuredBy: 'Claude Code' })),
          activity: claudeActivity({ warn: (message) => host.log.warn(message) }),
          usage: usage.claude
        },
        { ...localAgent, history: localHistory, listModels: (config, signal) => listLocalModels(config, signal), usage: usage.local }
      ]
    }
  }
})
