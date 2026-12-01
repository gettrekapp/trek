// scripts/agentLaunch.test.mjs — the agents' command lines (plugins A1): today's expectations from
// providers.test.mjs, run through the plugins' adapters with their AgentConfig.
import test from 'node:test'
import assert from 'node:assert/strict'
import { argvOf, joinCommand, shellQuote, splitArgs } from '../src/shared/providers/shell.ts'

test('shellQuote wraps in single quotes and escapes embedded ones', () => {
  assert.equal(shellQuote('plain'), `'plain'`)
  assert.equal(shellQuote(`it's`), `'it'\\''s'`)
  assert.equal(shellQuote('$(rm -rf ~); `x`'), `'$(rm -rf ~); \`x\`'`)
})

test('joinCommand trims parts and drops empty ones', () => {
  assert.equal(joinCommand([' claude ', '', '  ', '--x']), 'claude --x')
})

import { claudeAgent as claude, CLAUDE_PERMISSION_MODES } from '../plugins/claude/shared/claude.ts'
import { localAgent as local, parseLocalModels } from '../plugins/claude/shared/local.ts'

const ID = '11111111-2222-3333-4444-555555555555'
const MCP = {
  configPath: '/u/mcp-1.json',
  url: 'http://127.0.0.1:5000/mcp',
  geminiSettingsPath: '/u/mcp-gemini-1.json',
  codexFile: '/u/mcp-codex-1.json'
}

/**
 * Before plugins A1, a launch's options also held the provider-only inputs. The agents take those
 * in their config: the server config's (command, approval mode, Local's backend and URL) and the
 * project's (Claude's extra arguments). The inputs are the same, so the expectations are too. The
 * platform is POSIX's unless a case names another.
 */
function launch(agent, { command, approvalMode, extraArgs, localBackend, baseUrl, mcp, platform = 'linux', ...opts }) {
  const server = Object.fromEntries(Object.entries({ command, approvalMode, backend: localBackend, baseUrl }).filter(([, v]) => v !== undefined))
  const project = extraArgs === undefined ? {} : { claudeArgs: extraArgs }
  const files = mcp && { '.json': mcp.configPath, '.gemini.json': mcp.geminiSettingsPath, '.codex.json': mcp.codexFile }
  return agent.buildLaunch({ ...opts, ...(mcp ? { mcp: { url: mcp.url, files } } : {}), platform }, { server, project })
}

test('claude: a plain new session matches today', () => {
  const spec = launch(claude, { sessionId: ID, resume: false })
  assert.equal(spec.command, `claude --permission-mode auto --session-id ${ID}`)
  assert.equal(spec.head, 'claude')
  assert.deepEqual(argvOf(spec.args), ['--permission-mode', 'auto', '--session-id', ID])
  assert.equal(spec.env, undefined)
})

test('claude: a local worktree session with prompt and first message matches today', () => {
  const { command } = launch(claude, {
    sessionId: ID,
    resume: false,
    approvalMode: 'acceptEdits',
    mcp: MCP,
    systemPrompt: `Review it's code`,
    initialMessage: '/trek-review'
  })
  assert.equal(
    command,
    `claude --permission-mode acceptEdits --mcp-config '/u/mcp-1.json' --allowedTools mcp__trek-dev ` +
      `--append-system-prompt 'Review it'\\''s code' --session-id ${ID} '/trek-review'`
  )
})

test('claude: a global resume with add-dirs matches today', () => {
  const { command } = launch(claude, {
    sessionId: ID,
    resume: true,
    mcp: MCP,
    systemPrompt: 'role',
    addDirs: ['/repo b']
  })
  assert.equal(
    command,
    `claude --permission-mode auto --mcp-config '/u/mcp-1.json' --allowedTools mcp__trek-dev ` +
      `--append-system-prompt 'role' --add-dir '/repo b' --resume ${ID}`
  )
})

test('claude: claudeArgs replaces the permission mode, command override wins', () => {
  const { command } = launch(claude, {
    sessionId: ID,
    resume: false,
    command: '/opt/claude',
    extraArgs: ' --dangerously-skip-permissions ',
    approvalMode: 'plan'
  })
  assert.equal(command, `/opt/claude --dangerously-skip-permissions --session-id ${ID}`)
})

test('claude: model and effort go after the mode', () => {
  const { command } = launch(claude, {
    sessionId: ID,
    resume: false,
    model: 'opus',
    effort: 'high'
  })
  assert.equal(command, `claude --permission-mode auto --model 'opus' --effort high --session-id ${ID}`)
})

test('claude: permission modes keep today\'s list', () => {
  assert.deepEqual(
    CLAUDE_PERMISSION_MODES.map((m) => m.value),
    ['auto', 'acceptEdits', 'plan', 'manual', 'dontAsk', 'bypassPermissions']
  )
})

test('local: runs claude against the endpoint, env on the spec only, no effort', () => {
  const before = process.env.ANTHROPIC_BASE_URL
  const spec = launch(local, {
    sessionId: ID,
    resume: false,
    model: 'gemma4:31b',
    effort: 'high',
    localBackend: 'ollama',
    baseUrl: 'http://localhost:11434/'
  })
  assert.equal(spec.command, `claude --permission-mode auto --model 'gemma4:31b' --session-id ${ID}`)
  assert.deepEqual(spec.env, {
    ANTHROPIC_BASE_URL: 'http://localhost:11434',
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_API_KEY: ''
  })
  assert.equal(process.env.ANTHROPIC_BASE_URL, before, "the server's own environment is left alone")
})

test('local: LM Studio defaults its URL and token', () => {
  const spec = launch(local, { sessionId: ID, resume: true, model: 'qwen', localBackend: 'lmstudio' })
  assert.equal(spec.env.ANTHROPIC_BASE_URL, 'http://localhost:1234')
  assert.equal(spec.env.ANTHROPIC_AUTH_TOKEN, 'lmstudio')
})

test('parseLocalModels reads Ollama tags and LM Studio models', () => {
  assert.deepEqual(parseLocalModels('ollama', { models: [{ name: 'gemma4:31b' }, { name: 'dolphin3:latest' }] }), [
    { id: 'gemma4:31b', label: 'gemma4:31b' },
    { id: 'dolphin3:latest', label: 'dolphin3:latest' }
  ])
  assert.deepEqual(parseLocalModels('lmstudio', { data: [{ id: 'qwen3-coder' }] }), [
    { id: 'qwen3-coder', label: 'qwen3-coder' }
  ])
  assert.deepEqual(parseLocalModels('ollama', { nope: true }), [])
})

import { codexAgent as codex, codexHeadersHelper, parseCodexSessionMeta } from '../plugins/codex/shared/codex.ts'

test('codex: a new session with everything', () => {
  const spec = launch(codex, {
    sessionId: ID,
    resume: false,
    model: 'gpt-5-codex',
    effort: 'high',
    approvalMode: 'full-auto',
    mcp: MCP,
    systemPrompt: 'Be "brief"',
    addDirs: ['/other'],
    initialMessage: 'hi'
  })
  assert.equal(
    spec.command,
    `codex --full-auto --model='gpt-5-codex' -c 'model_reasoning_effort="high"' ` +
      `-c 'mcp_servers.trek-dev.url="http://127.0.0.1:5000/mcp"' ` +
      `-c 'mcp_servers.trek-dev.http_headers_helper="/bin/cat '\\''/u/mcp-codex-1.json'\\''"' ` +
      `-c 'mcp_servers.trek-dev.tool_timeout_sec=930' ` +
      `-c 'developer_instructions="Be \\"brief\\""' --add-dir '/other' -- 'hi'`
  )
  // The token is in neither the environment nor argv: any process of this user can read both.
  assert.equal(spec.env, undefined)
  assert.ok(!spec.command.includes('tok'))
})

test('codex: the headers helper reads a file, quoted for sh, or with type on Windows', () => {
  assert.equal(codexHeadersHelper("/u/it's/mcp-codex-1.json", 'darwin'), `/bin/cat '/u/it'\\''s/mcp-codex-1.json'`)
  assert.equal(codexHeadersHelper('C:\\Users\\me\\mcp-codex-1.json', 'win32'), 'type "C:\\Users\\me\\mcp-codex-1.json"')
})

test('the MCP token goes only into the MCP file: never the command line, its args or its env', () => {
  const token = 'SECRET-TOKEN-XYZ'
  const withFiles = PROVIDER_LIST.filter((p) => p.mcpFile)
  assert.deepEqual(withFiles.map((p) => p.id), ['claude', 'codex', 'gemini'])
  // Every agent's file, by its suffix, as core hands a launch them (Local reads Claude's .json).
  const files = Object.fromEntries(withFiles.map((p) => [p.mcpFile.suffix, `/u/mcp/p1${p.mcpFile.suffix}`]))
  for (const provider of PROVIDER_LIST.filter((p) => p.capabilities.mcp)) {
    if (provider.mcpFile) assert.ok(provider.mcpFile.content({ url: MCP.url, token }).includes(token), `${provider.id} file`)
    for (const platform of ['linux', 'win32']) {
      const spec = provider.buildLaunch({ sessionId: ID, resume: false, mcp: { url: MCP.url, files }, initialMessage: 'hi', platform }, { server: {}, project: {} })
      assert.ok(!spec.command.includes(token), `${provider.id} command`)
      assert.ok(!JSON.stringify(spec.args).includes(token), `${provider.id} args`)
      assert.ok(!JSON.stringify(spec.env ?? {}).includes(token), `${provider.id} env`)
    }
  }
})

test('codex on win32: the headers helper is `type "…"`, one argv entry', () => {
  const spec = launch(codex, { sessionId: ID, resume: false, platform: 'win32', mcp: { ...MCP, codexFile: 'C:\\Users\\me\\mcp\\p1.codex.json' } })
  assert.deepEqual(argvOf(spec.args), [
    '--full-auto',
    '-c', 'mcp_servers.trek-dev.url="http://127.0.0.1:5000/mcp"',
    '-c', 'mcp_servers.trek-dev.http_headers_helper="type \\"C:\\\\Users\\\\me\\\\mcp\\\\p1.codex.json\\""',
    '-c', 'mcp_servers.trek-dev.tool_timeout_sec=930'
  ])
})

test('codex: resume puts the subcommand and id first; no first message', () => {
  const spec = launch(codex, { sessionId: 'abc-123', resume: true, approvalMode: 'yolo' })
  assert.equal(spec.command, `codex resume 'abc-123' --dangerously-bypass-approvals-and-sandbox`)
  assert.equal(spec.env, undefined)
})

test('codex: approval modes map to flags', () => {
  const cmd = (approvalMode) => launch(codex, { sessionId: ID, resume: false, approvalMode }).command
  assert.equal(cmd('on-request'), 'codex -a on-request')
  assert.equal(cmd('untrusted'), 'codex -a untrusted')
  assert.equal(cmd(undefined), 'codex --full-auto')
})

test('parseCodexSessionMeta reads the first rollout line', () => {
  const line = JSON.stringify({
    timestamp: '2026-11-04T10:00:00.000Z',
    type: 'session_meta',
    payload: { id: 'abc', timestamp: '2026-11-04T10:00:00.000Z', cwd: '/w' }
  })
  assert.deepEqual(parseCodexSessionMeta(line), {
    id: 'abc',
    cwd: '/w',
    startedAt: Date.parse('2026-11-04T10:00:00.000Z')
  })
  assert.equal(parseCodexSessionMeta('not json'), undefined)
  assert.equal(parseCodexSessionMeta(JSON.stringify({ type: 'other' })), undefined)
})

import { geminiAgent as gemini } from '../plugins/gemini/shared/gemini.ts'

test('gemini: new session with prompt, first message, MCP and dirs', () => {
  const spec = launch(gemini, {
    sessionId: ID,
    resume: false,
    model: 'gemini-2.5-pro',
    effort: 'high',
    approvalMode: 'yolo',
    mcp: MCP,
    systemPrompt: 'You review code.',
    addDirs: ['/a', '/b'],
    initialMessage: '/review'
  })
  assert.equal(
    spec.command,
    `gemini --approval-mode yolo --model='gemini-2.5-pro' --include-directories '/a' ` +
      `--include-directories '/b' --session-id ${ID} --prompt-interactive='You review code.\n\n/review'`
  )
  assert.deepEqual(spec.env, { GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/u/mcp-gemini-1.json' })
})

test('gemini: a system prompt alone still rides on -i; resume sends nothing', () => {
  assert.equal(
    launch(gemini, { sessionId: ID, resume: false, systemPrompt: 'p' }).command,
    `gemini --approval-mode auto_edit --session-id ${ID} --prompt-interactive='p'`
  )
  assert.equal(
    launch(gemini, { sessionId: ID, resume: true, systemPrompt: 'p' }).command,
    `gemini --approval-mode auto_edit --resume ${ID}`
  )
})

import { grokAgent as grok } from '../plugins/grok/shared/grok.ts'
const PROVIDER_LIST = [claude, codex, gemini, grok, local]

test('grok: baseline launch, resume starts fresh', () => {
  assert.equal(
    launch(grok, { sessionId: ID, resume: false, model: 'grok-4', initialMessage: 'hi', systemPrompt: 'sp' }).command,
    `grok --model='grok-4' -- 'sp\n\nhi'`
  )
  assert.equal(launch(grok, { sessionId: ID, resume: true }).command, 'grok')
})

test('every adapter returns a command starting with its command override', () => {
  for (const p of PROVIDER_LIST) {
    const { command } = launch(p, { sessionId: ID, resume: false, command: '/bin/fake' })
    assert.match(command, /^\/bin\/fake( |$)/, p.id)
  }
})

test('hardening: first messages starting with a dash are not flags', () => {
  const msg = '--dangerously-bypass-approvals-and-sandbox'
  assert.match(launch(codex, { sessionId: ID, resume: false, initialMessage: msg }).command, / -- '--dangerously[^']*'$/)
  assert.match(launch(grok, { sessionId: ID, resume: false, initialMessage: msg }).command, / -- '--dangerously[^']*'$/)
  assert.equal(launch(grok, { sessionId: ID, resume: false }).command, 'grok')
  assert.equal(launch(codex, { sessionId: ID, resume: false }).command, 'codex --full-auto')
  assert.match(launch(gemini, { sessionId: ID, resume: false, initialMessage: '-x' }).command, / --prompt-interactive='-x'$/)
})

test('hardening: claude only emits a known effort', () => {
  const { command } = launch(claude, { sessionId: ID, resume: false, effort: 'high;touch /tmp/p' })
  assert.equal(command.includes('--effort'), false)
  assert.equal(command.includes('touch'), false)
})

test('hardening: local tolerates an unknown backend and ignores extraArgs', () => {
  const spec = launch(local, { sessionId: ID, resume: false, model: 'm', localBackend: 'bogus', extraArgs: '--x' })
  assert.equal(spec.env.ANTHROPIC_BASE_URL, 'http://localhost:11434')
  assert.equal(spec.env.ANTHROPIC_AUTH_TOKEN, 'ollama')
  assert.match(spec.command, /--permission-mode auto/)
  assert.equal(spec.command.includes('--x'), false)
})

test('hardening: codex -c values are valid TOML strings', () => {
  const cmd = launch(codex, { sessionId: ID, resume: false, systemPrompt: 'a\x7fb\ud800c' }).command
  assert.ok(cmd.includes('developer_instructions="a\\u007fb\ufffdc"'), cmd)
})

test('hardening: a model starting with a dash is attached to its flag, never a flag itself', () => {
  const model = '--yolo'
  assert.match(launch(codex, { sessionId: ID, resume: false, model }).command, / --model='--yolo'/)
  assert.match(launch(gemini, { sessionId: ID, resume: false, model }).command, / --model='--yolo'/)
  assert.match(launch(grok, { sessionId: ID, resume: false, model }).command, / --model='--yolo'/)
})

test('hardening: an unknown approval mode falls back to the provider default', () => {
  const evil = 'auto; touch /tmp/p'
  assert.equal(
    launch(claude, { sessionId: ID, resume: false, approvalMode: evil }).command,
    `claude --permission-mode auto --session-id ${ID}`
  )
  assert.equal(
    launch(claude, { sessionId: ID, resume: false, approvalMode: ' plan ' }).command,
    `claude --permission-mode plan --session-id ${ID}`
  )
  assert.match(launch(local, { sessionId: ID, resume: false, approvalMode: evil }).command, /^claude --permission-mode auto /)
  assert.equal(
    launch(gemini, { sessionId: ID, resume: true, approvalMode: evil }).command,
    `gemini --approval-mode auto_edit --resume ${ID}`
  )
  assert.equal(
    launch(gemini, { sessionId: ID, resume: true, approvalMode: 'yolo' }).command,
    `gemini --approval-mode yolo --resume ${ID}`
  )
  assert.equal(launch(codex, { sessionId: ID, resume: false, approvalMode: evil }).command, 'codex --full-auto')
})

// --- Without a shell (Windows): the same arguments, unquoted, one per argv entry ---

test('splitArgs: spaces separate; quotes group and go; backslashes stay (Windows paths)', () => {
  assert.deepEqual(splitArgs('--verbose  --add-dir C:\\work\\x'), ['--verbose', '--add-dir', 'C:\\work\\x'])
  assert.deepEqual(splitArgs(`--a "two words" 'it"s' x"y z"w`), ['--a', 'two words', 'it"s', 'xy zw'])
  assert.deepEqual(splitArgs('"say \\"hi\\""'), ['say "hi"'])
  assert.deepEqual(splitArgs('""'), [''])
  assert.deepEqual(splitArgs('  '), [])
  assert.throws(() => splitArgs('--x "open'), /Unclosed " in the arguments/)
})

test('claude argv: multi-line prompt and message, quotes and %, each one argument', () => {
  const spec = launch(claude, {
    sessionId: ID,
    resume: false,
    model: 'opus',
    effort: 'high',
    mcp: MCP,
    systemPrompt: 'line one\nline "two" 100%',
    initialMessage: `it's ^ & | < >`,
    addDirs: ['C:\\a b\\c']
  })
  assert.equal(spec.head, 'claude')
  assert.deepEqual(argvOf(spec.args), [
    '--permission-mode', 'auto',
    '--model', 'opus',
    '--effort', 'high',
    '--mcp-config', MCP.configPath, '--allowedTools', 'mcp__trek-dev',
    '--append-system-prompt', 'line one\nline "two" 100%',
    '--add-dir', 'C:\\a b\\c',
    '--session-id', ID,
    `it's ^ & | < >`
  ])
})

test('claude argv: claudeArgs text is split into words; the head is kept as typed', () => {
  const spec = launch(claude, { sessionId: ID, resume: true, command: ' C:\\tools\\claude.exe ', extraArgs: '--permission-mode plan --verbose' })
  assert.equal(spec.head, 'C:\\tools\\claude.exe')
  assert.deepEqual(argvOf(spec.args), ['--permission-mode', 'plan', '--verbose', '--resume', ID])
})

test('codex argv: -c values, attached --model=, -- before the first message', () => {
  const spec = launch(codex, { sessionId: ID, resume: false, model: 'gpt-5', effort: 'low', approvalMode: 'on-request', systemPrompt: 'a\nb', initialMessage: '-x' })
  assert.deepEqual(argvOf(spec.args), [
    '-a', 'on-request',
    '--model=gpt-5',
    '-c', 'model_reasoning_effort="low"',
    '-c', 'developer_instructions="a\\nb"',
    '--', '-x'
  ])
  assert.deepEqual(argvOf(launch(codex, { sessionId: 'abc', resume: true }).args), ['resume', 'abc', '--full-auto'])
})

test('gemini and grok argv', () => {
  const g = launch(gemini, { sessionId: ID, resume: false, model: 'm', systemPrompt: 'p', initialMessage: 'hi', addDirs: ['/d'] })
  assert.deepEqual(argvOf(g.args), ['--approval-mode', 'auto_edit', '--model=m', '--include-directories', '/d', '--session-id', ID, '--prompt-interactive=p\n\nhi'])
  const k = launch(grok, { sessionId: ID, resume: false, model: 'grok-4', initialMessage: 'hi' })
  assert.deepEqual(argvOf(k.args), ['--model=grok-4', '--', 'hi'])
})

test('local argv: claude without claudeArgs, and its env', () => {
  const spec = launch(local, { sessionId: ID, resume: false, model: 'q', extraArgs: '--x' })
  assert.deepEqual(argvOf(spec.args), ['--permission-mode', 'auto', '--model', 'q', '--session-id', ID])
  assert.equal(spec.env.ANTHROPIC_AUTH_TOKEN, 'ollama')
})
