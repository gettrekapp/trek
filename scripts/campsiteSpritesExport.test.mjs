// scripts/campsiteSpritesExport.test.mjs — the campsite sprite exporter's modules (pixel sprites part 1):
// grids and PNGs, and that the exported layers recompose into today's art. Deleted with the exporter
// in part 2.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPng, writePng } from './campsite-sprites/png.mjs'
import { fillPolygon, grid, paint, recolor, rectsGrid, sameGrid, strip, toRgba } from './campsite-sprites/raster.mjs'

test('paint clips to the grid, lowercases, and later rects win', () => {
  const g = paint(grid(3, 2), [{ x: -1, y: 0, w: 3, h: 1, fill: '#AABBCC' }, { x: 1, y: 0, w: 5, h: 2, fill: '#000001' }])
  assert.deepEqual(g.cells, ['#aabbcc', '#000001', '#000001', null, '#000001', '#000001'])
})

test('fillPolygon fills the cells whose middles are inside', () => {
  const g = grid(4, 4)
  fillPolygon(g, [0, 0, 4, 0, 0, 4], '#ff0000')
  const row = (y) => g.cells.slice(y * 4, y * 4 + 4).map((c) => (c ? 1 : 0)).join('')
  assert.deepEqual([0, 1, 2, 3].map(row), ['1110', '1100', '1000', '0000'])
})

test('fillPolygon offsets: the grid\'s cell (0,0) is world (ox, oy)', () => {
  const g = grid(2, 1)
  fillPolygon(g, [10, 0, 11, 0, 11, 1, 10, 1], '#00ff00', 10, 0)
  assert.deepEqual(g.cells, ['#00ff00', null])
})

test('strip lays frames side by side; recolor maps; sameGrid compares', () => {
  const a = rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#111111' }], 2, 1)
  const b = rectsGrid([{ x: 1, y: 0, w: 1, h: 1, fill: '#222222' }], 2, 1)
  const s = strip([a, b])
  assert.equal(s.w, 4)
  assert.deepEqual(s.cells, ['#111111', null, null, '#222222'])
  assert.ok(sameGrid(recolor(a, { '#111111': '#222222' }), rectsGrid([{ x: 0, y: 0, w: 1, h: 1, fill: '#222222' }], 2, 1)))
  assert.ok(!sameGrid(a, b))
})

test('a PNG round-trips its cells, empty cells fully clear', () => {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-png-'))
  try {
    const g = rectsGrid([{ x: 1, y: 0, w: 1, h: 2, fill: '#c94f3d' }], 3, 2)
    writePng(join(dir, 'a', 'b.png'), g.w, g.h, toRgba(g))
    const back = readPng(join(dir, 'a', 'b.png'))
    assert.equal(back.width, 3)
    assert.equal(back.height, 2)
    assert.deepEqual([...back.data.subarray(4, 8)], [0xc9, 0x4f, 0x3d, 255])
    assert.deepEqual([...back.data.subarray(0, 4)], [0, 0, 0, 0])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
