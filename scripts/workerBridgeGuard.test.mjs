import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgedCallProblem, isMachineLocalTool, TARGET_TOOLS } from '../server/src/workers/bridgeGuard.ts'
import { coreTools } from '../server/src/mcp/tools.ts'
import { CAMP_NOTE_TOOL, CAMP_TRAIL_REPORT_TOOL } from '../plugins/campsite/server/camp.ts'
import { SPEAK_SUMMARY_TOOL } from '../plugins/voice/server/index.ts'
import { learnTools } from '../plugins/learn/server/tools.ts'

const index = { worktrees: new Map([['wt1', { workerId: 'w1', repoId: 'r1', homeRepoId: 'hr1' }]]), sessions: new Map([['s1', 'w1'], ['s2', 'w2'], ['hs', 'w1']]) }
const notHome = () => false
const ask = (args, over = {}) => bridgedCallProblem({ tool: 'list_tasks', args, workerId: 'w1', index, isHomeSession: notHome, ...over })
const UNKNOWN = 'terminalId is not a session on this worker server (or home has not seen it yet)'

test('machine-local tools are refused for a worker session', () => {
  for (const t of ['sim_tap', 'sim_screenshot', 'get_stack', 'start_stack', 'stop_stack', 'read_stack_log']) assert.equal(isMachineLocalTool(t), true, t)
  assert.equal(isMachineLocalTool('list_tasks'), false)
  assert.deepEqual(ask({}, { tool: 'start_stack' }), { code: 'BAD_REQUEST', message: 'start_stack is not available on worker servers yet' })
})

test('terminalId must be one of this worker\'s sessions', () => {
  assert.equal(ask({ terminalId: 's1' }), null)
  assert.deepEqual(ask({ terminalId: 's2' }), { code: 'FORBIDDEN', message: UNKNOWN })
  assert.deepEqual(ask({ terminalId: 'home-session' }), { code: 'FORBIDDEN', message: UNKNOWN })
  assert.equal(ask({}), null)
  assert.equal(ask({ terminalId: '' }), null)
  assert.equal(ask({ terminalId: 7 }).code, 'BAD_REQUEST')
})

test("a terminalId that is one of home's own sessions is refused, whatever the index says", () => {
  const isHomeSession = (id) => id === 'hs'
  assert.deepEqual(ask({ terminalId: 'hs' }, { isHomeSession }), { code: 'FORBIDDEN', message: "terminalId is one of the home server's own sessions, not this worker's" })
  assert.equal(ask({ terminalId: 's1' }, { isHomeSession }), null)
})

test('no index yet (the worker has not been mirrored): a call naming a session is refused', () => {
  assert.deepEqual(ask({ terminalId: 's1' }, { index: undefined }), { code: 'FORBIDDEN', message: UNKNOWN })
})

// I-3 (2026-12-09): a worker's agents may act on home's sessions like home's own agents. Tools whose
// terminalId is the session they act on (the TARGET) pass the guard; home resolves its own sessions.
test("tools whose terminalId is the session they act on pass the guard, whoever's session it is", () => {
  const isHomeSession = (id) => id === 'hs'
  for (const tool of TARGET_TOOLS) {
    assert.equal(ask({ terminalId: 'hs' }, { tool, isHomeSession }), null, `${tool}: home's session`)
    assert.equal(ask({ terminalId: 'nobody' }, { tool }), null, `${tool}: an unknown session (home answers NOT_FOUND)`)
    assert.equal(ask({ terminalId: 's1' }, { tool, index: undefined }), null, `${tool}: no index`)
  }
  assert.deepEqual(ask({ terminalId: 'hs' }, { tool: 'get_current_session', isHomeSession }).code, 'FORBIDDEN', 'an identity tool still checks')
})

test('TARGET_TOOLS is exactly the tools whose terminalId is a target, not the caller ($TREK_TERMINAL_ID)', () => {
  const TARGET_DESCRIPTION = 'Session terminalId from list_worktrees'
  const learn = learnTools({ host: {}, store: {}, passes: {} }).map((t) => t.definition)
  const plugin = [CAMP_NOTE_TOOL, CAMP_TRAIL_REPORT_TOOL, SPEAK_SUMMARY_TOOL, ...learn]
  const withTerminal = [...coreTools(['claude'], ['claude']), ...plugin].filter((t) => t.inputSchema?.properties?.terminalId)
  assert.ok(withTerminal.length > 20)
  for (const t of withTerminal) {
    const description = t.inputSchema.properties.terminalId.description
    if (TARGET_TOOLS.has(t.name)) assert.equal(description, TARGET_DESCRIPTION, `${t.name} is a target tool`)
    else assert.match(description, /\$TREK_TERMINAL_ID/, `${t.name}'s terminalId is the caller`)
  }
  const names = new Set(withTerminal.map((t) => t.name))
  for (const name of TARGET_TOOLS) assert.ok(names.has(name), `${name} is a core tool with terminalId`)
})
