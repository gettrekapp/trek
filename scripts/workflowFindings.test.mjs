// scripts/workflowFindings.test.mjs — Workflows W7b: findings in the shared model and read model, the checker, the editor
// tables and the phone/desktop words.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { NODE_DEFS, needsWorktreeOf, workFindingsSeverities } from '../src/shared/workflows/registry.ts'
import {
  FINDINGS_TYPE, checkFindingInput, findingGroups, findingLocation, findingValues, findingsAt, findingsCountText, findingsOf, findingsToWork, fixedLabel
} from '../src/shared/workflows/findings.ts'
import { FINDING_SEVERITIES, MAX_RUN_FINDINGS, WORK_FINDINGS_DEFAULT_PROMPT } from '../src/shared/model/workflows.ts'
import { KIND_LINES, PALETTE, defaultConfig, newNodeId, paletteGroups } from '../src/renderer/src/workflowGraph.ts'
import { findingFromToggled, nodeSummary, severitiesToggled, workFindingsWherePicked } from '../src/renderer/src/workflows.ts'
import { findingSources, scopeForStep, scopePaths } from '../src/renderer/src/workflowScope.ts'
import { stepRows } from '../src/renderer/src/workflowRuns.ts'

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const graph = (nodes, edges) => ({ inputs: [], nodes, edges })
const line = (steps) => {
  const nodes = [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')]
  return graph(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))
}
const errors = (w, refs) => validateWorkflow(w, refs).filter((p) => p.severity === 'error').map((p) => `${p.nodeId ?? ''}:${p.field ?? ''}:${p.message}`)
const team = () => node('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'franky', prompt: 'Docker' }], wait: true })
const fix = (over = {}) => node('fix', 'action.workFindings', { from: ['team'], where: 'new', prompt: WORK_FINDINGS_DEFAULT_PROMPT, ...over })
const REFS = { quickButtons: [], globalQuickButtons: [], sessionTypes: [{ id: 'fixer', name: 'Fixer', initialMessage: 'Fix' }], customTags: [] }

const f = (id, nodeId, pass, severity, title, extra = {}) => ({ id, nodeId, pass, sessionId: 's1', agent: 'luffy', severity, title, at: 1000, ...extra })
const rec = (nodeId, kind = 'action.startAgents', extra = {}) => ({ nodeId, kind, status: 'succeeded', startedAt: 1000, ...extra })

// ---- The registry ----

test('Start agent and Start agents gain a findings output; Work through findings is an action that waits, with done/total/sessionId', () => {
  assert.deepEqual(NODE_DEFS['action.startAgent'].outputs({}).findings, FINDINGS_TYPE)
  assert.deepEqual(NODE_DEFS['action.startAgents'].outputs(team().config).findings, FINDINGS_TYPE)
  assert.ok(NODE_DEFS['action.startAgents'].outputs(team().config).agents)
  const def = NODE_DEFS['action.workFindings']
  assert.deepEqual([def.label, def.group, def.ports({}), def.sideEffects, def.waits({}), needsWorktreeOf('action.workFindings', {})], ['Work through findings', 'action', ['next'], true, true, false])
  assert.deepEqual(def.outputs({}), { done: { kind: 'number' }, total: { kind: 'number' }, sessionId: { kind: 'string', nullable: true } })
  assert.deepEqual(def.expressions({ prompt: 'p', title: 't' }).map((e) => [e.field, e.kind]), [['prompt', 'template'], ['title', 'template']])
})

test("Work through findings' own check", () => {
  const check = (c) => NODE_DEFS['action.workFindings'].check(c).map((p) => `${p.field}:${p.message}`)
  assert.deepEqual(check({ from: ['team'], where: 'new', prompt: 'x' }), [])
  assert.deepEqual(check({ from: [], where: 'new', prompt: 'x' }), ['from:Choose the Start agent or Start agents steps whose findings it works through'])
  assert.deepEqual(check({ from: ['team', 'team'], where: 'new', prompt: 'x' }), ['from:A step is listed twice'])
  assert.deepEqual(check({ from: ['team'], severities: [], where: 'new', prompt: 'x' }), ['severities:Choose at least one severity: critical, important or minor'])
  assert.deepEqual(check({ from: ['team'], severities: ['urgent'], where: 'new', prompt: 'x' }), ['severities:Choose at least one severity: critical, important or minor'])
  assert.deepEqual(check({ from: ['team'], where: 'global', prompt: 'x' }), ['where:Where must be one of new, step'])
  assert.deepEqual(check({ from: ['team'], where: 'step', prompt: 'x' }), ['stepFrom:Session is empty'])
  assert.deepEqual(check({ from: ['team'], where: 'new', prompt: ' ' }), ['prompt:Prompt is empty'])
  assert.deepEqual(check({ from: ['team'], where: 'new', prompt: 'x', sessionTypeId: '' }), ['sessionTypeId:Choose a session type, or none'])
  assert.deepEqual(check({ from: ['team'], where: 'new', prompt: 'x', timeoutMinutes: 0 }), ['timeoutMinutes:Timeout must be a whole number from 1 to 1440'])
  assert.deepEqual(workFindingsSeverities({}), ['critical', 'important'])
  assert.deepEqual(workFindingsSeverities({ severities: ['minor', 'critical'] }), ['critical', 'minor'])
})

// ---- The checker ----

test('a workflow with Start agents → Work through findings has no problems; If can read the counts', () => {
  const ifNode = node('if1', 'logic.if', { condition: 'steps.team.findings.critical > 0 || steps.team.findings.total >= 3' })
  const nodes = [node('t', 'trigger.manual'), team(), ifNode, fix(), node('end', 'logic.end')]
  const edges = [edge('t', 'next', 'team'), edge('team', 'next', 'if1'), edge('if1', 'true', 'fix'), edge('if1', 'false', 'end'), edge('fix', 'next', 'end')]
  assert.deepEqual(errors(graph(nodes, edges), REFS), [])
})

test('finding.* is in scope only in Work through findings\' prompt', () => {
  assert.deepEqual(errors(line([team(), fix({ prompt: '{{ finding.title }} {{ finding.location }} {{ finding.line }} {{ finding.agent }}' })])), [])
  assert.ok(errors(line([team(), fix({ title: '{{ finding.title }}' })])).some((e) => e.startsWith('fix:title:unknown property finding')))
  const send = node('send', 'action.sendPrompt', { from: 'team', agent: 'luffy', prompt: '{{ finding.title }}' })
  assert.ok(errors(line([team(), send])).some((e) => e.startsWith('send:prompt:unknown property finding')))
})

test("Work through findings' from: Start agent or Start agents steps that run before it on every path", () => {
  const shell = node('sh', 'action.shell', { command: 'true' })
  assert.deepEqual(errors(line([shell, team(), fix({ from: ['sh'] })])), ['fix:from:Work through findings needs sh to be a Start agent or Start agents step that runs before it on every path'])
  assert.deepEqual(errors(line([team(), fix({ from: ['nope'] })])), ['fix:from:Work through findings needs nope to be a Start agent or Start agents step that runs before it on every path'])
  // A Start agent that failed and continued still counts: its findings are there
  const one = node('one', 'action.startAgent', { prompt: 'Review' }, { onError: 'continue' })
  assert.deepEqual(errors(line([one, fix({ from: ['one'] })])), [])
})

test("Work through findings in an earlier step's tab names the step (and the agent of a Start agents step)", () => {
  assert.deepEqual(errors(line([team(), fix({ where: 'step', stepFrom: 'team' })])), ['fix:agent:team started several agents; choose which one this step uses'])
  assert.deepEqual(errors(line([team(), fix({ where: 'step', stepFrom: 'team', agent: 'zoro' })])), ['fix:agent:team has no agent zoro'])
  assert.deepEqual(errors(line([team(), fix({ where: 'step', stepFrom: 'team', agent: 'franky' })])), [])
  const shell = node('sh', 'action.shell', { command: 'true' })
  assert.deepEqual(errors(line([team(), shell, fix({ where: 'step', stepFrom: 'sh' })])), [
    'fix:stepFrom:Work through findings needs that Start agent, Start agents or Run quick button step to run before it on every path'
  ])
})

test("Work through findings' session type must be in the project", () => {
  assert.deepEqual(errors(line([team(), fix({ sessionTypeId: 'gone' })]), REFS), ["fix:sessionTypeId:that session type isn't in this project"])
  assert.deepEqual(errors(line([team(), fix({ sessionTypeId: 'fixer' })]), REFS), [])
})

// ---- The read model ----

test("a step's findings: its own record's pass only, counted by severity, most severe first then in report order", () => {
  const run = {
    steps: [rec('t', 'trigger.manual'), rec('team'), rec('if1', 'logic.if'), rec('team')],
    findings: [
      f('f1', 'team', 1, 'minor', 'old pass'),
      f('f2', 'team', 3, 'important', 'Port clash', { agent: 'franky', file: 'docker-compose.yml' }),
      f('f3', 'team', 3, 'critical', 'SQL injection', { file: 'src/login.ts', line: 42, detail: 'Use a bound parameter' }),
      f('f4', 'other', 3, 'critical', 'not this node')
    ]
  }
  const latest = findingsOf(run, 'team')
  assert.deepEqual([latest.critical, latest.important, latest.minor, latest.total], [1, 1, 0, 2])
  assert.deepEqual(latest.items, [
    { severity: 'critical', title: 'SQL injection', detail: 'Use a bound parameter', file: 'src/login.ts', line: 42, agent: 'luffy' },
    { severity: 'important', title: 'Port clash', detail: '', file: 'docker-compose.yml', line: null, agent: 'franky' }
  ])
  assert.deepEqual(findingsAt(run, 1).items.map((i) => i.title), ['old pass'])
  assert.deepEqual(findingsOf(run, 'nobody'), { critical: 0, important: 0, minor: 0, total: 0, items: [] })
  assert.equal(findingsCountText(latest), '1 critical, 1 important')
  assert.equal(findingsCountText(findingsOf(run, 'nobody')), '')
  assert.deepEqual(findingGroups(latest).map((g) => [g.severity, g.label, g.items.length]), [['critical', 'Critical', 1], ['important', 'Important', 1]])
  assert.deepEqual([findingLocation({ file: 'a.ts', line: 3 }), findingLocation({ file: 'a.ts', line: null }), findingLocation({ file: '' })], ['a.ts:3', 'a.ts', ''])
})

test('a node visited twice: only its latest pass shows, each record reads its own pass; a negative pass is dropped', () => {
  const run = {
    steps: [rec('t', 'trigger.manual'), rec('one', 'action.startAgent'), rec('w', 'logic.wait'), rec('one', 'action.startAgent')],
    findings: [
      f('f1', 'one', 1, 'critical', 'first pass critical'),
      f('f2', 'one', 1, 'minor', 'first pass minor'),
      f('f3', 'one', 3, 'important', 'second pass important'),
      f('f4', 'one', -1, 'critical', 'bad pass')
    ]
  }
  const latest = findingsOf(run, 'one')
  assert.deepEqual([latest.critical, latest.important, latest.minor, latest.total], [0, 1, 0, 1])
  assert.deepEqual(latest.items.map((i) => i.title), ['second pass important'])
  assert.deepEqual(findingsAt(run, 1).items.map((i) => i.title), ['first pass critical', 'first pass minor'])
  assert.deepEqual(findingsToWork(run, ['one'], [...FINDING_SEVERITIES], 4000).map((x) => x.title), ['second pass important'])
})

test('findingsToWork: the from steps\' latest passes, the chosen severities, reported by the step\'s start; most severe first, then report order', () => {
  const run = {
    steps: [rec('t', 'trigger.manual'), rec('a', 'action.startAgent'), rec('b'), rec('a', 'action.startAgent')],
    findings: [
      f('f1', 'a', 1, 'critical', 'old pass of a'),
      f('f2', 'b', 2, 'important', 'b important'),
      f('f3', 'a', 3, 'minor', 'a minor'),
      f('f4', 'a', 3, 'important', 'a important'),
      f('f5', 'b', 2, 'critical', 'b critical'),
      f('f6', 'b', 2, 'critical', 'too late', { at: 5000 })
    ]
  }
  assert.deepEqual(findingsToWork(run, ['a', 'b'], ['critical', 'important'], 4000).map((x) => x.title), ['b critical', 'b important', 'a important'])
  assert.deepEqual(findingsToWork(run, ['a'], ['minor'], 4000).map((x) => x.title), ['a minor'])
  assert.deepEqual(findingsToWork(run, ['zz'], [...FINDING_SEVERITIES], 4000), [])
})

test("finding.* values are text: '' for what the agent didn't give; location joins file and line", () => {
  assert.deepEqual(findingValues(f('f1', 'a', 1, 'critical', 'X', { file: 'a.ts', line: 7, detail: 'D' })), { severity: 'critical', title: 'X', detail: 'D', file: 'a.ts', line: '7', location: 'a.ts:7', agent: 'luffy' })
  assert.deepEqual(findingValues(f('f1', 'a', 1, 'minor', 'Y')), { severity: 'minor', title: 'Y', detail: '', file: '', line: '', location: '', agent: 'luffy' })
})

test("report_finding's arguments", () => {
  assert.deepEqual(checkFindingInput({ severity: 'critical', title: '  SQL\n injection ', detail: ' d ', file: ' src/a.ts ', line: 4 }), { ok: true, value: { severity: 'critical', title: 'SQL injection', detail: 'd', file: 'src/a.ts', line: 4 } })
  assert.deepEqual(checkFindingInput({ severity: 'minor', title: 'T', detail: '', file: '  ' }), { ok: true, value: { severity: 'minor', title: 'T' } })
  const refused = (args) => checkFindingInput(args).message
  assert.equal(refused({ severity: 'urgent', title: 'T' }), 'severity must be critical, important or minor')
  assert.equal(refused({ severity: 'minor', title: '  ' }), 'title is required')
  assert.equal(refused({ severity: 'minor', title: 'x'.repeat(201) }), 'title is longer than 200 characters')
  assert.equal(refused({ severity: 'minor', title: 'T', detail: 3 }), 'detail must be text')
  assert.equal(refused({ severity: 'minor', title: 'T', detail: 'x'.repeat(4001) }), 'detail is longer than 4000 characters')
  assert.equal(refused({ severity: 'minor', title: 'T', file: 'x'.repeat(501) }), 'file is longer than 500 characters')
  assert.equal(refused({ severity: 'minor', title: 'T', line: 0 }), 'line must be a whole number from 1')
  assert.equal(refused({ severity: 'minor', title: 'T', line: 2.5 }), 'line must be a whole number from 1')
  assert.equal(refused({ severity: 'minor', title: 'T', line: 2 ** 53 }), 'line must be a whole number from 1')
  assert.equal(MAX_RUN_FINDINGS, 200)
})

test("Work through findings' label: fixing while it goes on, fixed when it ended, no findings for none", () => {
  const step = (status, outputs, progress) => ({ kind: 'action.workFindings', status, outputs, ...(progress ? { progress } : {}) })
  assert.equal(fixedLabel(step('waiting', { done: 2, total: 7 }, { index: 2, total: 7 })), 'fixing 3 of 7')
  assert.equal(fixedLabel(step('succeeded', { done: 7, total: 7 }, { index: 7, total: 7 })), 'fixed 7 of 7')
  assert.equal(fixedLabel(step('failed', { done: 4, total: 7 }, { index: 4, total: 7 })), 'fixed 4 of 7')
  assert.equal(fixedLabel(step('succeeded', { done: 0, total: 0 }, { index: 0, total: 0 })), 'no findings')
  assert.equal(fixedLabel({ kind: 'action.shell', status: 'succeeded' }), '')
})

// ---- The palette tables ----

test('the palette: Work through findings after Start agents, offered only with workflowFindings; its default, id and line', () => {
  const actions = PALETTE.find((g) => g.group === 'action').kinds
  assert.equal(actions.indexOf('action.workFindings'), actions.indexOf('action.startAgents') + 1)
  const offered = (groups) => groups.find((g) => g.group === 'action')?.kinds ?? []
  assert.equal(offered(paletteGroups(true, true, true, true, true, true, true, true)).includes('action.workFindings'), false)
  assert.equal(offered(paletteGroups(true, true, true, true, true, true, true, true, true)).includes('action.workFindings'), true)
  assert.deepEqual(defaultConfig('action.workFindings', { repositoryIds: [], tagIds: [] }), { from: [], severities: ['critical', 'important'], where: 'new', prompt: WORK_FINDINGS_DEFAULT_PROMPT })
  assert.equal(newNodeId('action.workFindings', []), 'fix1')
  assert.equal(KIND_LINES['action.workFindings'], 'Sends each finding to an agent to fix')
})

// ---- The desktop editor (Task 6) ----

test("the editor's helpers: from and severities toggled, where picked (the other place's settings go)", () => {
  assert.deepEqual(findingFromToggled(['a'], 'b', true), ['a', 'b'])
  assert.deepEqual(findingFromToggled(['a', 'b'], 'a', false), ['b'])
  assert.deepEqual(findingFromToggled(['a'], 'a', true), ['a'])
  assert.deepEqual(severitiesToggled(['important'], 'critical', true), ['critical', 'important'])
  assert.deepEqual(severitiesToggled(['critical', 'important'], 'critical', false), ['important'])
  assert.deepEqual(workFindingsWherePicked({ where: 'new', sessionTypeId: 'fixer', title: 'T', llm: { provider: 'claude' } }, 'step'), { where: 'step', sessionTypeId: undefined, title: undefined, llm: undefined })
  assert.deepEqual(workFindingsWherePicked({ where: 'step', stepFrom: 'team', agent: 'luffy' }, 'new'), { where: 'new', stepFrom: undefined, agent: undefined })
  assert.deepEqual(workFindingsWherePicked({ where: 'new' }, 'step'), { where: 'step' })
})

test("Work through findings' card line", () => {
  assert.equal(nodeSummary(fix()), 'Critical, important from team in a new tab')
  assert.equal(nodeSummary(fix({ from: ['team', 'one'], severities: ['minor'], where: 'step', stepFrom: 'team', agent: 'franky' })), "Minor from team, one in team's tab (franky)")
  assert.equal(nodeSummary(fix({ from: [] })), 'No steps yet')
})

test("the property list: a Start agent's findings; finding.* only in Work through findings' prompt (findingSources lists the steps)", () => {
  const draft = { ...line([team(), node('one', 'action.startAgent', { prompt: 'x' }), fix()]) }
  const paths = scopePaths(scopeForStep(draft, 'fix')).map((p) => p.path)
  assert.ok(paths.includes('steps.team.findings.critical') && paths.includes('steps.one.findings.total') && paths.includes('steps.team.findings.items'))
  assert.equal(paths.some((p) => p.startsWith('finding.')), false)
  assert.deepEqual(findingSources(draft, 'fix'), [{ id: 'team', label: 'Start agents · team' }, { id: 'one', label: 'Start agent · one' }])
})

// ---- The desktop run view (Task 7) ----

test("the run view's rows: a Start agent(s) row's findings by severity and counts; Work through findings' label", () => {
  const run = {
    steps: [
      rec('t', 'trigger.manual'),
      rec('team', 'action.startAgents', { outputs: { agents: { luffy: { sessionId: 's1', status: 'done' } } } }),
      rec('fix', 'action.workFindings', { status: 'waiting', outputs: { done: 1, total: 2, sessionId: 's4' }, progress: { index: 1, total: 2 } })
    ],
    findings: [f('f1', 'team', 1, 'important', 'Port clash'), f('f2', 'team', 1, 'critical', 'SQL injection', { file: 'a.ts', line: 3 })]
  }
  const [, teamRow, fixRow] = stepRows(run)
  assert.equal(teamRow.findingsText, '1 critical, 1 important')
  assert.deepEqual(teamRow.findings.map((g) => [g.label, g.items.map((i) => i.title)]), [['Critical', ['SQL injection']], ['Important', ['Port clash']]])
  assert.equal(fixRow.fixed, 'fixing 2 of 2')
  assert.equal(Object.hasOwn(stepRows({ steps: [rec('team')] })[0], 'findings'), false)
})

test("the run view's Work through findings label: succeeded, failed keeping its place, nothing to fix", () => {
  const fixRow = (extra) => stepRows({ steps: [rec('fix', 'action.workFindings', extra)] })[0]
  assert.equal(fixRow({ outputs: { done: 3, total: 3, sessionId: 's4' }, progress: { index: 3, total: 3, ids: ['f1', 'f2', 'f3'] } }).fixed, 'fixed 3 of 3')
  assert.equal(fixRow({ status: 'failed', error: 'the fixer session ended at finding 3 of 7', outputs: { done: 2, total: 7, sessionId: 's4' }, progress: { index: 2, total: 7 } }).fixed, 'fixed 2 of 7')
  assert.equal(fixRow({ outputs: { done: 0, total: 0 } }).fixed, 'no findings')
})

test("the run view's rows: a loop's second pass shows only its own findings, the first pass keeps its own", () => {
  const run = {
    steps: [rec('t', 'trigger.manual'), rec('team'), rec('fix', 'action.workFindings', { outputs: { done: 1, total: 1 } }), rec('team')],
    findings: [f('f1', 'team', 1, 'critical', 'First round'), f('f2', 'team', 3, 'minor', 'Second round')]
  }
  const rows = stepRows(run)
  assert.deepEqual(rows[1].findings.map((g) => [g.label, g.items.map((i) => i.title)]), [['Critical', ['First round']]])
  assert.equal(rows[3].findingsText, '1 minor')
  assert.deepEqual(rows[3].findings.map((g) => [g.label, g.items.map((i) => i.title)]), [['Minor', ['Second round']]])
})
