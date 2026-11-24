# Campsite sprites

Every piece of the campsite's art, as PNGs you can edit in any pixel editor (Aseprite, Piskel,
Pixelorama, Photoshop with nearest-neighbour). The app draws everything from these: edit a PNG (or
`sprites.json`), run `npm run campsite:sprites` and reload the app, and the change shows. Under
`npm run dev` it's quicker: the test scene (below) regenerates and reloads on save.

## The rules

- **1 image pixel = 1 art cell.** The app scales up with nearest-neighbour; `sprites.json`'s
  `sheets.<name>.scale` sets how big the sheet draws on the strip: each cell becomes `scale` × `scale`
  strip px (today the hikers, animals and the waiting signs 3×; buildings, the noticeboard and the
  heart 2×; the dog, the fire rings, the bulb, trails and scenery 1×). Change it, regenerate
  and reload, and the sprite draws bigger or smaller, its click target with it (the dog's, a hiker's,
  an animal's, a building's, the board's, a flag's and the cairn's buttons follow the drawn size).
  Left out, it's 1. It must be a number above 0, else `npm run campsite:sprites` refuses it.
  Whole numbers are best: nearest-neighbour stretches pixels unevenly at a non-integer scale (at 1.5
  some cells come out 1 px and some 2 px).
- **Sheets drawn as one share a scale** (`npm run campsite:sprites` refuses them otherwise, naming the
  two that differ): every `dog/*` sheet; every `hikers/*` sheet (they're composed into one hiker);
  every `trails/cairn-*` size; each building's tiers (`buildings.<id>` in `sprites.json`); and the
  noticeboard's two (`buildings/board`, `buildings/board-unread`). Everything else scales on its own:
  each animal, each sign, each flag, each pine, each flame.
- **What `scale` moves along with the size:** a hiker's width (`HIKER_W`) sets the hikers' pitch
  (`HIKER_W` + 4) and keeps flowers and the noticeboard clear of them, and a tent's sign sits just over
  a hiker's hat; a building's drawn size is its footprint at the strip's ends (the lake's dock and
  reeds, which a swimmer keeps clear of, scale with it, and a swimmer always stays on the lake); an
  animal's drawn size is its crossing's box; the tent's and the log's drawn widths are `TENT_W` and
  `LOG_W`; a sign sits centred over its hiker, a hiker cell above the head; the fire's reach (the
  hearth's and the widest ring's drawn half width) sets what keeps clear of it: the waiting hikers
  (the hearth's reach + 5 px), the camps, the board, a still animal, the flowers, the dog's spot
  beside it and the glow's size.
- **Placements grow from a fixed point.** `sprites.json`'s placements (`scenery.*` `x`/`y`, the fire's
  pieces and rings, the mountains) give the art's top-left as it sits at 1×. At another scale a piece
  grows from a point of that 1× box: its bottom middle for what stands on the ground or round the
  fire (pines, tents, the log, the hearth, flames, embers, the fire rings, flowers, the mountain), its
  middle for the stars and the moon, its bottom left for the ridge's and the ground's tiles. So a
  bigger tent still stands on the ground, centred where it was, and you don't edit its `x`/`y`. A
  mountain's ledges and cairn spot are spots in its 1× art and move with it.
- **The strip is 112 px tall.** Art that grows taller than the space above its feet runs off the
  strip's top (a 34-cell tower at 3×, a 94-px mountain at 2×). Hikers above 3× reach higher too: a
  waiting hiker's sign then reaches into the header's band (the top 30 px), and a tent's sign above the
  header's line; nothing moves them out of the way.
- **Not the strip:** hikers also draw elsewhere at their own sizes, whatever `scale`: 1× on tabs and
  in the collapsed campsite's row, 2× on a terminal's button row and on cards (the camper card, the
  popover's crew rows), 3× in a crew member's view. The popover's building icons are scaled whole to
  fit its 40×24 slot. `scenery.mountains[].scale` is something else: a note of each width's size
  against the widest, which the code doesn't read (the sheet's own `sheets.<name>.scale` is what
  draws it).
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
  while you work), then reload the app. That writes `plugins/campsite/shared/sprites.gen.ts` (the
  sheets) and `plugins/campsite/shared/spriteMeta.gen.ts` (`sprites.json` alone, which the server
  reads without loading the sheets); `npm run campsite:sprites -- --check` and a test fail if you
  forget. While `npm run dev` runs there's no need: its dev server regenerates on every save
  (`scripts/vite-plugin-dev-pages.mjs`) and reloads all its windows, the main Trek window too (see
  the test scene below).
- **Tests guard the structure** the app relies on (`scripts/campsiteSprites.test.mjs`): every hiker
  sheet 12×16, a body sheet per pose with the pose's frames, every hat and kit piece, two frames per
  animal, the mountain's ledges inside its sheet, distinct key colours, every `scale` above 0 and
  shared where it must be, each sprite drawn at its sheet's `scale`, a building's tiers the same size. Run `npm test` after a big
  edit.

## Key colours (recoloured by the app)

Some colours are slots the app swaps; paint with exactly the key colour to keep a pixel recolourable.

| Group | Key colours (`sprites.json`) | Recoloured to |
|---|---|---|
| Hikers | `hiker.keys`: jacket, sleeve, skin, hair, hatColor, pack, packShade, pants, boot, lace, cap | the session's look: provider jacket (sleeve = jacket × 0.76), picked skin/hair/hat/pack/pants, gear tiers' pack and boots, a tier-3 boot's lace (else the boot colour), the sleeper's cap |
| Tents and flags | `tent.keys` (two faces) | the worktree's pair from `tent.colors` |
| Scenery (`scenery/*` and `trails/mountain-*` only) | `scenery.keys`: sky, stars, moon, ridge, ridgeTop, peak, peakTop, ledge, path, pine, ground, groundEdge, trail | the time of day's palette (`palettes`), with the season's touch; ridgeTop/peakTop are the ridge/peak colour, snow in winter; pine is the pine's light, dark or rust colour |
| Flowers | `scenery.flowers.bloomKey` | each flower's bloom, from `scenery.flowers.blooms` |
| Signs | `signs.<sign>.key` (the board; where it sits over the hiker's head is set in code) | the theme's attention / decision colour |
| String lights | `lights.key` | each bulb's colour in `lights.colors`, or `lights.unlit` by day |

Any other colour is drawn as it is. The palette's recolouring touches only the `scenery/*` and
`trails/mountain-*` sheets: a scenery key colour in a building, a hiker or a flag stays as painted.

`scenery.keys` are separate from `palettes` on purpose: the keys are the colours painted in the
sheets, the palettes are what they turn into at each time of day. Edit any palette freely (dusk
included); change a key only together with every scenery sheet painted in it.

Write every colour in `sprites.json` as lowercase `#rrggbb`; `npm run campsite:sprites` refuses any
other spelling (`#D97757`, `#fff`), which would never match a pixel.

The pines (`scenery/pine-*.png`) are painted in the `scenery.keys.pine` key only. Each pine's
`scenery.pines[].tone` picks whether it's drawn in the palette's light (`pineLight`) or dark
(`pineDark`) pine colour, and `rust` marks the ones autumn turns rust.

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

- **The mountain** comes in five fixed widths, `trails/mountain-{xs,s,m,ml,l}.png` (120, 180, 280,
  328 and 400 px at their `scale` of 1); it is never scaled to fit (its sheet's `scale` is honoured
  like any other, growing from its bottom middle, its ledges and cairn spot with it). The app draws
  the widest whose room fits the room the strip's middle leaves (the narrowest when none does): its
  `scenery.mountains[].room`, plus what its scale adds to its width (`room` + `w` × (`scale` − 1)). Each width carries its ledges
  (where flags stand, one per stage) and cairn spot in `scenery.mountains`: move a ledge in the
  art, move it there too.
- **The tent and the log**: `TENT_W` and `LOG_W` (`plugins/campsite/shared/layout.ts`) follow
  `scenery/tent.png`'s and `scenery/log.png`'s width at their `scale`. Resizing either PNG means
  changing the tent's or log's `x` offset in `scenery.tent` / `scenery.log` (half its 1× width,
  negative) too; a test fails until they match. Changing its `scale` needs no edit: it grows from its
  bottom middle.
- **Buildings**: every tier of a building (`buildings.<id>`) keeps tier 1's size: the camp lays the
  buildings out by tier 1's size, so a larger tier would overlap its neighbours. A test checks it.
- **The fire ring**: tiers 2 and 3 of the fire upgrade are `buildings/fire-ring-2.png` and
  `buildings/fire-ring-3.png`, placed by `scenery.fire.rings` (centred on the fire: `x` minus half its
  1× width) and grown from their bottom middle; tier 1 has no ring. The widest ring's drawn half width
  (or the hearth's, if wider) is the fire's reach: what the camp keeps clear of.
- **Spring's flowers**: `scenery/flower.png` and `scenery/flower-tall.png` (every
  `scenery.flowers.tallEvery`-th flower is tall), the stem in column 0. Flowers alternate: the odd
  ones are drawn mirrored (one pixel left, blooming the other way), so draw the flower leaning right.

## The test scene (under `npm run dev`)

With the app running from `npm run dev`, **Settings → Plugins → Campsite → Open test scene** opens a
window with two tabs:

- **Scene:** the real strip (the render harness, `dev/index.html`) in any state: scenario, time of
  day and month, seasons, weather, buildings, ranger tower, trails, geared crew, the dog, notes, a
  tool call, an animal's crossing, frozen clocks, and the width (360–2400 px).
- **Gallery:** every sheet enlarged (2–12×), grouped by folder, with every frame. The hikers are
  composed in four looks (one per provider jacket) and gear tiers 1–3, and the recoloured sheets show
  each colour: the scenery and mountains in each palette (dawn, day, dusk, night, winter, autumn),
  tents and flags in each tent colour, the signs, the bulbs, the flowers' blooms.

Saving a PNG (or `sprites.json`) in this folder regenerates the sprites and reloads every window
of the dev server, keeping the test scene's controls as they were. That includes the main Trek
window: a draft you haven't saved there (a note, a review comment) is lost, so save it first. The
dev server also regenerates once as it starts, so generated files left stale are fixed. A sheet that
breaks a rule (a wrong size, say) shows in Vite's error overlay, naming the file, until you fix it:
a reload (Cmd+R) shows the overlay again while the sheet is still broken, and the save that fixes it
reloads the windows and clears it. Edits to the generator itself (`scripts/campsite-sprites.mjs` and
the files it imports) or to `shared/sprites.ts` need a restart of `npm run dev`: the dev server loads
the generator once. Generated files written by hand (`npm run campsite:sprites`) while it runs show
on the next reload. The button exists only under `npm run dev`, never in a build. To check the page without the app:
`node scripts/campsite-scene-check.mjs` loads both tabs in headless Chrome and screenshots them into
`.campsite-render/scene/`.

## Seeing a change without the app

The render tools draw the strip in headless Chrome, frozen (no animation), in a set of shots
(widths, times of day, seasons, the camper card…):

```sh
npm run campsite:render -- .campsite-render/before --freeze   # before your edit
# edit, then npm run campsite:sprites
npm run campsite:render -- .campsite-render/after --freeze
node scripts/campsite-render-diff.mjs .campsite-render/before .campsite-render/after --out .campsite-render/diff
```

The diff prints each changed shot's pixel count and bounds and `<n> shots, <k> changed` (exit 1
when any changed); `--out` writes `<shot>-diff.png` (changes in magenta) and `<shot>-pair.png`
(before above after), and `--only <prefix>` compares just the shots whose names start with it.
