// scripts/backendFeatures.test.mjs — the feature sets a window backend reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FEATURE_NAMES,
  NO_FEATURES,
  V2_FEATURES,
  globalPanelMode,
  v2Features
} from '../src/renderer/src/backendFeatures.ts'

test('both sets name exactly the known features', () => {
  const names = [...FEATURE_NAMES].sort()
  assert.deepEqual(Object.keys(NO_FEATURES).sort(), names)
  assert.deepEqual(Object.keys(V2_FEATURES).sort(), names)
  assert.equal(new Set(FEATURE_NAMES).size, FEATURE_NAMES.length)
})

test('an empty window has no feature (4e: no file windows)', () => {
  for (const name of FEATURE_NAMES) assert.equal(NO_FEATURES[name], false, name)
})

test('a server window can have settings editing, the Global panel, the server\'s features and this machine\'s', () => {
  const on = FEATURE_NAMES.filter((name) => V2_FEATURES[name])
  assert.deepEqual(on, ['docker', 'stacks', 'skills', 'prWatch', 'review', 'moveWorktree', 'reveal', 'openInEditor', 'promote', 'ui', 'automations', 'tasks', 'workflows', 'workflowDecide', 'workflowRequest', 'workflowTriggers', 'workflowWrites', 'workflowTicketTrigger', 'workflowData', 'workflowTrekSteps', 'workflowPrimary', 'workflowAgents', 'workflowFindings', 'workflowExtras', 'workflowReviewLoops', 'workflowReadTicket', 'workflowStepApproval', 'workflowSessionReuse', 'automationWorkflows', 'workflowBoard', 'workflowTicketAssignee', 'workflowSubruns', 'workflowRunHandling', 'stackLimit', 'portForward', 'history', 'projectHistory', 'mcpTools', 'settingsEdit', 'globalPanel', 'prResolve', 'agentUsage', 'worker', 'serverLabels', 'workerWorkflows'])
})

test('worker servers follow worker (1b)', () => {
  assert.equal(v2Features(['worker']).worker, true)
  assert.equal(v2Features([]).worker, false)
  assert.equal(v2Features(['move', 'mcp']).worker, false)
})

test('server labels follow serverLabels (L), not worker', () => {
  assert.equal(v2Features(['serverLabels']).serverLabels, true)
  assert.equal(v2Features(['worker']).serverLabels, false)
  assert.equal(v2Features([]).serverLabels, false)
})

test('moving a worktree to another server follows move (5d)', () => {
  assert.equal(v2Features(['move']).moveWorktree, true)
  assert.equal(v2Features(['review', 'mcp']).moveWorktree, false)
})

test('telling the server what the window shows follows ui', () => {
  assert.equal(v2Features(['ui']).ui, true)
  assert.equal(v2Features(['promote', 'mcp']).ui, false)
  assert.equal(v2Features(undefined).ui, false)
})

test('promote to primary and its reverse follow promote (5e)', () => {
  assert.equal(v2Features(['promote']).promote, true)
  assert.equal(v2Features(['move', 'review', 'mcp']).promote, false)
})

test('the Changes tab review follows review (5c-2): an older server has only the branch view', () => {
  assert.equal(v2Features(['review']).review, true)
  assert.equal(v2Features(['mcp', 'linear', 'voice', 'skills', 'local'], { localEntry: true }).review, false)
})

test('the pull request watch follows prWatch (5c-1): listed only while gh is signed in on the server', () => {
  assert.equal(v2Features(['prWatch']).prWatch, true)
  assert.equal(v2Features(['mcp', 'local', 'linear'], { localEntry: true }).prWatch, false)
})

test("asking the server for a PR's head branch follows prResolve (plugins P3)", () => {
  assert.equal(v2Features(['prResolve']).prResolve, true)
  assert.equal(v2Features(['prWatch', 'mcp']).prResolve, false)
})

test('v2 features are the ceiling AND the welcome capabilities; settings need none', () => {
  const on = (caps, options) => FEATURE_NAMES.filter((name) => v2Features(caps, options)[name])
  assert.deepEqual(on(['mcp']), ['settingsEdit', 'globalPanel'])
  assert.deepEqual(on([]), ['settingsEdit'])
  // Before the first welcome there are no capabilities.
  assert.deepEqual(on(undefined), ['settingsEdit'])
  // A capability the ceiling has off turns nothing on.
  assert.deepEqual(on(['mcp', 'bot', 'moveWorktree']), ['settingsEdit', 'globalPanel'])
})

test('skills are the server\'s (5b): they follow their capability, on any server (voice and Linear are plugins)', () => {
  const on = (caps, options) => ['skills'].filter((name) => v2Features(caps, options)[name])
  assert.deepEqual(on(['linear', 'voice', 'skills']), ['skills'])
  assert.deepEqual(on(['linear']), [])
  // A server older than 5b: none, even on the Local entry with `local`.
  assert.deepEqual(on(['mcp', 'local', 'docker'], { localEntry: true }), [])
})

test("docker and stacks run on the server's machine: each follows its own capability, on any server (5a); env is the plugin's (plugins E3)", () => {
  const on = (caps, options) => ['docker', 'stacks'].filter((name) => v2Features(caps, options)[name])
  assert.deepEqual(on(['mcp', 'docker', 'env', 'stacks']), ['docker', 'stacks'])
  assert.deepEqual(on(['docker']), ['docker'])
  assert.deepEqual(on(['mcp', 'local'], { localEntry: true }), [])
  assert.equal(FEATURE_NAMES.includes('env'), false)
})

const MACHINE = ['reveal', 'openInEditor']
const SERVER_MACHINE = ['mcp', 'docker', 'stacks', 'linear', 'voice', 'skills']

test("the Local entry's server, welcomed with `local`, has this machine's features too", () => {
  const on = (caps, options) => FEATURE_NAMES.filter((name) => v2Features(caps, options)[name])
  assert.deepEqual(on([...SERVER_MACHINE, 'local'], { localEntry: true }), [
    'docker',
    'stacks',
    'skills',
    'reveal',
    'openInEditor',
    'settingsEdit',
    'globalPanel'
  ])
  // Never the bot, moving worktrees or promote (phase 5).
  for (const name of ['bot', 'moveWorktree', 'promote']) assert.equal(v2Features([...SERVER_MACHINE, 'local'], { localEntry: true })[name], false, name)
})

test("this machine's features need both the Local entry and the `local` capability", () => {
  const any = (caps, options) => MACHINE.filter((name) => v2Features(caps, options)[name])
  // A saved entry whose server says `local` (a tunnel to another machine's Local server): its paths are not on this disk.
  assert.deepEqual(any([...SERVER_MACHINE, 'local']), [])
  assert.deepEqual(any([...SERVER_MACHINE, 'local'], { localEntry: false }), [])
  // The Local entry before its welcome, or a server there that is not a Local one.
  assert.deepEqual(any(undefined, { localEntry: true }), [])
  assert.deepEqual(any(SERVER_MACHINE, { localEntry: true }), [])
})

test('the same capabilities give the same object, so a React snapshot read is stable', () => {
  assert.equal(v2Features(['mcp']), v2Features(['mcp']))
  assert.equal(v2Features([]), v2Features(undefined))
  assert.notEqual(v2Features(['mcp']), v2Features([]))
  assert.equal(v2Features(['local', 'mcp'], { localEntry: true }), v2Features(['mcp', 'local'], { localEntry: true }))
  assert.notEqual(v2Features(['mcp', 'local'], { localEntry: true }), v2Features(['mcp', 'local']))
})

test('the Global panel without its capability shows the sessions it has, read-only, and hides when there are none', () => {
  assert.equal(globalPanelMode(v2Features(['mcp']), 0), 'full')
  assert.equal(globalPanelMode(v2Features([]), 2), 'readOnly')
  assert.equal(globalPanelMode(v2Features([]), 0), 'hidden')
})

test('automations follow the automations capability', () => {
  assert.equal(v2Features(['automations']).automations, true)
  assert.equal(v2Features(['mcp', 'review']).automations, false)
})

test('tasks follow the tasks capability', () => {
  assert.equal(v2Features(['tasks']).tasks, true)
  assert.equal(v2Features([]).tasks, false)
})

test('workflows follow the workflows capability', () => {
  assert.equal(v2Features(['workflows']).workflows, true)
  assert.equal(v2Features(['tasks']).workflows, false)
})

test('Decide steps follow workflowDecide (W2a): a W1 server rejects their kind', () => {
  assert.equal(v2Features(['workflows', 'workflowDecide']).workflowDecide, true)
  assert.equal(v2Features(['workflows']).workflowDecide, false)
})

test('history needs the history capability', () => {
  assert.equal(v2Features(['history']).history, true)
  assert.equal(v2Features([]).history, false)
})

test('the History page needs the projectHistory capability', () => {
  assert.equal(v2Features(['history', 'projectHistory']).projectHistory, true)
  assert.equal(v2Features(['history']).projectHistory, false)
  assert.equal(v2Features([]).projectHistory, false)
})

test('Request decision steps follow workflowRequest (W2b): an older server rejects their kind', () => {
  assert.equal(v2Features(['workflows', 'workflowDecide', 'workflowRequest']).workflowRequest, true)
  assert.equal(v2Features(['workflows', 'workflowDecide']).workflowRequest, false)
})

test('event triggers follow workflowTriggers (W3a): an older server refuses their kinds and has no test events or workflow.resolveMissed', () => {
  assert.equal(v2Features(['workflows', 'workflowTriggers']).workflowTriggers, true)
  assert.equal(v2Features(['workflows', 'workflowDecide', 'workflowRequest']).workflowTriggers, false)
  assert.equal(v2Features(undefined).workflowTriggers, false)
})

test('ticket and PR writes follow workflowWrites (W3b): an older server refuses the two steps and the review events', () => {
  assert.equal(v2Features(['workflows', 'workflowWrites']).workflowWrites, true)
  assert.equal(v2Features(['workflows', 'workflowDecide', 'workflowRequest', 'workflowTriggers']).workflowWrites, false)
  assert.equal(v2Features(undefined).workflowWrites, false)
})

test('the Trek steps follow workflowTrekSteps (W6a): an older server refuses them', () => {
  assert.equal(v2Features(['workflows', 'workflowTrekSteps']).workflowTrekSteps, true)
  assert.equal(v2Features(['workflows', 'workflowData']).workflowTrekSteps, false)
  assert.equal(v2Features(undefined).workflowTrekSteps, false)
})

test('the PR trigger\'s opened event follows workflowData (W5): an older server refuses it', () => {
  assert.equal(v2Features(['workflows', 'workflowTriggers', 'workflowWrites', 'workflowTicketTrigger', 'workflowData']).workflowData, true)
  assert.equal(v2Features(['workflows', 'workflowTriggers', 'workflowWrites', 'workflowTicketTrigger']).workflowData, false)
  assert.equal(v2Features(undefined).workflowData, false)
})

test('the ticket trigger follows workflowTicketTrigger (W3c): an older server refuses trigger.ticket and its test event', () => {
  assert.equal(v2Features(['workflows', 'workflowTriggers', 'workflowWrites', 'workflowTicketTrigger']).workflowTicketTrigger, true)
  assert.equal(v2Features(['workflows', 'workflowTriggers', 'workflowWrites']).workflowTicketTrigger, false)
  assert.equal(v2Features(undefined).workflowTicketTrigger, false)
})

test('Promote and Return from primary follow workflowPrimary (W6b): an older server refuses them', () => {
  assert.equal(v2Features(['workflows', 'workflowPrimary']).workflowPrimary, true)
  assert.equal(v2Features(['workflows', 'workflowTrekSteps']).workflowPrimary, false)
  assert.equal(v2Features(undefined).workflowPrimary, false)
})

test('Start agents follows workflowAgents (W7a): an older server refuses it', () => {
  assert.equal(v2Features(['workflows', 'workflowAgents']).workflowAgents, true)
  assert.equal(v2Features(['workflows', 'workflowPrimary']).workflowAgents, false)
  assert.equal(v2Features(undefined).workflowAgents, false)
})

test('Work through findings follows workflowFindings (W7b): an older server refuses it', () => {
  assert.equal(v2Features(['workflows', 'workflowFindings']).workflowFindings, true)
  assert.equal(v2Features(['workflows', 'workflowAgents']).workflowFindings, false)
  assert.equal(v2Features(undefined).workflowFindings, false)
})

test('Session reuse and Close sessions follow workflowSessionReuse: an older server refuses them', () => {
  assert.equal(v2Features(['workflows', 'workflowSessionReuse']).workflowSessionReuse, true)
  assert.equal(v2Features(['workflows', 'workflowStepApproval']).workflowSessionReuse, false)
  assert.equal(v2Features(undefined).workflowSessionReuse, false)
})

test('Read ticket follows workflowReadTicket: an older server refuses it', () => {
  assert.equal(v2Features(['workflows', 'workflowReadTicket']).workflowReadTicket, true)
  assert.equal(v2Features(['workflows', 'workflowExtras']).workflowReadTicket, false)
  assert.equal(v2Features(undefined).workflowReadTicket, false)
})

test('the canvas board (notes and frames) follows workflowBoard: an older server drops them on save', () => {
  assert.equal(v2Features(['workflows', 'workflowBoard']).workflowBoard, true)
  assert.equal(v2Features(['workflows', 'workflowStepApproval']).workflowBoard, false)
  assert.equal(v2Features(undefined).workflowBoard, false)
})

test('the Global tab quick button and the ticket trigger for any ticket follow workflowExtras (W7c): an older server refuses them', () => {
  assert.equal(v2Features(['workflows', 'workflowExtras']).workflowExtras, true)
  assert.equal(v2Features(['workflows', 'workflowFindings']).workflowExtras, false)
  assert.equal(v2Features(undefined).workflowExtras, false)
})

test('the Usage tab needs the agentUsage capability', () => {
  assert.equal(v2Features(['agentUsage']).agentUsage, true)
  assert.equal(v2Features(['agentInfo']).agentUsage, false)
})

test('worker workflows follow workerWorkflows (2c-1)', () => {
  assert.equal(v2Features(['workerWorkflows']).workerWorkflows, true)
  assert.equal(v2Features(['serverLabels']).workerWorkflows, false, 'a phase-L home still refuses workflow.run on worker rows')
})

test('run handling (Pause, step actions, Run from here) follows workflowRunHandling: an older server has no workflowRun.pause', () => {
  assert.equal(v2Features(['workflows', 'workflowRunHandling']).workflowRunHandling, true)
  assert.equal(v2Features(['workflows', 'workflowSubruns']).workflowRunHandling, false)
  assert.equal(v2Features(undefined).workflowRunHandling, false)
})
