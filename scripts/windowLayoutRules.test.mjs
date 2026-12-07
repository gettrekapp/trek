// scripts/windowLayoutRules.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_GRID, EMPTY_LAYOUTS, fingerprint, matchSetup, parseWindowLayouts, snapshotScreens, boundsToSpot, spotToBounds, clearPin, ensureSetup, pinWindowAt, pinnedBounds } from '../src/main/windowLayoutRules.ts'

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
const display = (id, x, y, over = {}) => ({
  id,
  label: `D${id}`,
  bounds: { x, y, width: 1920, height: 1080 },
  workArea: { x, y: y + 25, width: 1920, height: 1055 },
  scaleFactor: 1,
  primary: false,
  ...over
})
const laptop = display(1, 0, 0, { primary: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 }, scaleFactor: 2 })
const dellRight = display(2, 1512, 0)

test('fingerprint is the same whatever order the displays come in', () => {
  assert.equal(fingerprint([laptop, dellRight]), fingerprint([dellRight, laptop]))
  assert.notEqual(fingerprint([laptop]), fingerprint([laptop, dellRight]))
  assert.notEqual(fingerprint([laptop, dellRight]), fingerprint([laptop, display(2, -1920, 0)]))
})

test('snapshotScreens keeps a screen’s grid and label from before', () => {
  const before = [{ ...snapshotScreens([dellRight])[0], label: 'Desk', grid: { cols: 8, rows: 4 } }]
  const [shot] = snapshotScreens([dellRight], before)
  assert.deepEqual([shot.key, shot.label, shot.grid], ['2', 'Desk', { cols: 8, rows: 4 }])
  assert.deepEqual(snapshotScreens([laptop])[0].grid, DEFAULT_GRID)
  assert.equal(snapshotScreens([{ ...laptop, label: '' }])[0].label, 'Screen 1')
})

const setupOf = (displays, over = {}) => ({
  fingerprint: fingerprint(displays),
  name: 'x',
  screens: snapshotScreens(displays),
  pins: [],
  layouts: [],
  lastSeen: '2026-11-01T00:00:00.000Z',
  ...over
})

test('matchSetup finds the setup with the same fingerprint, screen keys as they are', () => {
  const desk = setupOf([laptop, dellRight])
  const m = matchSetup([setupOf([laptop]), desk], [dellRight, laptop])
  assert.equal(m.setup, desk)
  assert.equal(m.exact, true)
  assert.deepEqual([...m.screenMap], [['1', '1'], ['2', '2']])
})

test('matchSetup borrows the closest setup when this one is new, by size and place', () => {
  const desk = setupOf([laptop, dellRight])
  // The same two screens, but the Dell has a new display id (another port).
  const now = [laptop, display(9, 1512, 0)]
  const m = matchSetup([desk], now)
  assert.equal(m.exact, false)
  assert.deepEqual([...m.screenMap], [['1', '1'], ['2', '9']])
})

test('matchSetup prefers more matching screens, then the setup seen last', () => {
  const old = setupOf([laptop], { lastSeen: '2026-01-01T00:00:00.000Z' })
  const recent = setupOf([laptop], { fingerprint: 'other', lastSeen: '2026-11-01T00:00:00.000Z' })
  const desk = setupOf([laptop, dellRight])
  const now = [laptop, display(9, 1512, 0)]
  assert.equal(matchSetup([old, recent, desk], now).setup, desk)
  assert.equal(matchSetup([old, recent], [laptop, display(7, -800, 0, { bounds: { x: -800, y: 0, width: 800, height: 600 } })]).setup, recent)
})

test('matchSetup finds nothing when no screen matches', () => {
  assert.equal(matchSetup([setupOf([dellRight, display(3, 1920, 0)])], [laptop]), null)
  assert.equal(matchSetup([], [laptop]), null)
})

const area = { x: 100, y: 50, width: 1200, height: 800 }

test('spotToBounds turns fractions into the work area’s pixels', () => {
  assert.deepEqual(spotToBounds({ x: 0, y: 0, w: 0.5, h: 1 }, area), { x: 100, y: 50, width: 600, height: 800 })
  assert.deepEqual(spotToBounds({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, area), { x: 700, y: 450, width: 600, height: 400 })
})

test('spotToBounds keeps the window minimum, inside the work area', () => {
  const b = spotToBounds({ x: 5 / 6, y: 0.75, w: 1 / 6, h: 0.25 }, area) // 200x200 asked
  assert.deepEqual(b, { x: 100 + 1200 - 480, y: 50 + 800 - 320, width: 480, height: 320 })
  // A work area smaller than the minimum: the window takes all of it.
  assert.deepEqual(spotToBounds({ x: 0, y: 0, w: 1, h: 1 }, { x: 0, y: 0, width: 400, height: 300 }), { x: 0, y: 0, width: 400, height: 300 })
})

const shot = { key: '1', workArea: area, grid: { cols: 6, rows: 4 } }

test('boundsToSpot snaps to the nearest grid lines', () => {
  // 610 wide from x=110: edges at 10/1200 and 620/1200 of the width → cells 0 and 3 of 6.
  assert.deepEqual(boundsToSpot({ x: 110, y: 60, width: 610, height: 790 }, shot), { screen: '1', rect: { x: 0, y: 0, w: 3 / 6, h: 4 / 4 } })
})

test('boundsToSpot gives a window the cells its minimum size needs, and clamps it to the screen', () => {
  // The 1200x800 area at 6x4: a 480x320 minimum needs 3 columns and 2 rows.
  assert.deepEqual(boundsToSpot({ x: 700, y: 450, width: 10, height: 10 }, shot).rect, { x: 3 / 6, y: 2 / 4, w: 3 / 6, h: 2 / 4 })
  assert.deepEqual(boundsToSpot({ x: -5000, y: -5000, width: 100, height: 100 }, shot).rect, { x: 0, y: 0, w: 3 / 6, h: 2 / 4 })
  assert.deepEqual(boundsToSpot({ x: 5000, y: 5000, width: 100, height: 100 }, shot).rect, { x: 3 / 6, y: 2 / 4, w: 3 / 6, h: 2 / 4 })
})

test('a clamped spot round-trips unchanged', () => {
  const spot = boundsToSpot({ x: 5000, y: 5000, width: 100, height: 100 }, shot)
  assert.deepEqual(boundsToSpot(spotToBounds(spot.rect, area), shot), spot)
})

test('spots that abut give bounds that abut', () => {
  const wa = { x: 0, y: 0, width: 2000, height: 1000 }
  const [a, b, c] = [0, 1 / 3, 2 / 3].map((x) => spotToBounds({ x, y: 0, w: 1 / 3, h: 1 }, wa))
  assert.equal(a.x + a.width, b.x)
  assert.equal(b.x + b.width, c.x)
  assert.equal(c.x + c.width, 2000)
})

test('a snapped spot goes back to bounds that snap to the same spot', () => {
  const spot = boundsToSpot({ x: 340, y: 230, width: 500, height: 400 }, shot)
  assert.deepEqual(boundsToSpot(spotToBounds(spot.rect, area), shot), spot)
})

const NOW = '2026-11-30T12:00:00.000Z'

test('ensureSetup adds the connected setup, and refreshes it when it is there', () => {
  const first = ensureSetup(EMPTY_LAYOUTS, [laptop, dellRight], NOW)
  assert.equal(first.file.setups.length, 1)
  assert.deepEqual([first.setup.fingerprint, first.setup.name, first.setup.lastSeen], [fingerprint([laptop, dellRight]), '2 screens', NOW])
  const later = ensureSetup(first.file, [laptop, dellRight], '2026-12-01T00:00:00.000Z')
  assert.equal(later.file.setups.length, 1)
  assert.equal(later.setup.lastSeen, '2026-12-01T00:00:00.000Z')
})

test('a new setup borrows the closest one’s pins and layouts, on the matching screens', () => {
  const pinned = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), { x: 1512, y: 25, width: 960, height: 1055 }, 2, NOW).file
  const now = [laptop, display(9, 1512, 0)]
  const { file, setup } = ensureSetup(pinned, now, NOW)
  assert.equal(file.setups.length, 2)
  assert.deepEqual(setup.pins.map((p) => p.spot.screen), ['9'])
})

test('pinWindowAt pins a window where it is, snapped, and says where that is', () => {
  const { file, bounds } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), { x: 1520, y: 30, width: 950, height: 1040 }, 2, NOW)
  assert.deepEqual(bounds, { x: 1512, y: 25, width: 960, height: 1055 }) // the Dell's left half
  assert.deepEqual(file.setups[0].pins, [{ target: target('p1'), spot: { screen: '2', rect: { x: 0, y: 0, w: 0.5, h: 1 } } }])
  assert.deepEqual(pinnedBounds(file, [laptop, dellRight], target('p1')), bounds)
  // Pinning again replaces the pin.
  const again = pinWindowAt(file, [laptop, dellRight], target('p1'), laptop.workArea, 1, NOW).file
  assert.deepEqual(again.setups[0].pins.map((p) => p.spot.screen), ['1'])
})

test('pinnedBounds is null for a project with no pin on the connected setup', () => {
  const { file } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), laptop.workArea, 1, NOW)
  assert.equal(pinnedBounds(file, [laptop, dellRight], target('p2')), null)
  assert.equal(pinnedBounds(EMPTY_LAYOUTS, [laptop], target('p1')), null)
})

test('a pin on a screen that is gone opens on the primary screen, at the same fractions', () => {
  const { file } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), { x: 1512, y: 25, width: 960, height: 1055 }, 2, NOW)
  // Only the laptop now: a new setup, borrowed from the desk one, whose Dell has no match.
  assert.deepEqual(pinnedBounds(file, [laptop], target('p1')), { x: 0, y: 38, width: 756, height: 944 })
})

test('clearPin unpins, and leaves the file as it is when there was no pin', () => {
  const { file } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), laptop.workArea, 1, NOW)
  const cleared = clearPin(file, [laptop, dellRight], target('p1'), NOW)
  assert.deepEqual(cleared.setups[0].pins, [])
  assert.equal(clearPin(EMPTY_LAYOUTS, [laptop], target('p1'), NOW), EMPTY_LAYOUTS)
})

test('ensureSetup and pinWindowAt with no displays change nothing', () => {
  assert.equal(ensureSetup(EMPTY_LAYOUTS, [], NOW).setup, null)
  const b = { x: 1, y: 2, width: 600, height: 400 }
  const r = pinWindowAt(EMPTY_LAYOUTS, [], target('p1'), b, 1, NOW)
  assert.equal(r.file, EMPTY_LAYOUTS)
  assert.deepEqual(r.bounds, b)
})

test('EMPTY_LAYOUTS is frozen', () => {
  assert.ok(Object.isFrozen(EMPTY_LAYOUTS) && Object.isFrozen(EMPTY_LAYOUTS.setups))
})

test('a new setup borrows layouts onto the matching screens, keeping their label and grid', () => {
  const base = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), laptop.workArea, 1, NOW).file
  const desk = base.setups[0]
  desk.screens = desk.screens.map((s) => (s.key === '2' ? { ...s, label: 'Desk', grid: { cols: 8, rows: 4 } } : s))
  desk.layouts = [{ id: 'l1', name: 'L', placements: [{ target: target('p2'), spot: { screen: '2', rect: { x: 0, y: 0, w: 0.5, h: 1 } } }] }]
  const { setup } = ensureSetup(base, [laptop, display(9, 1512, 0)], NOW)
  assert.deepEqual(setup.layouts[0].placements.map((p) => p.spot.screen), ['9'])
  const nine = setup.screens.find((s) => s.key === '9')
  assert.deepEqual([nine.label, nine.grid], ['Desk', { cols: 8, rows: 4 }])
})

test('a borrowed pin on a screen with no match goes to the primary screen', () => {
  const { file } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), { x: 1512, y: 25, width: 960, height: 1055 }, 2, NOW)
  assert.deepEqual(ensureSetup(file, [laptop], NOW).setup.pins.map((p) => p.spot.screen), ['1'])
})

test('clearPin on a setup not seen before makes it without the pin, and leaves the old one alone', () => {
  const { file } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), laptop.workArea, 1, NOW)
  const now = [laptop, display(9, 1512, 0)]
  const cleared = clearPin(file, now, target('p1'), NOW)
  assert.equal(cleared.setups.length, 2)
  assert.equal(pinnedBounds(cleared, now, target('p1')), null)
  assert.equal(cleared.setups.find((s) => s.fingerprint === fingerprint([laptop, dellRight])).pins.length, 1)
})

test('each window slot of a project has its own pin', () => {
  const displays = [laptop, dellRight]
  const first = pinWindowAt(EMPTY_LAYOUTS, displays, target('p1'), laptop.workArea, 1, NOW)
  const second = pinWindowAt(first.file, displays, target('p1'), { x: 1520, y: 30, width: 950, height: 1040 }, 2, NOW, 1)
  assert.deepEqual(pinnedBounds(second.file, displays, target('p1')), first.bounds)
  assert.deepEqual(pinnedBounds(second.file, displays, target('p1'), 1), second.bounds)
  assert.equal(pinnedBounds(second.file, displays, target('p1'), 2), null)
  const pins = second.file.setups[0].pins
  assert.equal(pins.length, 2)
  assert.equal('slot' in pins[0], false, 'slot 0 is written without a slot')
  assert.equal(pins[1].slot, 1)
})

test('clearPin on one slot leaves the others', () => {
  const displays = [laptop, dellRight]
  const a = pinWindowAt(EMPTY_LAYOUTS, displays, target('p1'), laptop.workArea, 1, NOW)
  const b = pinWindowAt(a.file, displays, target('p1'), laptop.workArea, 1, NOW, 1)
  const cleared = clearPin(b.file, displays, target('p1'), NOW, 1)
  assert.deepEqual(pinnedBounds(cleared, displays, target('p1')), a.bounds)
  assert.equal(pinnedBounds(cleared, displays, target('p1'), 1), null)
})

test('parseWindowLayouts keeps a pin once per slot, an old pin as slot 0', () => {
  const displays = [laptop, dellRight]
  const { file } = pinWindowAt(EMPTY_LAYOUTS, displays, target('p1'), laptop.workArea, 1, NOW)
  const pin = file.setups[0].pins[0]
  const raw = JSON.parse(JSON.stringify({ ...file, setups: [{ ...file.setups[0], pins: [pin, { ...pin, slot: 0 }, { ...pin, slot: 1 }, { ...pin, slot: 1 }, { ...pin, slot: -1 }] }] }))
  const pins = parseWindowLayouts(raw).setups[0].pins
  assert.deepEqual(pins.map((p) => p.slot ?? 0), [0, 1])
  assert.equal('slot' in pins[0], false)
})

test('a borrowed pin keeps its slot', () => {
  const { file } = pinWindowAt(EMPTY_LAYOUTS, [laptop, dellRight], target('p1'), laptop.workArea, 1, NOW, 1)
  const { setup } = ensureSetup(file, [laptop], NOW)
  assert.deepEqual(setup.pins.map((p) => p.slot), [1])
})

test('a first window’s pin is written first, for an older Trek that reads only the first', () => {
  const displays = [laptop, dellRight]
  const a = pinWindowAt(EMPTY_LAYOUTS, displays, target('p1'), laptop.workArea, 1, NOW, 1)
  const b = pinWindowAt(a.file, displays, target('p1'), laptop.workArea, 1, NOW)
  assert.deepEqual(b.file.setups[0].pins.map((p) => p.slot ?? 0), [0, 1])
})
