// scripts/workflowTrekSteps.test.mjs — Workflows W6a: Run quick button, Custom tags, Speak, Start agent's session type and Global.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkflow, workflowRefsOf } from '../src/shared/workflows/validate.ts'
import { NODE_DEFS, needsWorktreeOf } from '../src/shared/workflows/registry.ts'

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** trigger → ...steps in a line → end; the manual trigger allows no worktree unless `worktree` */
const line = (steps, { worktree = false } = {}) => {
  const nodes = [node('t', 'trigger.manual', worktree ? {} : { allowNoWorktree: true }), ...steps, node('end', 'logic.end')]
  const edges = nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id))
  return { inputs: [], nodes, edges }
}
const errors = (w, refs) => validateWorkflow(w, refs).filter((p) => p.severity === 'error').map((p) => `${p.nodeId ?? ''}:${p.field ?? ''}:${p.message}`)
const REFS = {
  quickButtons: [{ id: 'qb1', label: 'Linear Plan', text: 'Plan {TICKET} on [branch]' }],
  globalQuickButtons: [{ id: 'gb1', label: 'Request Changes', text: 'Request changes on [pr_url]' }],
  sessionTypes: [{ id: 'st1', name: 'Doctor Chopper', initialMessage: 'Check it' }],
  customTags: [{ id: 'ct1', name: 'My Pr' }, { id: 'ct2', name: 'Review' }]
}

test('the three kinds are known actions with next ports', () => {
  for (const k of ['action.quickButton', 'action.customTags', 'action.speak']) {
    assert.equal(NODE_DEFS[k].group, 'action')
    assert.deepEqual(NODE_DEFS[k].ports({}), ['next'])
  }
  assert.equal(NODE_DEFS['action.quickButton'].label, 'Run quick button')
  assert.equal(NODE_DEFS['action.customTags'].label, 'Custom tags')
  assert.equal(NODE_DEFS['action.speak'].label, 'Speak')
})

test('Run quick button: needs a worktree unless Global; config checks', () => {
  assert.equal(needsWorktreeOf('action.quickButton', { where: 'new' }), true)
  assert.equal(needsWorktreeOf('action.quickButton', { where: 'step' }), true)
  assert.equal(needsWorktreeOf('action.quickButton', { where: 'global' }), false)
  assert.equal(needsWorktreeOf('action.speak', {}), false)
  assert.equal(needsWorktreeOf('action.customTags', {}), true)
  assert.equal(needsWorktreeOf('action.setTag', {}), true)
  // No worktree in a run that allows none: new needs one, global doesn't
  assert.ok(errors(line([node('q', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'x' } })])).some((e) => e.includes('needs a worktree')))
  assert.deepEqual(errors(line([node('q', 'action.quickButton', { buttonId: 'gb1', where: 'global' })])), [])
  assert.ok(errors(line([node('q', 'action.quickButton', { where: 'global' })])).some((e) => e.includes('q:buttonId:Choose a quick button')))
  assert.ok(errors(line([node('q', 'action.quickButton', { buttonId: 'gb1', where: 'elsewhere' })])).some((e) => e.includes('q:where:')))
  assert.ok(errors(line([node('q', 'action.quickButton', { buttonId: 'gb1', where: 'global', timeoutMinutes: 0 })])).some((e) => e.includes('q:timeoutMinutes:')))
})

test('Run quick button: input templates are type-checked; where step needs an earlier session step on every path', () => {
  assert.ok(errors(line([node('q', 'action.quickButton', { buttonId: 'gb1', where: 'global', inputs: { X: '{{ nope }}' } })])).some((e) => e.startsWith('q:inputs.X:')))
  const ok = line([node('a', 'action.startAgent', { prompt: 'go', where: 'global' }), node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'a' })])
  // where: step runs in a's tab; a is Global here, so no worktree is needed for q either
  assert.deepEqual(errors(ok).filter((e) => e.startsWith('q:')), [])
  const qq = line([node('q1', 'action.quickButton', { buttonId: 'gb1', where: 'global' }), node('q2', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'q1' })])
  assert.deepEqual(errors(qq).filter((e) => e.startsWith('q2:')), [])
  const bad = line([node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'end' })])
  assert.ok(errors(bad).some((e) => e.startsWith('q:from:')))
  // Send prompt may now name a Run quick button step
  const sp = line([node('q', 'action.quickButton', { buttonId: 'gb1', where: 'global' }), node('s', 'action.sendPrompt', { from: 'q', prompt: 'more' })])
  assert.deepEqual(errors(sp).filter((e) => e.startsWith('s:')), [])
})

test('Start agent: prompt optional with a session type; where must be worktree or global', () => {
  assert.ok(errors(line([node('a', 'action.startAgent', { prompt: '' })])).some((e) => e.startsWith('a:prompt:')))
  assert.deepEqual(errors(line([node('a', 'action.startAgent', { prompt: '', sessionTypeId: 'st1' })])), [])
  assert.ok(errors(line([node('a', 'action.startAgent', { prompt: 'x', where: 'mars' })])).some((e) => e.startsWith('a:where:')))
  assert.ok(errors(line([node('a', 'action.startAgent', { prompt: 'x', sessionTypeId: '' })])).some((e) => e.startsWith('a:sessionTypeId:')))
})

test('Custom tags: at least one tag, none in both lists, needs a worktree', () => {
  assert.ok(errors(line([node('c', 'action.customTags', { add: [], remove: [] })], { worktree: true })).some((e) => e.startsWith('c:add:')))
  assert.ok(errors(line([node('c', 'action.customTags', { add: ['ct1'], remove: ['ct1'] })], { worktree: true })).some((e) => e.startsWith('c:remove:')))
  assert.ok(errors(line([node('c', 'action.customTags', { add: 'ct1', remove: [] })], { worktree: true })).some((e) => e.startsWith('c:add:')))
  assert.ok(errors(line([node('c', 'action.customTags', { add: [1], remove: [] })], { worktree: true })).includes('c:add:Add must be a list of tags'))
  assert.ok(errors(line([node('c', 'action.customTags', { add: ['ct1'], remove: ['ct2', 2] })], { worktree: true })).includes('c:remove:Remove must be a list of tags'))
  assert.deepEqual(errors(line([node('c', 'action.customTags', { add: ['ct1'], remove: ['ct2'] })], { worktree: true })), [])
  assert.ok(errors(line([node('c', 'action.customTags', { add: ['ct1'], remove: [] })])).some((e) => e.includes('needs a worktree')))
})

test('Speak: text required and type-checked', () => {
  assert.ok(errors(line([node('s', 'action.speak', { text: '' })])).some((e) => e.startsWith('s:text:')))
  assert.ok(errors(line([node('s', 'action.speak', { text: 'Done {{ nope }}' })])).some((e) => e.startsWith('s:text:')))
  assert.deepEqual(errors(line([node('s', 'action.speak', { text: 'Done with {{ trigger.by }}' })])), [])
})

test('references: checked only when refs are given', () => {
  const w = line([
    node('q', 'action.quickButton', { buttonId: 'gone', where: 'global' }),
    node('a', 'action.startAgent', { prompt: '', sessionTypeId: 'gone', where: 'global' })
  ])
  assert.deepEqual(errors(w), [])
  const found = errors(w, REFS)
  assert.ok(found.includes("q:buttonId:that quick button isn't in this project"))
  assert.ok(found.includes("a:sessionTypeId:that session type isn't in this project"))
  // A blank session type is the shape check's problem only
  const blank = errors(line([node('a', 'action.startAgent', { prompt: 'x', sessionTypeId: '  ' })]), REFS).filter((e) => e.startsWith('a:sessionTypeId:'))
  assert.deepEqual(blank, ['a:sessionTypeId:Choose a session type, or none'])
  // where decides the list: a worktree button id isn't a Global button
  assert.ok(errors(line([node('q', 'action.quickButton', { buttonId: 'qb1', where: 'global' })]), REFS).includes("q:buttonId:that quick button isn't in this project"))
})

test('references: a typed Start agent with Wait and no first message from either its Prompt or its type', () => {
  const refs = { ...REFS, sessionTypes: [...REFS.sessionTypes, { id: 'st2', name: 'Quiet', initialMessage: '  ' }, { id: 'st3', name: 'Bare' }] }
  const agent = (config) => errors(line([node('a', 'action.startAgent', config)]), refs).filter((e) => e.startsWith('a:'))
  assert.deepEqual(agent({ prompt: '', sessionTypeId: 'st3', wait: true }), ['a:prompt:Bare has no first message: give a Prompt, or turn off Wait'])
  assert.deepEqual(agent({ prompt: ' ', sessionTypeId: 'st2', wait: true }), ['a:prompt:Quiet has no first message: give a Prompt, or turn off Wait'])
  assert.deepEqual(agent({ sessionTypeId: 'st3', wait: true }), ['a:prompt:Bare has no first message: give a Prompt, or turn off Wait'], 'no prompt key')
  assert.deepEqual(agent({ prompt: '', sessionTypeId: 'st3' }), [], 'no Wait: it may start with no message')
  assert.deepEqual(agent({ prompt: 'go', sessionTypeId: 'st3', wait: true }), [], 'a Prompt')
  assert.deepEqual(agent({ prompt: '', sessionTypeId: 'st1', wait: true }), [], "the type's first message")
  assert.deepEqual(agent({ prompt: '', sessionTypeId: 'gone', wait: true }), ["a:sessionTypeId:that session type isn't in this project"], 'a missing type is its own problem')
  assert.deepEqual(errors(line([node('a', 'action.startAgent', { prompt: '', sessionTypeId: 'st3', wait: true })])), [], 'not checked without refs')
})

test('workflowRefsOf: session types keep their initialMessage', () => {
  const refs = workflowRefsOf({ sessionTypes: [{ id: 'st1', name: 'A', initialMessage: 'hi' }, { id: 'st2', name: 'B' }] })
  assert.deepEqual(refs.sessionTypes.map((t) => t.initialMessage), ['hi', undefined])
})

test('references: a Run quick button in an earlier step\'s tab picks from that tab\'s list (Global or worktree)', () => {
  const inGlobalAgent = line([node('a', 'action.startAgent', { prompt: 'go', where: 'global' }), node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'a' })])
  assert.deepEqual(errors(inGlobalAgent, REFS), [])
  const wrongList = line([node('a', 'action.startAgent', { prompt: 'go', where: 'global' }), node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'a', inputs: { TICKET: 'x' } })])
  assert.ok(errors(wrongList, REFS).includes("q:buttonId:that quick button isn't in this project"))
  // A chain: q2 runs in q1's tab, which runs in a Global quick button's tab
  const chain = line([
    node('q0', 'action.quickButton', { buttonId: 'gb1', where: 'global' }),
    node('q1', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'q0' }),
    node('q2', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'q1' })
  ])
  assert.deepEqual(errors(chain, REFS), [])
  const inWorktreeAgent = line([node('a', 'action.startAgent', { prompt: 'go' }), node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'a' })], { worktree: true })
  assert.ok(errors(inWorktreeAgent, REFS).includes("q:buttonId:that quick button isn't in this project"))
})

test('references: every {INPUT} filled; an unused input warns', () => {
  const w = (inputs) => line([node('q', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs })], { worktree: true })
  assert.ok(errors(w({}), REFS).includes('q:inputs.TICKET:Fill TICKET: the quick button asks for it'))
  assert.deepEqual(errors(w({ TICKET: '{{ ticket.id }}' }), REFS), [])
  const warns = validateWorkflow(w({ TICKET: 'x', OLD: 'y' }), REFS).filter((p) => p.severity === 'warning').map((p) => `${p.field}:${p.message}`)
  assert.ok(warns.includes("inputs.OLD:the quick button doesn't ask for OLD any more"))
})

test('references: a custom tag no longer in the project warns', () => {
  const w = line([node('c', 'action.customTags', { add: ['ct1', 'gone'], remove: [] })], { worktree: true })
  const warns = validateWorkflow(w, REFS).filter((p) => p.severity === 'warning').map((p) => `${p.field}:${p.message}`)
  assert.ok(warns.includes("add:a tag isn't in this project any more (gone)"))
})

// Task 2: a quick button's text, filled on the server as the desktop fills it.
import { quickButtonListOf, quickButtonOf, quickButtonText, globalTabText, repoPathFor } from '../src/shared/workflows/quickButton.ts'

const qbProject = {
  id: 'p1', name: 'Demo',
  settings: {
    terminalButtons: [{ id: 'qb1', label: 'Linear Plan', text: 'Plan {TICKET} on [branch] ([ticket], [labels], [workflow_tag]) [session_id] [unknown] [date]' }],
    globalTerminalButtons: [{ id: 'gb1', label: 'Request Changes', text: 'Changes for [pr_number] in [project_name]' }],
    worktreeTags: [{ id: 'In Progress', name: 'In Progress', color: '#fff' }],
    customTags: [{ id: 'ct1', name: 'My Pr', color: '#fff' }]
  },
  repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: { 'eng-7': { tag: 'In Progress', customTags: ['ct1'], ticket: 'ENG-7', pr: 'https://github.com/a/b/pull/12' } },
    worktrees: [{ id: 'wt1', name: 'eng-7', path: '/w/eng-7', branch: 'eng-7', isMain: false, loaded: true, sessions: [] }] }]
}
const at = new Date(2026, 11, 5, 9, 30)

test('quickButtonOf: by list; undefined when gone', () => {
  assert.equal(quickButtonOf(qbProject.settings, 'worktree', 'qb1')?.label, 'Linear Plan')
  assert.equal(quickButtonOf(qbProject.settings, 'global', 'qb1'), undefined)
  assert.equal(quickButtonOf(qbProject.settings, 'global', 'gb1')?.label, 'Request Changes')
  assert.equal(quickButtonOf({}, 'worktree', 'qb1'), undefined)
})

test('quickButtonListOf: Global for a Global step or a step chain ending in one; else the worktree list', () => {
  const nodes = [
    node('ag', 'action.startAgent', { prompt: 'x', where: 'global' }),
    node('aw', 'action.startAgent', { prompt: 'x' }),
    node('qg', 'action.quickButton', { where: 'global' }),
    node('qn', 'action.quickButton', { where: 'new' }),
    node('qd', 'action.quickButton', {}),
    node('s1', 'action.quickButton', { where: 'step', from: 'ag' }),
    node('s2', 'action.quickButton', { where: 'step', from: 's1' }),
    node('s3', 'action.quickButton', { where: 'step', from: 'aw' }),
    node('s4', 'action.quickButton', { where: 'step', from: 'qg' }),
    node('s5', 'action.quickButton', { where: 'step', from: 'qn' }),
    node('s6', 'action.quickButton', { where: 'step', from: 'gone' }),
    node('s7', 'action.quickButton', { where: 'step' }),
    node('c1', 'action.quickButton', { where: 'step', from: 'c2' }),
    node('c2', 'action.quickButton', { where: 'step', from: 'c1' }),
    node('self', 'action.quickButton', { where: 'step', from: 'self' }),
    node('t', 'trigger.manual'),
    node('s8', 'action.quickButton', { where: 'step', from: 't' })
  ]
  const list = (id) => quickButtonListOf(nodes, nodes.find((n) => n.id === id))
  for (const id of ['qg', 's1', 's2', 's4']) assert.equal(list(id), 'global', id)
  for (const id of ['qn', 'qd', 's3', 's5', 's6', 's7', 'c1', 'self', 's8']) assert.equal(list(id), 'worktree', id)
})

test('quickButtonText: inputs and builtins from the run; session builtins from the target tab; an unknown [name] stays as text', () => {
  const text = quickButtonText({
    project: qbProject, text: qbProject.settings.terminalButtons[0].text, inputs: { TICKET: 'ENG-7' },
    subject: { repositoryId: 'r1', worktreeId: 'wt1' }, session: { id: 'term9', title: 'Plan', agentSessionId: 'abc' }, agent: 'Claude',
    ticketUrl: () => 'https://linear.app/x/issue/ENG-7', now: at
  })
  assert.equal(text, 'Plan ENG-7 on eng-7 (ENG-7, My Pr, In Progress) abc [unknown] 2026-12-05')
})

test('quickButtonText: the worktree tab and branch builtins; ticket_url through the trackers', () => {
  const text = quickButtonText({
    project: qbProject, text: '[worktree_terminal_id] [worktree_session_title] [terminal_id] [pr_number] [ticket_url] [worktree_path] [repo_name] [agent]', inputs: {},
    subject: { repositoryId: 'r1', worktreeId: 'wt1' }, session: { id: 'term9', title: 'Plan', inWorktree: true }, agent: 'Claude',
    ticketUrl: (id) => `https://linear.app/x/issue/${id}`, now: at
  })
  assert.equal(text, 'term9 Plan term9 12 https://linear.app/x/issue/ENG-7 /w/eng-7 app Claude')
})

test('quickButtonText: a Global target tab fills the session builtins but not the worktree tab\'s', () => {
  const text = quickButtonText({
    project: qbProject, text: '[worktree_terminal_id]|[worktree_session_title]|[worktree_session_id]|[terminal_id]|[session_title]|[branch]', inputs: {},
    subject: { repositoryId: 'r1', worktreeId: 'wt1' }, session: { id: 'g1', title: 'Global one', agentSessionId: 'abc' }, agent: 'Claude',
    ticketUrl: () => null, now: at
  })
  assert.equal(text, '|||g1|Global one|eng-7')
})

test('quickButtonText: Global, no subject, no session', () => {
  const text = quickButtonText({ project: qbProject, text: 'Changes for [pr_number] in [project_name] [branch]', inputs: {}, subject: null, session: null, agent: 'Claude', ticketUrl: () => null, now: at })
  assert.equal(text, 'Changes for  in Demo ')
})

test("2c-2a: [repo_path] of a worker row is the worker's clone; repoPathFor; globalTabText names the worker", () => {
  const row = { id: 'kw', name: 'mac', path: '/mac/w/eng-7', branch: 'eng-7', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' }, serverRepoPath: '/mac/repo' }
  const onMac = { ...qbProject, repositories: [{ ...qbProject.repositories[0], worktrees: [row] }] }
  const text = quickButtonText({ project: onMac, text: '[repo_path] [worktree_path] [branch]', inputs: {}, subject: { repositoryId: 'r1', worktreeId: 'kw' }, session: null, agent: '', ticketUrl: () => null, now: at })
  assert.equal(text, '/mac/repo /mac/w/eng-7 eng-7')
  assert.equal(repoPathFor({ path: '/repo' }, undefined), '/repo')
  assert.equal(repoPathFor({ path: '/repo' }, { server: { id: 'wk1' } }), '/repo', "a row without the clone path (an older home's): the repository's")
  assert.equal(repoPathFor({ path: '/repo' }, row), '/mac/repo')
  assert.equal(globalTabText('do it', row), '(paths are on mac-mini)\ndo it')
  assert.equal(globalTabText('do it', { id: 'wt1' }), 'do it')
  assert.equal(globalTabText('do it', undefined), 'do it')
})
