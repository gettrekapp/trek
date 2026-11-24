# Campsite sprites

Every piece of the campsite's art, as PNGs you can edit in any pixel editor (Aseprite, Piskel,
Pixelorama, Photoshop with nearest-neighbour). Status: part 1 exported these from the code; until
part 2 lands the app still draws from code, so edits here don't show yet.

## The rules

- **1 image pixel = 1 art cell.** The app scales up with nearest-neighbour; `sprites.json`'s
  `sheets.<name>.scale` says by how much on the strip (hikers, the dog, animals and the waiting signs
  3×; buildings, the noticeboard and the heart 2×; the fire rings, the bulb, trails and scenery 1×).
  Hikers also draw elsewhere at other sizes: 1× on tabs and in the collapsed campsite's row, 2× on a
  terminal's button row and on cards (the camper card, the popover's crew rows), 3× in a crew
  member's view. The popover's building icons are scaled whole to fit its 40×24 slot, whatever
  their `scale`.
- **Every sheet is listed in `sprites.json`'s `sheets`, with one frame's size:** `w` and `h` (px).
  If you resize a PNG, change its `w`/`h` there too; a PNG whose size isn't `w × frames` by `h` is
  refused.
- **Frames sit side by side**, left to right, all the same width. `sheets.<name>.frames` says how
  many (absent: 1). Change a sheet's frame count there when you add frames.
- **A PNG that `sprites.json` doesn't list is refused** (so an editor's stray copy can't slip in). To
  add a new sheet, add its entry to `sheets`.
- **PNGs need an alpha channel** (RGBA, or grey + alpha). An RGB PNG is refused: its clear cells
  would turn opaque.
- **Pixels are fully opaque or fully clear.** Partial alpha is refused.
- **At most 62 colours per sheet.**
- **After editing, regenerate:** `npm run campsite:sprites` (or `npm run campsite:sprites -- --watch`
  while you work). That writes `plugins/campsite/shared/sprites.gen.ts`; a test fails if you forget.
- Don't run `npm run campsite:sprites:export` again: it rewrites this folder from the code (it
  refuses unless given `--force`).

## Key colours (recoloured by the app)

Some colours are slots the app swaps; paint with exactly the key colour to keep a pixel recolourable.

| Group | Key colours (`sprites.json`) | Recoloured to |
|---|---|---|
| Hikers | `hiker.keys`: jacket, sleeve, skin, hair, hatColor, pack, packShade, pants, boot, lace, cap | the session's look: provider jacket (sleeve = jacket × 0.76), picked skin/hair/hat/pack/pants, gear tiers' pack and boots, a tier-3 boot's lace (else the boot colour), the sleeper's cap |
| Tents and flags | `tent.keys` (two faces) | the worktree's pair from `tent.colors` |
| Scenery (`scenery/*` and `trails/mountain-*` only) | the dusk colours in `palettes.dusk` (ridge, peak, ledge, path, pineLight, ground, groundEdge, trail, stars, moon, sky), plus `scenery.keys.ridgeTop` / `peakTop` | the time of day's palette (`palettes`), with the season's touch; ridgeTop/peakTop are the ridge/peak colour, snow in winter |
| Flowers | `scenery.flowers.bloomKey` | each flower's bloom, from `scenery.flowers.blooms` |
| Signs | `signs.<sign>.key` (the board; where it sits over the hiker's head is set in code) | the theme's attention / decision colour |
| String lights | `lights.key` | each bulb's colour in `lights.colors`, or `lights.unlit` by day |

Any other colour is drawn as it is. The palette's recolouring touches only the `scenery/*` and
`trails/mountain-*` sheets: a dusk colour in a building, a hiker or a flag stays as painted.

Write every colour in `sprites.json` as lowercase `#rrggbb`; `npm run campsite:sprites` refuses any
other spelling (`#D97757`, `#fff`), which would never match a pixel.

The pines (`scenery/pine-*.png`) are painted in the `pineLight` key only. Each pine's
`scenery.pines[].tone` picks whether it's drawn in the palette's light or dark pine colour (and
`rust` marks the ones autumn turns rust), so don't paint in `pineDark`: it isn't a key there.

The key colours are real colours, not placeholders: the hiker keys are the default look's own
(an orange jacket, a blue hat, an olive pack…), so the sheets look like a hiker while you edit. That
means a pixel painted in **exactly** a key colour in a hiker sheet is recoloured with the look; a
near colour (one value off, e.g. `#d97758` for the jacket's `#d97757`) stays fixed. Pick a near
colour on purpose when you want a pixel that looks like the jacket but never changes.

## The hiker

A hiker is composed from layers on a 12×16 grid, in this order:

1. `hikers/pack.png` (or `hikers/kit/pack.png` with a gear-tier pack), behind
2. `hikers/body/<pose>.png`: head, face, jacket, arms, legs, boots and the pose's props
3. `hikers/beard.png` (bearded looks)
4. `hikers/hats/<hat>.png`, or `hikers/kit/hat-<tier>.png` for gear-tier hats (`none` is bare hair)
5. `hikers/kit/tool-<tier>.png`, strapped to the pack
6. `hikers/front/<pose>.png`: a **mask** saying which of the body's pixels draw back over the hat or
   beard (the axe swing, the radio, the cheer's smile). Its colours don't matter: where it has a
   pixel, the body's own pixel (recoloured) is drawn. Only some poses have one.
7. `hikers/held/<gear>.png`: what the hands hold; three frames, for a body drop of 0, 1 and 2 rows

Pack, beard, hat and tool are drawn at the standing head and move down by the pose's
`hiker.drop` (sitting and thinking 2 rows, tent and fire chores 1). `hikers/sleep.png` is the whole
sleeper; its cap pixels are the `cap` key. The `cap` key works only in `sleep.png`: anywhere else
that colour is drawn as it is.

## The scenery

Pieces are placed by `sprites.json`'s `scenery`: `x` from the piece's anchor (the fire's middle for
the fire and the mountain, a tent's or the log's middle, the moon's left, a pine's left), `y` in
strip pixels (the strip is 112 tall). `scenery/ridge.png` and `scenery/ground.png` repeat sideways
(keep the ridge's left and right edges matching).

- **The mountain** comes in four widths, `trails/mountain-{xs,s,m,l}.png`, for narrower and wider
  windows; each carries its ledges (where flags stand) and cairn spot in `scenery.mountains`: move a
  ledge in the art, move it there too.
- **The fire ring**: tiers 2 and 3 of the fire upgrade are `buildings/fire-ring-2.png` and
  `buildings/fire-ring-3.png`, placed by `scenery.fire.rings`; tier 1 has no ring.
- **Spring's flowers**: `scenery/flower.png` and `scenery/flower-tall.png` (every
  `scenery.flowers.tallEvery`-th flower is tall), the stem in column 0. Flowers alternate: the odd
  ones are drawn mirrored (one pixel left, blooming the other way), so draw the flower leaning right.
