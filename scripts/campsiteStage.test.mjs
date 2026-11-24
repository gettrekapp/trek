// scripts/campsiteStage.test.mjs — the Pixi strip's pure half (plugins/campsite/shared/stage.ts):
// pixels to RGBA, the animations' timing, walks, the dog's wander and the scene's geometry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { lookFor } from '../plugins/campsite/shared/hiker.ts'
import { HIKER_SCALE, HIKER_W, tentColors } from '../plugins/campsite/shared/layout.ts'
import { FIRE_EXTENT } from '../plugins/campsite/shared/fireSize.ts'
import { FRAMES, POSES, pixels } from '../plugins/campsite/shared/pixels.ts'
import { backdropPieces, firePieces, logPiece, tentPiece } from '../plugins/campsite/shared/scenery.ts'
import { META, cellsOf, sheetSize } from '../plugins/campsite/shared/spriteData.ts'
import { PALETTES } from '../plugins/campsite/shared/world.ts'
import { FEET_Y, GROUND_Y, glowBox, INSIDE_FEET_Y, signBoxes, departed, DOG_HAPPY_MS, DOG_SETTLE_MS, dogAdvance, dogFrameAt, dogHalt, dogInit, dogPet, dogPoseAt, dogResize, dogX, flameScale, frameAt, greyscale, heartAt, heartPixels, motionAt, offstage, rasterize, reconcileMovers, rgb, signAlpha, walkAt, WALK_MS } from '../plugins/campsite/shared/stage.ts'

/** A rand that hands out the given numbers in turn */
const seq = (...values) => {
  let i = 0
  return () => values[i++ % values.length]
}
const px = (rgba, w, x, y) => [...rgba.slice((y * w + x) * 4, (y * w + x) * 4 + 4)]

test('rgb reads a #rrggbb color', () => {
  assert.deepEqual(rgb('#c94f3d'), [0xc9, 0x4f, 0x3d])
})

test('rasterize paints one pixel per cell, later rects over earlier ones, clipped to the grid', () => {
  const rgba = rasterize(
    [
      { x: 0, y: 0, w: 2, h: 1, fill: '#ff0000' },
      { x: 1, y: 0, w: 5, h: 5, fill: '#00ff00' }
    ],
    3,
    2
  )
  assert.equal(rgba.length, 3 * 2 * 4)
  assert.deepEqual(px(rgba, 3, 0, 0), [255, 0, 0, 255])
  assert.deepEqual(px(rgba, 3, 1, 0), [0, 255, 0, 255])
  assert.deepEqual(px(rgba, 3, 2, 1), [0, 255, 0, 255])
  assert.deepEqual(px(rgba, 3, 0, 1), [0, 0, 0, 0])
})

test('greyscale makes the channels equal, keeps alpha, and leaves the input alone', () => {
  const rgba = rasterize([{ x: 0, y: 0, w: 1, h: 1, fill: '#d97757' }], 2, 1)
  const grey = greyscale(rgba)
  const [r, g, b, a] = px(grey, 2, 0, 0)
  assert.equal(r, g)
  assert.equal(g, b)
  assert.equal(a, 255)
  assert.deepEqual(px(grey, 2, 1, 0), [0, 0, 0, 0])
  assert.deepEqual(px(rgba, 2, 0, 0), [0xd9, 0x77, 0x57, 255])
})

test('every hiker pose and frame stands on the bottom row of its 12×16 grid', () => {
  const look = lookFor('t1', 'claude')
  for (const pose of POSES) {
    for (let f = 0; f < FRAMES[pose]; f++) {
      const rgba = rasterize(pixels(look, pose, f), 12, 16)
      const bottom = Array.from({ length: 12 }, (_, x) => px(rgba, 12, x, 15)[3])
      assert.ok(bottom.some((a) => a === 255), `${pose} ${f}`)
    }
  }
})

test('two-frame poses swap every 250 ms, a sleeper every 1.5 s; one-frame poses stay on 0', () => {
  assert.equal(frameAt('chop', 0), 0)
  assert.equal(frameAt('chop', 250), 1)
  assert.equal(frameAt('chop', 500), 0)
  assert.equal(frameAt('sleep', 1499), 0)
  assert.equal(frameAt('sleep', 1500), 1)
  assert.equal(frameAt('cheer', 300), 0)
})

test('motions: bob, wave, step, hop and breathe, as the CSS had them; none is still', () => {
  assert.deepEqual(motionAt('bob', 0), { dy: 0, sx: 1, sy: 1 })
  assert.equal(motionAt('bob', 700).dy, -1)
  assert.equal(motionAt('wave', 250).dy, -1)
  assert.equal(motionAt('step', 0).dy, 0)
  assert.equal(motionAt('step', 100).dy, -0.5)
  assert.equal(motionAt('step', 200).dy, -1)
  assert.equal(motionAt('step', 300).dy, -0.5)
  assert.equal(motionAt('hop', 0).dy, 0)
  assert.equal(motionAt('hop', 450).dy, -4)
  const breath = motionAt('breathe', 1500)
  assert.ok(Math.abs(breath.sx - 1.03) < 1e-9 && Math.abs(breath.sy - 0.97) < 1e-9)
  assert.equal(breath.dy, 0)
  assert.deepEqual(motionAt(undefined, 123), { dy: 0, sx: 1, sy: 1 })
})

test('the dog swaps frames at its own pace', () => {
  assert.equal(dogFrameAt('run', 149), 0)
  assert.equal(dogFrameAt('run', 150), 1)
  assert.equal(dogFrameAt('happy', 120), 1)
  assert.equal(dogFrameAt('sit', 249), 0)
})

test('a sign blinks in four held steps: full, fading, faint, fading', () => {
  assert.equal(signAlpha(0), 1)
  assert.ok(Math.abs(signAlpha(300) - 0.65) < 1e-9)
  assert.equal(signAlpha(600), 0.3)
  assert.ok(Math.abs(signAlpha(800) - 0.65) < 1e-9)
})

test('flames step through 1, 1.125, 1.25, 1.125, a third of a cycle apart', () => {
  assert.equal(flameScale(0, 0), 1)
  assert.equal(flameScale(0, 100), 1.125)
  assert.equal(flameScale(0, 150), 1.25)
  assert.equal(flameScale(0, 250), 1.125)
  assert.equal(flameScale(1, 0), 1.25)
  assert.equal(flameScale(1, 100), 1)
})

test("a pet's heart pops up, rises and fades over a second", () => {
  assert.deepEqual(heartAt(0), { dy: 4, alpha: 0, scale: 0.6 })
  assert.deepEqual(heartAt(200), { dy: -2, alpha: 1, scale: 1 })
  assert.equal(heartAt(1000), null)
  assert.equal(heartAt(-1), null)
  const cells = heartPixels()
  assert.ok(cells.every((r) => r.x >= 0 && r.y >= 0 && r.x + r.w <= 7 && r.y + r.h <= 6))
})

const W = 1000
const settled = (spots) => reconcileMovers(new Map(), spots, W, 0, { first: true, instant: false })

test('offstage is past the nearer edge, a hiker and a half beyond it', () => {
  assert.equal(offstage(100, W), -1.5 * HIKER_W)
  assert.equal(offstage(700, W), W + 1.5 * HIKER_W)
})

test("the stage's first layout: everyone appears in place", () => {
  const m = settled([{ terminalId: 'a', x: 300 }])
  assert.deepEqual(walkAt(m.get('a').walk, 0), { x: 300, walking: false })
  assert.equal(m.get('a').leaving, false)
})

test('a new hiker walks in from the nearer edge, in WALK_MS', () => {
  const m = reconcileMovers(settled([]), [{ terminalId: 'a', x: 300 }], W, 1000, { first: false, instant: false })
  const a = m.get('a')
  const off = -1.5 * HIKER_W
  assert.deepEqual(a.walk, { from: off, to: 300, start: 1000 })
  assert.equal(a.facingLeft, false)
  assert.deepEqual(walkAt(a.walk, 1000 + WALK_MS / 2), { x: (off + 300) / 2, walking: true })
  assert.deepEqual(walkAt(a.walk, 1000 + WALK_MS), { x: 300, walking: false })
})

test('a moved hiker walks from where it is now, and faces the way it goes', () => {
  const one = reconcileMovers(settled([{ terminalId: 'a', x: 300 }]), [{ terminalId: 'a', x: 500 }], W, 5000, { first: false, instant: false })
  assert.deepEqual(one.get('a').walk, { from: 300, to: 500, start: 5000 })
  assert.equal(one.get('a').facingLeft, false)
  const two = reconcileMovers(one, [{ terminalId: 'a', x: 100 }], W, 5600, { first: false, instant: false })
  assert.deepEqual(two.get('a').walk, { from: 400, to: 100, start: 5600 })
  assert.equal(two.get('a').facingLeft, true)
})

test('an unmoved hiker keeps its walk (the same object)', () => {
  const one = settled([{ terminalId: 'a', x: 300 }])
  const two = reconcileMovers(one, [{ terminalId: 'a', x: 300 }], W, 9000, { first: false, instant: false })
  assert.equal(two.get('a'), one.get('a'))
})

test('a gone hiker walks off to the nearer edge, then is dropped', () => {
  const gone = reconcileMovers(settled([{ terminalId: 'a', x: 700 }]), [], W, 100, { first: false, instant: false })
  const a = gone.get('a')
  assert.equal(a.leaving, true)
  assert.deepEqual(a.walk, { from: 700, to: W + 1.5 * HIKER_W, start: 100 })
  assert.equal(departed(a, 100 + WALK_MS - 1), false)
  assert.equal(departed(a, 100 + WALK_MS), true)
  assert.equal(reconcileMovers(gone, [], W, 100 + WALK_MS, { first: false, instant: false }).has('a'), false)
})

test('a leaving hiker back under its id turns round', () => {
  const gone = reconcileMovers(settled([{ terminalId: 'a', x: 700 }]), [], W, 100, { first: false, instant: false })
  const back = reconcileMovers(gone, [{ terminalId: 'a', x: 700 }], W, 700, { first: false, instant: false }).get('a')
  assert.equal(back.leaving, false)
  // Halfway off (700 → W + 1.5 hikers) when it turns round
  assert.deepEqual(back.walk, { from: (700 + W + 1.5 * HIKER_W) / 2, to: 700, start: 700 })
  assert.equal(back.facingLeft, true)
})

test('instant (reduced motion): hikers appear, move and vanish in place', () => {
  const one = reconcileMovers(settled([{ terminalId: 'a', x: 300 }]), [{ terminalId: 'a', x: 500 }, { terminalId: 'b', x: 200 }], W, 10, { first: false, instant: true })
  assert.deepEqual(one.get('a').walk, { from: 500, to: 500, start: 10 })
  assert.deepEqual(one.get('b').walk, { from: 200, to: 200, start: 10 })
  assert.equal(reconcileMovers(one, [], W, 20, { first: false, instant: true }).size, 0)
})

// dogTrip takes three numbers: 0.9 (not to the fire), 0.9 (where: 24 + 0.9 × 752 → 701), 0 (the shortest rest, 1500 ms)
const trip = () => seq(0.9, 0.9, 0)

test('the dog starts sitting a quarter of the way in, and settles before its first run', () => {
  const s = dogInit(800, 0)
  assert.equal(dogX(s, 0), 200)
  assert.equal(dogPoseAt(s, 0), 'sit')
  assert.equal(dogAdvance(s, DOG_SETTLE_MS - 1, trip(), 800), s)
})

test('then it runs where dogTrip says, and sits there for the trip’s rest', () => {
  const run = dogAdvance(dogInit(800, 0), DOG_SETTLE_MS, trip(), 800)
  assert.equal(run.running, true)
  assert.equal(run.from, 200)
  assert.equal(run.to, 701)
  assert.equal(run.until, DOG_SETTLE_MS + 3854)
  assert.equal(run.left, false)
  assert.equal(dogPoseAt(run, DOG_SETTLE_MS + 1), 'run')
  assert.equal(dogX(run, DOG_SETTLE_MS + 1927), 450.5)
  const sat = dogAdvance(run, run.until, trip(), 800)
  assert.equal(sat.running, false)
  assert.equal(dogX(sat, run.until), 701)
  assert.equal(sat.until, run.until + 1500)
})

test('petted, it stops where it is and wags for DOG_HAPPY_MS', () => {
  const run = dogAdvance(dogInit(800, 0), DOG_SETTLE_MS, trip(), 800)
  const t = DOG_SETTLE_MS + 1927
  const pet = dogPet(run, t)
  assert.equal(pet.running, false)
  assert.equal(dogX(pet, t + 5), 450.5)
  assert.equal(dogPoseAt(pet, t + 5), 'happy')
  assert.equal(pet.until, t + DOG_HAPPY_MS)
  assert.equal(dogPoseAt(pet, t + DOG_HAPPY_MS), 'sit')
})

test('a resize stops it inside the strip, and it settles again', () => {
  const run = dogAdvance(dogInit(800, 0), DOG_SETTLE_MS, trip(), 800)
  const t = DOG_SETTLE_MS + 1927
  const s = dogResize(run, t, 300)
  assert.equal(s.running, false)
  assert.equal(dogX(s, t), 300)
  assert.equal(s.until, t + DOG_SETTLE_MS)
})

test('halted mid-run (the window hidden), it stays where it was drawn', () => {
  const run = dogAdvance(dogInit(800, 0), DOG_SETTLE_MS, trip(), 800)
  const t = DOG_SETTLE_MS + 1927
  assert.equal(dogPoseAt(run, t), 'run')
  const x = dogX(run, t)
  const s = dogHalt(run, t, 800)
  assert.equal(s.running, false)
  for (const later of [t, t + 100, t + 5000, t + 60_000]) assert.equal(dogX(s, later), x)
})

test('feet: 10 px above the strip’s bottom; inside a tent, 14', () => {
  assert.equal(FEET_Y, 102)
  assert.equal(INSIDE_FEET_Y, 98)
})

/** A piece's box on the strip */
/** A piece's box on the strip: its sheet at its scale */
const boxOf = (p) => ({ x: p.x, y: p.y, w: sheetSize(p.sheet).w * p.scale, h: sheetSize(p.sheet).h * p.scale })
const boxW = (p) => sheetSize(p.sheet).w * p.scale

test('the backdrop: stars, a crescent moon, ridge tiles, 16 pines on the ground line, and ground tiles', () => {
  const b = backdropPieces(1000, PALETTES.dusk)
  const stars = b.filter((p) => p.sheet === 'scenery/star')
  assert.equal(stars.length, 10)
  assert.deepEqual(boxOf(stars[0]), { x: 70, y: 14, w: 2, h: 2 })
  // Left of the header's counts at the right end (180 px kept); 9% in from the right on a strip wide enough
  const moon = b.find((p) => p.sheet === 'scenery/moon')
  assert.deepEqual(boxOf(moon), { x: 820, y: 12, w: 12, h: 12 })
  assert.deepEqual(boxOf(b.find((p) => p.sheet === 'scenery/moon-bite')), { x: 820, y: 12, w: 12, h: 12 }, 'the bite over the disc')
  assert.equal(backdropPieces(3000, PALETTES.dusk).find((p) => p.sheet === 'scenery/moon').x, 3000 - 270 - 12)
  const ridge = b.filter((p) => p.sheet === 'scenery/ridge')
  // From y 52 at 1× (taller at a larger scale), down to the ground line
  for (const r of ridge) assert.deepEqual([boxOf(r).y, boxOf(r).y + boxOf(r).h], [GROUND_Y - boxOf(r).h, GROUND_Y], 'the ridge down to the ground line')
  const pines = b.filter((p) => p.sheet.startsWith('scenery/pine-'))
  assert.equal(pines.length, 16)
  for (const p of pines) assert.equal(p.y + boxOf(p).h, GROUND_Y, `${p.sheet} stands on the ground line`)
  assert.equal(pines[0].y, 68)
  const ground = b.filter((p) => p.sheet === 'scenery/ground')
  // From the ground line at 1× (higher at a larger scale) to the bottom
  assert.ok(ground.length > 0 && ground.every((g) => g.y + boxOf(g).h === 112 && g.y === 112 - boxOf(g).h), 'the ground down to the bottom')
  if (ground[0].scale === 1) assert.equal(ground[0].y, GROUND_Y)
  assert.deepEqual([ground[0].x, ground.at(-1).x + boxW(ground.at(-1)) >= 1000], [0, true])
})

test('the fire: a 46 px hearth on the feet line, three flames on it, two embers, and the glow', () => {
  const f = firePieces(500)
  assert.deepEqual(boxOf(f.hearth), { x: 477, y: 96, w: 46, h: 6 })
  assert.equal(f.hearth.y + sheetSize(f.hearth.sheet).h, FEET_Y)
  assert.deepEqual(f.flames.map((p) => [p.x, p.y + sheetSize(p.sheet).h, sheetSize(p.sheet).h]), [[490, 96, 12], [497, 96, 20], [504, 96, 10]])
  assert.deepEqual(f.embers.map((p) => [p.x, p.y]), [[506, 67], [494, 60]])
  // 32 px past the fire's widest reach either side (140×100 today: fire-ring-3 reaches 38), 100 tall to 140 wide, hanging 40 px below the bottom
  const glowW = 2 * FIRE_EXTENT + 64
  const glowH = Math.round((glowW * 100) / 140)
  assert.deepEqual(glowBox(500), { x: 500 - glowW / 2, y: 112 + 40 - glowH, w: glowW, h: glowH })
})

test("a tent: 84×52 standing 12 px up, its two faces in its worktree's colors and a door", () => {
  const [left, right] = tentColors('wt-1')
  const t = tentPiece(300, 'wt-1')
  assert.deepEqual(boxOf(t), { x: 258, y: 48, w: 84, h: 52 })
  const cells = cellsOf(t.sheet).map((c) => (c === null ? null : (t.map[c] ?? c)))
  const at = (x, y) => cells[y * 84 + x]
  // Bottom row: the left face, the door in the middle, the right face; the peak at the top
  assert.deepEqual([at(0, 51), at(42, 51), at(83, 51)], [left, '#1f160b', right])
  assert.equal(at(41, 1), left)
  assert.equal(at(42, 1), right)
  assert.equal(at(0, 0), null)
})

test('the log, 72×6 on the feet line', () => {
  assert.deepEqual(boxOf(logPiece(200)), { x: 164, y: 96, w: 72, h: 6 })
  assert.ok(cellsOf('scenery/log').every((c) => c === null || c === '#5a3a22'))
})

test("a sign: a board over the head and its glyph's cells, from the hiker's top-left", () => {
  // Every cell of the boxes (its sheet's scale s), by its strip px: the 5×7 board centred on the hiker, its bottom a hiker cell
  // above the head (at 3× and a 3× hiker: 15×21 px at (10.5, -24)), in the colour asked for; the '!' in #111113
  const sheet = META.sheets[META.signs.attention.sheet]
  const s = sheet.scale ?? 1
  const left = HIKER_W / 2 - (sheet.w * s) / 2
  const top = -HIKER_SCALE - sheet.h * s
  const cells = new Map()
  for (const b of signBoxes('attention', '#123456'))
    for (let y = b.y; y < b.y + b.h; y += s) for (let x = b.x; x < b.x + b.w; x += s) cells.set(`${x},${y}`, b.fill)
  const glyph = new Set([[1, 0], [1, 1], [1, 2], [1, 4]].map(([gx, gy]) => `${left + (1 + gx) * s},${top + (1 + gy) * s}`))
  const want = new Map()
  for (let cy = 0; cy < sheet.h; cy++)
    for (let cx = 0; cx < sheet.w; cx++) {
      const k = `${left + cx * s},${top + cy * s}`
      want.set(k, glyph.has(k) ? '#111113' : '#123456')
    }
  assert.deepEqual(cells, want)
  // Layered: the board's boxes cover the whole board first, so the glyph draws over it (the sign fades translucent)
  const boxes = signBoxes('attention', '#123456')
  const board = boxes.slice(0, boxes.findIndex((b) => b.fill !== '#123456'))
  assert.equal(board.reduce((n, b) => n + b.w * b.h, 0), sheet.w * s * sheet.h * s)
})

test('a dog whose run and rest both ended long ago goes straight on to its next trip', () => {
  const run = dogAdvance(dogInit(800, 0), DOG_SETTLE_MS, trip(), 800)
  const s = dogAdvance(run, run.until + 60_000, trip(), 800)
  assert.equal(s.from, 701)
  assert.ok(s.until > run.until + 60_000)
})

test('under reduced motion a settled hiker keeps its Mover', () => {
  const opts = { first: false, instant: true }
  const one = reconcileMovers(new Map(), [{ terminalId: 'a', x: 300 }], W, 0, opts)
  const two = reconcileMovers(one, [{ terminalId: 'a', x: 300 }], W, 5, opts)
  assert.equal(two.get('a'), one.get('a'))
})

test('a negative t still lands on a step', () => {
  assert.equal(flameScale(2, 50), 1.25)
  assert.ok(Math.abs(signAlpha(-100) - 0.65) < 1e-9)
})

test('greyscale of #d97757 is 138 in every channel (luminance 137.52)', () => {
  const grey = greyscale(rasterize([{ x: 0, y: 0, w: 1, h: 1, fill: '#d97757' }], 1, 1))
  assert.deepEqual([...grey], [138, 138, 138, 255])
})

test('a strip too narrow to run in leaves the dog sitting', () => {
  const s = dogAdvance(dogInit(150, 0), DOG_SETTLE_MS, trip(), 150)
  assert.equal(s.running, false)
  assert.ok(s.until > DOG_SETTLE_MS)
})

test('a zero-width backdrop has no NaN', () => {
  const b = backdropPieces(0, PALETTES.dusk)
  assert.ok(b.length > 0 && b.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)))
  assert.ok(!b.some((p) => p.sheet === 'scenery/ridge' || p.sheet === 'scenery/ground'), 'no tiles on an empty strip')
})

test('between the buildings: the dog starts, wanders and is stopped inside [left, right]', () => {
  const s = dogInit(1100, 0, 300)
  assert.equal(dogX(s, 0), 500)
  let d = s
  for (let t = DOG_SETTLE_MS, i = 0; i < 40; i++, t += 7000) {
    d = dogAdvance(d, t, seq(0.9, (i * 0.37) % 1, 0), 1100, 700, 300)
    assert.ok(d.to >= 300 && d.to <= 1100, `to ${d.to}`)
  }
  // A building went up under it: it stops inside the new middle and settles
  const moved = dogResize(dogInit(1600, 0), 10, 1300, 500)
  assert.equal(dogX(moved, 10), 500)
  assert.equal(moved.until, 10 + DOG_SETTLE_MS)
  assert.equal(dogX(dogHalt(dogInit(1600, 0), 10, 1300, 500), 10), 500)
  assert.equal(dogX(dogResize(dogInit(1600, 0), 10, 300, 0), 10), 300)
  assert.equal(dogX(dogResize(dogInit(1600, 0), 10, 1600, 0), 10), 400, 'no reserve: as before')
})
