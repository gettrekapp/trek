// scripts/workflowLayout.test.mjs — the Workflows page's frame rules (src/renderer/src/workflowLayout.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { CANVAS_MIN, DEFAULT_LAYOUT, SIDE_PANEL_DEFAULT, SIDE_PANEL_MIN, parseLayout, runsLabel, sidePanelMax, sidePanelWidth, statusPill } from '../src/renderer/src/workflowLayout.ts'

test('sidePanelWidth: the stored width, within the minimum and what the canvas leaves', () => {
  assert.equal(sidePanelWidth(400, 1200, 'edit'), 400)
  assert.equal(sidePanelWidth(100, 1200, 'edit'), SIDE_PANEL_MIN)
  assert.equal(sidePanelWidth(900, 1000, 'edit'), 1000 - CANVAS_MIN)
  assert.equal(sidePanelWidth(400.6, 1200, 'edit'), 401)
})

test('sidePanelWidth: nothing stored is the mode default; a tiny room still gives the minimum', () => {
  assert.equal(sidePanelWidth(NaN, 1200, 'edit'), SIDE_PANEL_DEFAULT.edit)
  assert.equal(sidePanelWidth(0, 1200, 'runs'), SIDE_PANEL_DEFAULT.runs)
  assert.equal(sidePanelWidth(400, 300, 'edit'), SIDE_PANEL_MIN)
})

test('sidePanelMax: what the canvas leaves, never under the panel minimum', () => {
  assert.equal(sidePanelMax(1200), 1200 - CANVAS_MIN)
  assert.equal(sidePanelMax(1000.4), 1000 - CANVAS_MIN)
  assert.equal(sidePanelMax(300), SIDE_PANEL_MIN)
  assert.equal(sidePanelMax(Infinity), Infinity)
})

test('statusPill: errors first, then off, then warnings, then ready', () => {
  assert.deepEqual(statusPill(2, 1, true), { kind: 'problems', text: '⚠ 2 problems, 1 warning', line: 'It can’t run until they are fixed.' })
  assert.deepEqual(statusPill(1, 0, false), { kind: 'problems', text: '⚠ 1 problem', line: 'It can’t run until it is fixed.' })
  assert.deepEqual(statusPill(0, 2, false), { kind: 'off', text: 'Off', line: 'It is off, so it can’t run.' })
  assert.deepEqual(statusPill(0, 1, true), { kind: 'warnings', text: '1 warning', line: 'It can run.' })
  assert.deepEqual(statusPill(0, 0, true), { kind: 'ready', text: 'Ready', line: 'It can run.' })
})

test('runsLabel: waiting runs first, then running ones, else plain', () => {
  assert.equal(runsLabel([]), 'Runs')
  assert.equal(runsLabel([{ status: 'running' }, { status: 'queued' }]), 'Runs · 2 running')
  assert.equal(runsLabel([{ status: 'running' }, { status: 'waiting' }]), 'Runs · 1 waiting')
  assert.equal(runsLabel([{ status: 'succeeded' }]), 'Runs')
})

test('parseLayout: what was stored, with defaults for anything missing or wrong', () => {
  assert.deepEqual(parseLayout(null), DEFAULT_LAYOUT)
  assert.deepEqual(parseLayout('not json'), DEFAULT_LAYOUT)
  assert.deepEqual(parseLayout('{"listCollapsed":true,"width":{"edit":500}}'), {
    listCollapsed: true,
    panelCollapsed: false,
    width: { edit: 500, runs: SIDE_PANEL_DEFAULT.runs }
  })
  assert.deepEqual(parseLayout('{"panelCollapsed":"yes","width":{"edit":"wide"}}'), DEFAULT_LAYOUT)
})
