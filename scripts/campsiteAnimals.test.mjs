// scripts/campsiteAnimals.test.mjs — the wildlife's sprites (campsite part 3d-2): one for every
// species, two frames of one size, on their grids.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ANIMAL_IDS, animalDrawn, animalPixels, animalScale, animalSize, hasArt } from '../plugins/campsite/shared/animalPixels.ts'
import { META, cellsOf, sheetSize } from '../plugins/campsite/shared/spriteData.ts'
import { SPECIES } from '../plugins/campsite/shared/wildlife.ts'

test('a sprite for every species and none other; two frames of one size, every rect on the grid in a #rrggbb colour', () => {
  assert.deepEqual([...ANIMAL_IDS].sort(), SPECIES.map((s) => s.id).sort())
  for (const { id } of SPECIES) {
    assert.ok(hasArt(id))
    const { w, h } = animalSize(id)
    // Each species at its own sheet's scale (sprites.json)
    const scale = META.sheets[`animals/${id}`].scale ?? 1
    assert.equal(animalScale(id), scale, `${id}: its sheet's scale`)
    assert.deepEqual(animalDrawn(id), { w: w * scale, h: h * scale }, `${id}: drawn at its scale`)
    assert.equal(sheetSize(`animals/${id}`).frames, 2, `${id}: two frames`)
    for (const frame of [0, 1]) {
      assert.equal(cellsOf(`animals/${id}`, frame).length, w * h, `${id} ${frame}: ${w}×${h} cells`)
      const rects = animalPixels(id, frame)
      assert.ok(rects.length > 0)
      assert.ok(rects.every((r) => r.x >= 0 && r.y >= 0 && r.w > 0 && r.h === 1 && r.x + r.w <= w && r.y < h && /^#[0-9a-f]{6}$/.test(r.fill)), `${id} ${frame} on its grid`)
    }
    assert.notDeepEqual(cellsOf(`animals/${id}`, 1), cellsOf(`animals/${id}`, 0), `${id}: the two frames differ`)
  }
  assert.equal(hasArt('dragon'), false)
})

test('sizes: small animals about 10×8, deer and elk about 20×16, moose and bear about 24×18 (none over 24×18)', () => {
  const size = (id) => [animalSize(id).w, animalSize(id).h]
  assert.deepEqual(size('deer'), [20, 16])
  assert.deepEqual(size('elk'), [22, 17])
  assert.deepEqual(size('moose'), [24, 18])
  assert.deepEqual(size('bear'), [22, 14])
  for (const id of ['fox', 'rabbit', 'squirrel', 'chipmunk', 'raccoon', 'skunk', 'porcupine', 'marmot', 'duck', 'frog']) {
    const [w, h] = size(id)
    assert.ok(w <= 15 && h <= 10, `${id} ${w}×${h}`)
  }
  for (const { id } of SPECIES) {
    const [w, h] = size(id)
    assert.ok(w <= 24 && h <= 18, `${id} ${w}×${h}`)
  }
})

test('animalPixels: a row\'s runs of one colour are one rect; a clear cell is nothing', () => {
  const rects = animalPixels('frog', 0)
  // '..KF.KF.' on row 0
  assert.deepEqual(rects.filter((r) => r.y === 0).map((r) => [r.x, r.w]), [[2, 1], [3, 1], [5, 1], [6, 1]])
  // 'FFFYYFFF' on row 2: three runs
  assert.deepEqual(rects.filter((r) => r.y === 2).map((r) => [r.x, r.w]), [[0, 3], [3, 2], [5, 3]])
})
