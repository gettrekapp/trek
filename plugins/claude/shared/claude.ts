// The claude plugin's Claude agent (plugins A1; src/shared/providers/claude.ts before): how Trek
// runs Claude Code in a session's pty. Pure: the server half adds what touches the disk.
import {
  launchSpec,
  quoted,
  raw,
  setting,
  word,
  type AgentApprovalMode,
  type AgentDecide,
  type AgentConfig,
  type AgentLaunchOptions,
  type AgentProvider,
  type LaunchArg,
  type LaunchSpec,
  type McpEndpoint
} from '../../../src/shared/plugins/agents.ts'

/**
 * Claude Code's screen while a shell it left running in the background (run_in_background) still runs: the
 * ended turn's line ("✻ Baked for 2s · done 8:49 AM · 1 shell still running") and the footer's count
 * ("⏵⏵ auto mode on · 1 shell · ← 1 agent · ↓ to manage"). Claude Code drops both once the shell exits, and
 * wakes the agent then. The footer's "← 1 agent" shows with nothing running, so it doesn't count.
 */
const CLAUDE_BACKGROUND = [/ · \d+ [a-z ]+ still running\s*$/im, /(?:^[ \t]*|· )\d+ shells?(?: ·|[ \t]*$)/m]

/** Whether the screen shows Claude Code's background shells still running (AgentProvider.backgroundWork) */
export function claudeBackgroundWork(screen: string): boolean {
  return CLAUDE_BACKGROUND.some((re) => re.test(screen))
}

/** "auto" is what the Claude Code UI calls auto mode; the older "acceptEdits" now shows up as edit mode. */
export const DEFAULT_PERMISSION_MODE = 'auto'

/** --permission-mode values of the claude CLI, labeled like its UI. */
export const CLAUDE_PERMISSION_MODES: AgentApprovalMode[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'acceptEdits', label: 'Edit (accept edits)' },
  { value: 'plan', label: 'Plan' },
  { value: 'manual', label: 'Manual' },
  { value: 'dontAsk', label: "Don't ask" },
  { value: 'bypassPermissions', label: 'Bypass permissions' }
]

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/** Claude Code's --mcp-config file: `<mcp dir>/<projectId>.json`, as before plugins A1. Local reads it too. */
export const CLAUDE_MCP_SUFFIX = '.json'

/** A Global Claude session's role, when it has Trek's MCP tools (src/shared/providers/prompts.ts before plugins A1). */
export const GLOBAL_SYSTEM_PROMPT =
  'You are the global Claude session of Trek Dev, an app that runs Claude Code sessions across the git worktrees of the repositories in this project. Use the trek-dev MCP tools to inspect worktrees and to start, prompt, monitor and manage their Claude sessions.'

/** What a claude command line takes beside the launch's options. */
export interface ClaudeRun {
  command: string
  /** An unknown mode is `auto`, never the next source's */
  approvalMode?: string
  /** The project's claudeArgs: they replace --permission-mode */
  extraArgs?: string
  effort?: string
  env?: Record<string, string>
}

/** The claude command line; Local runs it too. */
export function buildClaudeLaunch(o: AgentLaunchOptions, run: ClaudeRun): LaunchSpec {
  // The mode goes on the line unquoted, so only a known one does.
  const mode = run.approvalMode?.trim()
  const known = CLAUDE_PERMISSION_MODES.some((m) => m.value === mode) ? mode : undefined
  const extra = run.extraArgs?.trim()
  const args: LaunchArg[] = extra ? [raw(extra)] : [word('--permission-mode'), word(known || DEFAULT_PERMISSION_MODE)]
  if (o.model) args.push(word('--model'), quoted(o.model))
  if (run.effort && CLAUDE_EFFORTS.includes(run.effort)) args.push(word('--effort'), word(run.effort))
  const config = o.mcp?.files[CLAUDE_MCP_SUFFIX]
  if (config) args.push(word('--mcp-config'), quoted(config), word('--allowedTools'), word('mcp__trek-dev'))
  if (o.systemPrompt) args.push(word('--append-system-prompt'), quoted(o.systemPrompt))
  for (const dir of o.addDirs ?? []) args.push(word('--add-dir'), quoted(dir))
  args.push(word(o.resume ? '--resume' : '--session-id'), word(o.sessionId))
  if (o.initialMessage) args.push(quoted(o.initialMessage))
  return launchSpec(run.command, args, run.env)
}

/** Claude Code's MCP config: the trek-dev server over HTTP, with the project's token in its header. */
export function claudeMcpConfig({ url, token }: McpEndpoint): string {
  return JSON.stringify({ mcpServers: { 'trek-dev': { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)
}

/** The project's claudeCommand, else the server config's command, else `claude`. */
const claudeCommand = (config: AgentConfig): string => setting(config.project.claudeCommand) ?? setting(config.server.command) ?? 'claude'

/**
 * Claude Code in print mode for a workflow's Decide step (W2a): one answer, no tools (`--tools ""`),
 * no MCP servers (`--strict-mcp-config` with no `--mcp-config`), the reply as a JSON envelope. The
 * prompt arrives on stdin. Its default model: no setting names another.
 */
export const claudeDecide: AgentDecide = {
  launch: (config) => launchSpec(claudeCommand(config), [word('-p'), word('--output-format'), word('json'), word('--tools'), quoted(''), word('--strict-mcp-config')]),
  reply: (stdout) => {
    const text = stdout.trim()
    const envelope = claudeEnvelope(text) ?? claudeEnvelope(text.split(/\r?\n/).filter((l) => l.trim()).at(-1) ?? '')
    if (!envelope) return text
    if (envelope.is_error === true) {
      const errors = Array.isArray(envelope.errors) ? envelope.errors.filter((e): e is string => typeof e === 'string').join('\n') : ''
      const why = typeof envelope.result === 'string' && envelope.result ? envelope.result : errors || (typeof envelope.subtype === 'string' && envelope.subtype) || 'the call failed'
      throw new Error(`Claude: ${why}`)
    }
    return typeof envelope.result === 'string' ? envelope.result : text
  }
}

/** Claude Code's `--output-format json` envelope: a plain object with `type: 'result'`; null for any other text */
interface ClaudeEnvelope {
  type?: unknown
  result?: unknown
  is_error?: unknown
  errors?: unknown
  subtype?: unknown
}

function claudeEnvelope(text: string): ClaudeEnvelope | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const e = value as ClaudeEnvelope
  return e.type === 'result' ? e : null
}

export const claudeAgent: AgentProvider = {
  id: 'claude',
  label: 'Claude',
  glyph: 'CL',
  defaultCommand: 'claude',
  order: 10,
  capabilities: {
    presetSessionId: true,
    resume: true,
    mcp: true,
    appendSystemPrompt: true,
    effort: true,
    addDirs: true,
    sessionMigration: true
  },
  models: [
    { id: 'opus', label: 'Opus (latest)', efforts: CLAUDE_EFFORTS },
    { id: 'sonnet', label: 'Sonnet (latest)', efforts: CLAUDE_EFFORTS },
    { id: 'fable', label: 'Fable (latest)', efforts: CLAUDE_EFFORTS },
    { id: 'haiku', label: 'Haiku (latest)' }
  ],
  efforts: CLAUDE_EFFORTS,
  approvalModes: CLAUDE_PERMISSION_MODES,
  defaultApprovalMode: DEFAULT_PERMISSION_MODE,
  statusMarkers: ['esc to interrupt'],
  backgroundWork: claudeBackgroundWork,
  decide: claudeDecide,
  command: claudeCommand,
  buildLaunch: (o, config) =>
    buildClaudeLaunch(o, {
      command: claudeCommand(config),
      // The project's mode, else the server's: the first one set, then checked (as before plugins A1).
      approvalMode: setting(config.project.claudePermissionMode) ?? setting(config.server.approvalMode),
      extraArgs: setting(config.project.claudeArgs),
      effort: o.effort
    }),
  mcpFile: { suffix: CLAUDE_MCP_SUFFIX, content: claudeMcpConfig },
  globalPrompt: () => GLOBAL_SYSTEM_PROMPT
}
