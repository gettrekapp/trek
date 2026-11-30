// scripts/windowLayoutRules.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_GRID, EMPTY_LAYOUTS, parseWindowLayouts } from '../src/main/windowLayoutRules.ts'

const target = (projectId) => ({ kind: 'server', serverEntryId: 'local', projectId })
const screen = (key, over = {}) => ({
  key,
  label: `Screen ${key}`,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 25, width: 1920, height: 1055 },
  scaleFactor: 2,
  primary: true,
  grid: { cols: 6, rows: 4 },
  ...over
})
const setup = (over = {}) => ({
  fingerprint: 'fp',
  name: '1 screen',
  screens: [screen('1')],
  pins: [],
  layouts: [],
  lastSeen: '2026-11-30T00:00:00.000Z',
  ...over
})

test('parseWindowLayouts reads nothing as an empty file', () => {
  assert.deepEqual(parseWindowLayouts(null), EMPTY_LAYOUTS)
  assert.deepEqual(parseWindowLayouts([]), EMPTY_LAYOUTS)
  assert.deepEqual(parseWindowLayouts({ version: 1, setups: 'no' }), EMPTY_LAYOUTS)
})

test('parseWindowLayouts keeps a well-formed setup as it is', () => {
  const pin = { target: target('p1'), spot: { screen: '1', rect: { x: 0, y: 0, w: 0.5, h: 1 } } }
  const layout = { id: 'l1', name: 'Frontend', placements: [pin], isDefault: true, autoApply: true }
  const file = { version: 1, setups: [setup({ pins: [pin], layouts: [layout] })] }
  assert.deepEqual(parseWindowLayouts(file), file)
})

test('parseWindowLayouts drops bad setups, screens, pins and layouts', () => {
  const good = { target: target('p1'), spot: { screen: '1', rect: { x: 0, y: 0, w: 0.5, h: 1 } } }
  const parsed = parseWindowLayouts({
    version: 1,
    setups: [
      setup({
        screens: [screen('1'), { key: '' }, screen('2', { bounds: { x: 'no' } })],
        pins: [
          good,
          { ...good }, // the same target again
          { target: target('p2'), spot: { screen: '1', rect: { x: 0.8, y: 0, w: 0.5, h: 1 } } }, // past the right edge
          { target: target('p3'), spot: { screen: '1', rect: { x: 0, y: 0, w: 0, h: 1 } } }, // no width
          { target: { kind: 'file', path: '/a' }, spot: good.spot },
          null
        ],
        layouts: [{ id: '', name: 'x', placements: [] }, { id: 'l2', name: 7, placements: [] }]
      }),
      { fingerprint: '' },
      setup({ fingerprint: 'fp' }) // the same fingerprint again
    ]
  })
  assert.equal(parsed.setups.length, 1)
  assert.deepEqual(parsed.setups[0].screens.map((s) => s.key), ['1'])
  assert.deepEqual(parsed.setups[0].pins, [good])
  assert.deepEqual(parsed.setups[0].layouts, [])
})

test('parseWindowLayouts keeps only the first default layout of a setup', () => {
  const l = (id) => ({ id, name: id, placements: [], isDefault: true })
  const parsed = parseWindowLayouts({ version: 1, setups: [setup({ layouts: [l('a'), l('b')] })] })
  assert.deepEqual(parsed.setups[0].layouts.map((x) => [x.id, x.isDefault ?? false]), [['a', true], ['b', false]])
})

test('a bad grid reads as the default one', () => {
  const parsed = parseWindowLayouts({ version: 1, setups: [setup({ screens: [screen('1', { grid: { cols: 0, rows: 2.5 } })] })] })
  assert.deepEqual(parsed.setups[0].screens[0].grid, DEFAULT_GRID)
})
