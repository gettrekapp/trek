// scripts/campsite-sprites/art.mjs — the campsite's pixel art besides the hikers, as sheets (campsite
// pixel sprites, part 1): the dog, the wildlife, the buildings by tier and their icons, the
// noticeboard, a string-light bulb, the trails' flags and cairns, the dog's heart, the waiting signs.
import { ANIMAL_IDS, ANIMAL_SCALE, animalPixels, animalSize } from '../../plugins/campsite/shared/animalPixels.ts'
import { BOARD_SIZE, BUILDING_SCALE, BULB_COLORS, UNLIT, boardArt, buildingArt, iconArt } from '../../plugins/campsite/shared/buildingPixels.ts'
import { BUILDING_IDS, building } from '../../plugins/campsite/shared/catalog.ts'
import { DOG_GRID, DOG_POSES, DOG_SCALE, dogPixels } from '../../plugins/campsite/shared/dog.ts'
import { TENT_COLORS, tentColors } from '../../plugins/campsite/shared/layout.ts'
import { CAIRN_GRID, FLAG, PLANTED, cairnRects, flagRects } from '../../plugins/campsite/shared/mountain.ts'
import { SIGN_GLYPHS } from '../../plugins/campsite/shared/pose.ts'
import { HEART_SCALE, heartPixels } from '../../plugins/campsite/shared/stage.ts'
import { recolor, rectsGrid, sameGrid } from './raster.mjs'

const PLACED = ['cabins', 'lake', 'garden', 'shed', 'signpost', 'tower']
/** The biggest cairn cairnRects draws (CAIRN_ROWS − 1) */
const CAIRN_MAX = 6
/** The signs' boards: the core's token fallbacks (pose.ts's SIGN_COLORS); the app recolours them from the theme */
const SIGN_KEYS = { attention: '#e2a336', decision: '#b18cff' }
const GLYPH = '#111113'
const range = (n) => Array.from({ length: n }, (_, i) => i + 1)

/** { sheets: [{ name, frames, scale }], meta: { buildings, icons, lights, signs } } */
export function artPart() {
  const sheets = []
  const add = (name, frames, scale) => {
    sheets.push({ name, frames, scale })
    return name
  }
  for (const pose of DOG_POSES) add(`dog/${pose}`, [0, 1].map((f) => rectsGrid(dogPixels(pose, f), DOG_GRID.w, DOG_GRID.h)), DOG_SCALE)
  for (const id of ANIMAL_IDS) {
    const { w, h } = animalSize(id)
    add(`animals/${id}`, [0, 1].map((f) => rectsGrid(animalPixels(id, f), w, h)), ANIMAL_SCALE)
  }
  // One sheet per distinct look: a later tier (or an icon) that draws the same points at it
  const seen = []
  const once = (name, art, scale) => {
    const g = rectsGrid(art.rects, art.w, art.h)
    const hit = seen.find((s) => sameGrid(s.g, g))
    if (hit) return hit.name
    seen.push({ name, g })
    return add(name, [g], scale)
  }
  const buildings = {}
  for (const id of PLACED) buildings[id] = range(building(id).tiers.length).map((t) => once(`buildings/${id}-${t}`, buildingArt(id, t), BUILDING_SCALE))
  const icons = {}
  for (const id of BUILDING_IDS) icons[id] = range(building(id).tiers.length).map((t) => once(`buildings/icons/${id}-${t}`, iconArt(id, t), 1))
  add('buildings/board', [rectsGrid(boardArt(false).rects, BOARD_SIZE.w, BOARD_SIZE.h)], BUILDING_SCALE)
  add('buildings/board-unread', [rectsGrid(boardArt(true).rects, BOARD_SIZE.w, BOARD_SIZE.h)], BUILDING_SCALE)
  add('buildings/bulb', [rectsGrid([{ x: 0, y: 0, w: 2, h: 2, fill: BULB_COLORS[0] }], 2, 2)], 1)
  // Flags in the tent keys (TENT_COLORS[0]); a worktree's colours replace them
  const [main, shade] = tentColors('flag')
  const toKeys = { [main]: TENT_COLORS[0][0], [shade]: TENT_COLORS[0][1] }
  add('trails/flag', [recolor(rectsGrid(flagRects('flag', false), FLAG.w, FLAG.h), toKeys)], 1)
  add('trails/flag-planted', [recolor(rectsGrid(flagRects('flag', true), PLANTED.w, PLANTED.h), toKeys)], 1)
  for (let n = 1; n <= CAIRN_MAX; n++) add(`trails/cairn-${n}`, [rectsGrid(cairnRects(n), CAIRN_GRID.w, CAIRN_GRID.h)], 1)
  add('ui/heart', [rectsGrid(heartPixels(), 7, 6)], HEART_SCALE)
  const signs = {}
  for (const [sign, key] of Object.entries(SIGN_KEYS)) {
    const cells = [{ x: 0, y: 0, w: 5, h: 7, fill: key }, ...SIGN_GLYPHS[sign].map(([x, y]) => ({ x: 1 + x, y: 1 + y, w: 1, h: 1, fill: GLYPH }))]
    signs[sign] = { sheet: add(`ui/sign-${sign}`, [rectsGrid(cells, 5, 7)], 3), key }
  }
  return { sheets, meta: { buildings, icons, lights: { sheet: 'buildings/bulb', key: BULB_COLORS[0], colors: [...BULB_COLORS], unlit: UNLIT }, signs } }
}
