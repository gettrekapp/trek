// scripts/automationWorkflowsUi.test.mjs — the desktop's helpers for automations that run a workflow
// (automationWorkflows): the editor's workflow and branch choices, the detail's words, Run now's refusal, and the
// shared Run form filled from saved inputs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { automationBranchChoices, automationRun, automationRunGoing, automationWorkflowChoices, automationWorkflowLabel, branchKey, runNowError } from '../src/renderer/src/automations.ts'
import { runFormFrom, runInputsFrom } from '../src/shared/workflows/runs.ts'

const wf = (id, name, kind = 'trigger.manual') => ({ id, name, nodes: [{ id: 'start', kind, config: {} }] })

test('automationWorkflowChoices: the Run by hand workflows, by name', () => {
  const list = [wf('b', 'Beta'), wf('s', 'Scheduled', 'trigger.schedule'), wf('a', 'Alpha')]
  assert.deepEqual(automationWorkflowChoices(list).map((w) => w.id), ['a', 'b'])
  assert.deepEqual(automationWorkflowChoices(undefined), [])
})

test('automationWorkflowLabel: name on branch; a deleted workflow says so', () => {
  const a = { workflow: { workflowId: 'a', worktree: { repoId: 'r1', branch: 'main' } } }
  assert.equal(automationWorkflowLabel(a, [wf('a', 'Alpha')]), 'Alpha on main')
  assert.equal(automationWorkflowLabel({ workflow: { workflowId: 'gone' } }, []), 'a deleted workflow')
  assert.equal(automationWorkflowLabel({}, []), '')
})

test('automationRunGoing: its newest workflow run is among the active runs', () => {
  const a = { workflow: { workflowId: 'a' }, history: [{ outcome: 'failed' }, { outcome: 'ran', workflowRunId: 'r2' }, { outcome: 'ran', workflowRunId: 'r1' }] }
  assert.equal(automationRunGoing(a, [{ id: 'r2' }]), true)
  assert.equal(automationRunGoing(a, [{ id: 'r1' }]), false)
  assert.equal(automationRunGoing({ history: [] }, [{ id: 'r2' }]), false)
})

test('automationBranchChoices: checked-out branches once each, repository named when several; a saved branch not checked out is kept', () => {
  const repos = [{ id: 'r1', name: 'app' }, { id: 'r2', name: 'web' }]
  const worktrees = [
    { worktreeId: 'app', path: '/app', repoId: 'r1', branch: 'main', isMain: true },
    { worktreeId: 'app-f', path: '/app-f', repoId: 'r1', branch: 'feature', isMain: false },
    { worktreeId: 'web', path: '/web', repoId: 'r2', branch: 'main', isMain: true },
    { worktreeId: 'gone', path: '/gone', repoId: 'r1', branch: 'old', isMain: false, prunable: true },
    { worktreeId: 'det', path: '/detached', repoId: 'r1', isMain: false }
  ]
  const choices = automationBranchChoices(worktrees, repos, { repoId: 'r1', branch: 'later' })
  assert.deepEqual(choices.map((c) => c.label), ['app · main', 'app · feature', 'web · main', 'app · later (not checked out)'])
  assert.equal(choices[0].key, branchKey({ repoId: 'r1', branch: 'main' }))
  assert.deepEqual(automationBranchChoices(worktrees.slice(0, 2), repos.slice(0, 1)).map((c) => c.label), ['main', 'feature'])
  // A worker's main checkout on the same branch (at home's path too) is one branch choice, labeled without its server
  const same = [
    { worktreeId: 'km', path: '/app', repoId: 'r1', branch: 'main', isMain: true, worker: { id: 'wk', name: 'Box' } },
    { worktreeId: 'app', path: '/app', repoId: 'r1', branch: 'main', isMain: true }
  ]
  assert.deepEqual(automationBranchChoices(same, repos.slice(0, 1)).map((c) => c.label), ['main'])
})

test('runNowError: only a busy run tab reads as the previous run still working', () => {
  const coded = (code, message) => Object.assign(new Error(message), { code })
  assert.equal(runNowError(coded('CONFLICT', 'Nightly: previous run still working')), 'The previous run is still working')
  assert.equal(runNowError(coded('CONFLICT', 'Checks is already running on this worktree')), undefined)
})

test('runFormFrom: saved inputs back into the Run form, and out again unchanged', () => {
  const defs = [
    { key: 'target', label: 'Target', type: 'string', required: true },
    { key: 'count', label: 'Count', type: 'number', required: false },
    { key: 'deep', label: 'Deep', type: 'boolean', required: false },
    { key: 'env', label: 'Env', type: 'enum', options: ['dev', 'prod'], required: false }
  ]
  const saved = { target: 'api', count: 3, deep: true, env: 'prod' }
  const form = runFormFrom(defs, saved)
  assert.deepEqual(form, { target: 'api', count: '3', deep: true, env: 'prod' })
  assert.deepEqual(runInputsFrom(form, defs), { inputs: saved, errors: {} })
  assert.deepEqual(runFormFrom(defs, undefined), { target: '', count: '', deep: false, env: '' })
})

test('automationRun: its newest workflow run while it goes: paused while that run is paused, else running; null otherwise', () => {
  const a = { workflow: { workflowId: 'a' }, history: [{ outcome: 'ran', workflowRunId: 'r2' }, { outcome: 'ran', workflowRunId: 'r1' }] }
  assert.equal(automationRun(a, [{ id: 'r2', status: 'running' }]), 'running')
  assert.equal(automationRun(a, [{ id: 'r2', status: 'waiting', paused: true }]), 'paused')
  assert.equal(automationRun(a, [{ id: 'r1', status: 'running', paused: true }]), null, 'an older run')
  assert.equal(automationRun({ history: [] }, [{ id: 'r2', status: 'running' }]), null)
  assert.equal(automationRunGoing(a, [{ id: 'r2', status: 'waiting', paused: true }]), true, 'still going')
})
