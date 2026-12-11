// scripts/pluginsTab.test.mjs — Settings → Plugins: the list's groups and rows, which row is selected, and the detail pane's words.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pluginDetailNote, pluginGroups, pluginRowLine, pluginSwitchLabel, resolveSelection } from '../src/renderer/src/plugins/pluginsTab.ts'

const linear = { id: 'linear', name: 'Linear', status: 'on' }
const voice = { id: 'voice', name: 'Voice summaries', status: 'on' }
const azure = { id: 'azure-devops', name: 'Azure DevOps', status: 'off' }
const gone = { id: 'gone', name: 'Gone', status: 'missing' }

test('pluginRowLine: nothing for an on plugin, where it stands for the others', () => {
  assert.equal(pluginRowLine('on'), null)
  assert.equal(pluginRowLine('off'), 'Off in this project')
  assert.equal(pluginRowLine('missing'), 'Not available on this server')
  assert.equal(pluginRowLine('legacy'), 'Always on · update the server to switch it')
  assert.equal(pluginRowLine('unknown'), null)
})

test('pluginGroups: On, Off, Not available, in that order, each with its count; empty groups left out', () => {
  // voice before linear: rows keep the plugins' own order, they are not sorted
  const groups = pluginGroups([azure, voice, gone, linear], 'Towbook', false)
  assert.deepEqual(groups.map((g) => [g.id, g.heading, g.rows.map((r) => r.id)]), [
    ['on', 'On in Towbook · 2', ['voice', 'linear']],
    ['off', 'Off · 1', ['azure-devops']],
    ['missing', 'Not available · 1', ['gone']]
  ])
  assert.deepEqual(pluginGroups([linear], 'Towbook', false).map((g) => g.id), ['on'])
  assert.deepEqual(pluginGroups([], 'Towbook', false), [])
})

test('pluginGroups: a project with no name yet is "this project"', () => {
  assert.equal(pluginGroups([linear], '', false)[0].heading, 'On in this project · 1')
})

test('pluginGroups: each row carries its line, its control and whether it is dimmed', () => {
  const rows = pluginGroups([linear, azure, gone], 'Towbook', false).flatMap((g) => g.rows)
  assert.deepEqual(rows, [
    { id: 'linear', name: 'Linear', status: 'on', line: null, control: 'switch', dim: false },
    { id: 'azure-devops', name: 'Azure DevOps', status: 'off', line: 'Off in this project', control: 'switch', dim: true },
    { id: 'gone', name: 'Gone', status: 'missing', line: 'Not available on this server', control: 'disabled', dim: true }
  ])
})

test('pluginGroups: a plugin whose status is unknown is not listed', () => {
  assert.deepEqual(pluginGroups([{ id: 'x', name: 'X', status: 'unknown' }, linear], 'Towbook', false).flatMap((g) => g.rows.map((r) => r.id)), ['linear'])
})

test('pluginGroups: a server older than plugins has one group, without switches, and lists only what it runs', () => {
  const old = [{ ...linear, status: 'legacy' }, { ...voice, status: 'missing' }]
  assert.deepEqual(pluginGroups(old, 'Towbook', true), [
    {
      id: 'legacy',
      heading: 'On this server · 1',
      rows: [{ id: 'linear', name: 'Linear', status: 'legacy', line: 'Always on · update the server to switch it', control: 'none', dim: false }]
    }
  ])
  assert.deepEqual(pluginGroups([{ ...voice, status: 'missing' }], 'Towbook', true), [])
})

test('resolveSelection: the chosen row while it is listed, else the first row, else nothing', () => {
  const groups = pluginGroups([azure, linear, voice], 'Towbook', false)
  assert.deepEqual(resolveSelection(groups, { kind: 'plugin', id: 'azure-devops' }), { kind: 'plugin', id: 'azure-devops' })
  assert.deepEqual(resolveSelection(groups, null), { kind: 'plugin', id: 'linear' }, 'the first row of the first group')
  assert.deepEqual(resolveSelection(groups, { kind: 'plugin', id: 'nope' }), { kind: 'plugin', id: 'linear' })
  assert.deepEqual(resolveSelection(groups, { kind: 'theme', id: 'linear' }), { kind: 'plugin', id: 'linear' }, 'a theme with a plugin\'s id is not that plugin')
  assert.equal(resolveSelection([], { kind: 'plugin', id: 'linear' }), null)
})

test('pluginDetailNote: what the detail says in place of a plugin\'s settings', () => {
  assert.equal(pluginDetailNote('on'), null)
  assert.equal(pluginDetailNote('legacy'), null)
  assert.equal(pluginDetailNote('off'), 'Turn it on to set it up for this project.')
  assert.equal(pluginDetailNote('missing'), 'Not available on this server: it may be older than this plugin (update it), or the plugin failed to start there (see its log).')
})

test('pluginSwitchLabel: the detail\'s switch names its scope', () => {
  assert.equal(pluginSwitchLabel('on', 'Towbook'), 'On for Towbook')
  assert.equal(pluginSwitchLabel('off', 'Towbook'), 'Off for Towbook')
  assert.equal(pluginSwitchLabel('on', ''), 'On for this project')
  assert.equal(pluginSwitchLabel('missing', 'Towbook'), 'Not available')
  assert.equal(pluginSwitchLabel('legacy', 'Towbook'), 'Always on')
})

test('a required plugin (plugins A1b): on, its switch locked, its line and words say always on', () => {
  const [group] = pluginGroups([{ id: 'claude', name: 'Claude Code', status: 'on', required: true }, linear], 'Towbook', false)
  assert.deepEqual(group.rows.map((r) => [r.id, r.control, r.line]), [['claude', 'disabled', 'Always on'], ['linear', 'switch', null]])
  assert.equal(pluginSwitchLabel('on', 'Towbook', true), 'Always on')
  assert.equal(pluginDetailNote('on', { required: true }), "Always on: sessions fall back to its agent, so it can't be turned off.")
  assert.equal(pluginDetailNote('on'), null)
})

test('an agent plugin switched off (plugins A2): its agents are hidden for new sessions; running ones keep going', () => {
  assert.equal(pluginDetailNote('off', { offersAgents: true }), 'Its agents are hidden for new sessions in this project. Sessions already running keep going and can restart. Turn it on to use them again.')
  assert.equal(pluginDetailNote('off'), 'Turn it on to set it up for this project.')
})

test('legacy rows on a server that lists plugins (plugins A2): in the On group, always on, no switch', () => {
  // 0.12.0: it lists plugins, but runs the agents in core (no agent plugins, no agentInfo).
  const groups = pluginGroups([{ id: 'claude', name: 'Claude Code', status: 'legacy' }, voice], 'Towbook', false)
  assert.deepEqual(groups.map((g) => [g.id, g.heading, g.rows.map((r) => r.id)]), [['on', 'On in Towbook · 2', ['claude', 'voice']]])
  const [claude, voiceRow] = groups[0].rows
  assert.deepEqual([claude.control, claude.line, claude.dim], ['none', 'Always on · update the server to switch it', false])
  assert.equal(voiceRow.control, 'switch')
  assert.deepEqual(resolveSelection(groups, null), { kind: 'plugin', id: 'claude' }, 'the first row is a legacy one')
  assert.deepEqual(resolveSelection(groups, { kind: 'plugin', id: 'claude' }), { kind: 'plugin', id: 'claude' }, 'a legacy row stays selectable')
  assert.equal(pluginSwitchLabel('legacy', 'Towbook'), 'Always on')
  assert.equal(pluginDetailNote('legacy'), null, 'its settings show')
  // A 0.3–0.10 server: it lists plugins, with GitHub in core.
  const old = pluginGroups([linear, { id: 'github', name: 'GitHub', status: 'legacy' }, azure], 'Towbook', false)
  assert.deepEqual(old.map((g) => [g.id, g.rows.map((r) => [r.id, r.control])]), [
    ['on', [['linear', 'switch'], ['github', 'none']]],
    ['off', [['azure-devops', 'switch']]]
  ])
})

import { installedRow, installedDetail } from '../src/renderer/src/plugins/pluginsTab.ts'

const feat = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'VMs', contract: 1, clientSha256: 'a'.repeat(64), serverSha256: 'c'.repeat(64) }

test('installedRow: what a feature row says before it is allowed, after an update, and when its server half failed', () => {
  assert.equal(installedRow(feat, { allowance: 'notAllowed', serverName: 'Build box' }).line, 'Installed on Build box · not allowed in this app')
  assert.equal(installedRow(feat, { allowance: 'updated', serverName: 'Build box' }).line, 'Updated · allow again')
  assert.equal(installedRow(feat, { allowance: 'allowed', serverName: 'Build box', load: { kind: 'failed', reason: 'boom' } }).line, 'Could not load in this app: boom')
  assert.equal(installedRow(feat, { allowance: 'noClient', serverName: 'Build box', server: { state: 'failed', reason: 'setup threw', linked: false } }).line, 'Failed on the server: setup threw')
  assert.equal(installedRow(feat, { allowance: 'noClient', serverName: 'Build box', server: { state: 'running', linked: true } }).line, 'Server only · linked')
  assert.equal(installedRow(feat, { allowance: 'notAllowed', serverName: '' }).line, 'Installed on this server · not allowed in this app')
})

test('installedRow: the actions a row offers', () => {
  assert.deepEqual(installedRow(feat, { allowance: 'notAllowed', serverName: 's' }).actions, ['allow'])
  assert.deepEqual(installedRow(feat, { allowance: 'updated', serverName: 's' }).actions, ['allow'])
  assert.deepEqual(installedRow(feat, { allowance: 'allowed', serverName: 's', load: { kind: 'failed', reason: 'x' } }).actions, ['reload'])
  assert.deepEqual(installedRow(feat, { allowance: 'noClient', serverName: 's', server: { state: 'failed', reason: 'x', linked: false } }).actions, ['retry'])
  assert.deepEqual(installedRow(feat, { allowance: 'noClient', serverName: 's', server: { state: 'running', linked: false } }).actions, [])
})

test('installedDetail: version line and the server half', () => {
  assert.equal(installedDetail(feat, { state: 'running', linked: true }).version, '1.0.0 · Installed · linked')
  assert.equal(installedDetail(feat, { state: 'running', linked: false }).server, 'Its server half is running.')
  assert.equal(installedDetail(feat, { state: 'failed', reason: 'boom', linked: false }).server, 'Its server half failed: boom')
  assert.equal(installedDetail(feat, { state: 'clientOnly', linked: false }).server, null)
  assert.equal(installedDetail(feat, undefined).server, null)
})

test('resolveSelection: an installed-only row can be chosen, and is the fallback when the groups have none', () => {
  const groups = pluginGroups([linear], 'p', false)
  assert.deepEqual(resolveSelection(groups, { kind: 'plugin', id: 'prapps' }, ['prapps']), { kind: 'plugin', id: 'prapps' })
  assert.deepEqual(resolveSelection(groups, { kind: 'plugin', id: 'gone' }, ['prapps']), { kind: 'plugin', id: 'linear' })
  assert.deepEqual(resolveSelection([], null, ['prapps']), { kind: 'plugin', id: 'prapps' })
  assert.equal(resolveSelection([], null, []), null)
})

import { installedDetailActions, installedServerSuffix } from '../src/renderer/src/plugins/pluginsTab.ts'

const failedS = { state: 'failed', reason: 'setup threw', linked: false }

test('installedRow: Retry is offered whenever the server half failed, with the failure in the line', () => {
  const na = installedRow(feat, { allowance: 'notAllowed', serverName: 'Build box', server: failedS })
  assert.equal(na.line, 'Installed on Build box · not allowed in this app · failed on the server')
  assert.deepEqual(na.actions, ['allow', 'retry'])
  const up = installedRow(feat, { allowance: 'updated', serverName: 'Build box', server: failedS })
  assert.equal(up.line, 'Updated · allow again · failed on the server')
  assert.deepEqual(up.actions, ['allow', 'retry'])
})

test('installedRow: linked shows on every row line', () => {
  const linked = { state: 'running', linked: true }
  assert.equal(installedRow(feat, { allowance: 'notAllowed', serverName: 'B', server: linked }).line, 'Installed on B · not allowed in this app · linked')
  assert.equal(installedRow(feat, { allowance: 'updated', serverName: 'B', server: linked }).line, 'Updated · allow again · linked')
  assert.equal(installedRow(feat, { allowance: 'noClient', serverName: 'B', server: { state: 'failed', reason: 'x', linked: true } }).line, 'Failed on the server: x · linked')
  assert.equal(installedRow(feat, { allowance: 'allowed', serverName: 'B', load: { kind: 'failed', reason: 'boom' }, server: linked }).line, 'Could not load in this app: boom · linked')
  assert.equal(installedRow(feat, { allowance: 'allowed', serverName: 'B', load: { kind: 'loading' }, server: linked }).line, 'Loading… · linked')
  assert.equal(installedRow(feat, { allowance: 'notAllowed', serverName: 'B', server: { state: 'failed', reason: 'x', linked: true } }).line, 'Installed on B · not allowed in this app · linked · failed on the server')
})

test('installedServerSuffix: what a loaded feature row adds to its line', () => {
  assert.equal(installedServerSuffix(undefined), '')
  assert.equal(installedServerSuffix({ state: 'running', linked: false }), '')
  assert.equal(installedServerSuffix({ state: 'running', linked: true }), ' · linked')
  assert.equal(installedServerSuffix({ state: 'failed', linked: true }), ' · linked · failed on the server')
})

test('installedDetailActions: Retry whenever the server half failed, no duplicates', () => {
  assert.deepEqual(installedDetailActions(['allow'], failedS), ['allow', 'retry'])
  assert.deepEqual(installedDetailActions(['retry'], failedS), ['retry'])
  assert.deepEqual(installedDetailActions([], failedS), ['retry'])
  assert.deepEqual(installedDetailActions(['reload'], undefined), ['reload'])
  assert.deepEqual(installedDetailActions([], { state: 'running', linked: false }), [])
})

test('installedRow: a stale load offers Reload and says it is changing on the server', () => {
  const row = installedRow(feat, { allowance: 'allowed', serverName: 'B', load: { kind: 'stale' } })
  assert.equal(row.line, 'Changing on the server…')
  assert.deepEqual(row.actions, ['reload'])
  assert.deepEqual(installedRow(feat, { allowance: 'allowed', serverName: 'B', load: { kind: 'loading' } }).actions, [])
})

import { installedSwitchRow, installedSwitchNote } from '../src/renderer/src/plugins/pluginsTab.ts'

test("installedSwitchRow: an installed-only feature's project switch: working while listed, disabled once missing, none before a welcome", () => {
  const on = installedSwitchRow(feat, 'on')
  assert.equal(on.id, feat.id)
  assert.equal(on.name, feat.name)
  assert.equal(on.status, 'on')
  assert.equal(on.control, 'switch')
  assert.equal(installedSwitchRow(feat, 'off').control, 'switch')
  assert.equal(installedSwitchRow(feat, 'missing').control, 'disabled')
  assert.equal(installedSwitchRow(feat, 'unknown').control, 'none')
})

test("installedSwitchNote: what the switch of an installed-only feature does, by whether its UI can run here", () => {
  const ui = 'On or off here turns its server half on or off for this project. Its UI also needs Allow in this app.'
  assert.equal(installedSwitchNote('notAllowed', 'off'), ui)
  assert.equal(installedSwitchNote('updated', 'on'), ui)
  assert.equal(installedSwitchNote('noClient', 'off'), 'It runs on the server only: on or off here turns it on or off for this project.')
  assert.equal(installedSwitchNote('allowed', 'off'), 'On or off here turns its server half on or off for this project. Its UI shows here once it loads.')
  assert.equal(installedSwitchNote('notAllowed', 'missing'), null)
  assert.equal(installedSwitchNote('notAllowed', 'unknown'), null)
})
