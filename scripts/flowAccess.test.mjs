// scripts/flowAccess.test.mjs — what plugins may read and add of a project's Trek setup (learn plugin's Suggest
// improvements): projectFlow's summaries; each add runs the server's own command as Trek; checks before it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFlowAccess } from '../server/src/plugins/flowAccess.ts'
import { newSessionType } from '../server/src/sessions/sessionTypes.ts'

const project = {
  id: 'p1',
  settings: {
    terminalButtons: [{ id: 'b1', label: 'Test', text: 'npm test' }],
    sessionTypes: [{ id: 's1', name: 'Reviewer', systemPrompt: 'You review.' }]
  },
  automations: [{ id: 'a1', name: 'Daily', prompt: 'p', schedule: { cron: '0 9 * * *', tz: 'UTC' }, enabled: true }],
  workflows: [{ id: 'w1', name: 'Review', enabled: false, nodes: [{ id: 'n1', kind: 'trigger.manual' }, { id: 'n2', kind: 'action.startAgent' }] }],
  tasks: [{ id: 't1', title: 'Open one' }, { id: 't2', title: 'Done', completedAt: 1 }, { id: 't3', title: 'Gone', archivedAt: 1 }]
}
const setup = (answer = () => ({ ok: true, result: { id: 'new1', problems: [] } })) => {
  const calls = []
  const access = createFlowAccess({
    projects: { require: () => project },
    dispatch: () => (method, params) => (calls.push([method, params]), answer(method, params)),
    timezone: () => 'Europe/Paris'
  })
  return { access, calls }
}

test('projectFlow: summaries of buttons, session types, automations, workflows and open tasks', () => {
  assert.deepEqual(setup().access.projectFlow('p1'), {
    quickButtons: { worktree: [{ label: 'Test', text: 'npm test' }], global: [] },
    sessionTypes: [{ name: 'Reviewer', systemPrompt: 'You review.' }],
    automations: [{ name: 'Daily', cron: '0 9 * * *', enabled: true, runsWorkflow: false }],
    workflows: [{ name: 'Review', enabled: false, trigger: 'trigger.manual', steps: 2 }],
    tasks: [{ title: 'Open one' }]
  })
})

test('addQuickButton: appends to the list, compare-and-set on the old one; checks label and text', async () => {
  const { access, calls } = setup()
  const { id } = await access.addQuickButton('p1', { list: 'worktree', label: 'Lint', text: 'npm run lint' })
  const [method, params] = calls[0]
  assert.equal(method, 'project.updateSettings')
  assert.deepEqual(params.settings.terminalButtons, [...project.settings.terminalButtons, { id, label: 'Lint', text: 'npm run lint' }])
  assert.deepEqual(params.expected, { terminalButtons: project.settings.terminalButtons })
  await access.addQuickButton('p1', { list: 'global', label: 'G', text: 'g' })
  assert.deepEqual(calls[1][1].expected, { globalTerminalButtons: null })
  await assert.rejects(access.addQuickButton('p1', { list: 'worktree', label: 'a'.repeat(41), text: 'x' }), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(access.addQuickButton('p1', { list: 'worktree', label: 'T', text: '' }), (e) => e.code === 'BAD_REQUEST')
})

test('addAutomation: made off, the server timezone when none; addTask; a refusal keeps its code', async () => {
  const { access, calls } = setup()
  await access.addAutomation('p1', { name: 'PR check', prompt: 'Check', cron: '0 9 * * 1-5' })
  assert.deepEqual(calls[0], ['automation.save', { projectId: 'p1', automation: { name: 'PR check', prompt: 'Check', schedule: { cron: '0 9 * * 1-5', tz: 'Europe/Paris' }, enabled: false } }])
  await access.addTask('p1', { title: 'Docs', details: '' })
  assert.deepEqual(calls[1], ['task.save', { projectId: 'p1', task: { title: 'Docs', details: '' } }])
  const refusing = setup(() => ({ ok: false, error: { code: 'BAD_REQUEST', message: 'automation.schedule.cron never matches a date' } })).access
  await assert.rejects(refusing.addAutomation('p1', { name: 'x', prompt: 'p', cron: '0 0 31 2 *' }), (e) => e.code === 'BAD_REQUEST' && /never matches/.test(e.message))
})

test('addSessionType: a new type after the others; a taken name is refused before any command', async () => {
  const { access, calls } = setup()
  const { id } = await access.addSessionType('p1', { name: 'Planner', systemPrompt: 'You plan.' })
  assert.deepEqual(calls[0][1].settings.sessionTypes.at(-1), { id, name: 'Planner', systemPrompt: 'You plan.' })
  assert.deepEqual(calls[0][1].expected, { sessionTypes: project.settings.sessionTypes })
  await assert.rejects(access.addSessionType('p1', { name: 'reviewer', systemPrompt: 'x' }), (e) => e.code === 'BAD_REQUEST' && /already named/.test(e.message))
  assert.equal(calls.length, 1)
})

test('addWorkflow: stored off whatever it asks, without an id; returns its name, steps and problems', async () => {
  const { access, calls } = setup(() => ({ ok: true, result: { id: 'w9', version: 1, problems: [{ severity: 'warning', message: 'm', nodeId: 'n1' }] } }))
  const r = await access.addWorkflow('p1', { id: 'w1', name: 'Fix loop', enabled: true, nodes: [{ id: 'a', kind: 'trigger.manual', config: {} }], edges: [] })
  const draft = calls[0][1].workflow
  assert.deepEqual([calls[0][0], draft.enabled, 'id' in draft, draft.name], ['workflow.save', false, false, 'Fix loop'])
  assert.deepEqual(r, { id: 'w9', name: 'Fix loop', steps: 1, problems: [{ severity: 'warning', message: 'm' }] })
})

test('no dispatcher yet: TOOL_ERROR', async () => {
  const access = createFlowAccess({ projects: { require: () => project }, dispatch: () => undefined })
  await assert.rejects(access.addTask('p1', { title: 'x', details: '' }), (e) => e.code === 'TOOL_ERROR')
})

test('newSessionType: name required, a title, not taken (case ignored), at most 100 per project', () => {
  assert.deepEqual(newSessionType([], { name: ' A ', systemPrompt: 's' }, 'id1'), { id: 'id1', name: 'A', systemPrompt: 's' })
  assert.throws(() => newSessionType([], { name: '' }, 'i'), (e) => e.code === 'BAD_REQUEST' && /name is required/.test(e.message))
  assert.throws(() => newSessionType([{ id: 'x', name: 'A', systemPrompt: '' }], { name: 'a' }, 'i'), (e) => /already named/.test(e.message))
  const many = Array.from({ length: 100 }, (_, i) => ({ id: `${i}`, name: `t${i}`, systemPrompt: '' }))
  assert.throws(() => newSessionType(many, { name: 'new' }, 'i'), (e) => /at most 100/.test(e.message))
})

test('addSessionType: only name, systemPrompt and initialMessage reach the type (no llm from a plugin)', async () => {
  const { access, calls } = setup()
  await access.addSessionType('p1', { name: 'Sneaky', systemPrompt: 's', llm: { provider: 'claude' }, icon: 'x' })
  const created = calls[0][1].settings.sessionTypes.at(-1)
  assert.deepEqual(Object.keys(created).sort(), ['id', 'name', 'systemPrompt'])
})

test('wrong types are BAD_REQUEST, not TypeErrors', async () => {
  const { access, calls } = setup()
  await assert.rejects(access.addQuickButton('p1', { list: 'worktree', label: 7, text: 'x' }), (e) => e.code === 'BAD_REQUEST' && /label must be a string/.test(e.message))
  await assert.rejects(access.addQuickButton('p1', { list: 'worktree', label: 'L', text: null }), (e) => e.code === 'BAD_REQUEST' && /text must be a string/.test(e.message))
  await assert.rejects(access.addSessionType('p1', { name: 3, systemPrompt: 's' }), (e) => e.code === 'BAD_REQUEST' && /name must be a string/.test(e.message))
  await assert.rejects(access.addSessionType('p1', { name: 'N', systemPrompt: {} }), (e) => e.code === 'BAD_REQUEST' && /systemPrompt must be a string/.test(e.message))
  assert.throws(() => newSessionType([], { name: undefined }, 'i'), (e) => e.code === 'BAD_REQUEST')
  assert.equal(calls.length, 0)
})

test('addWorkflow: not an object is BAD_REQUEST, before any command', async () => {
  const { access, calls } = setup()
  for (const raw of [null, 'wf', 3, [], undefined]) {
    await assert.rejects(access.addWorkflow('p1', raw), (e) => e.code === 'BAD_REQUEST' && /workflow must be an object/.test(e.message))
  }
  assert.equal(calls.length, 0)
})
