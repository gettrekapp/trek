// The campsite's test scene (dev only): opened from Settings → Plugins → Campsite → Open test scene
// under `npm run dev` (host.openDevPage('scene')), served by the app's dev server
// (scripts/vite-plugin-dev-pages.mjs), which regenerates the sprites when a PNG in
// plugins/campsite/sprites/ is saved and reloads this page. Two tabs, their state in the URL
// (sceneState.ts) so a reload comes back the same:
// - Scene: the real strip in any state, as the harness page (index.html) in an iframe, and its controls;
// - Gallery: every sheet enlarged, grouped by folder, the recoloured ones in each of their colours
//   (hikers in four looks and three gear tiers, the scenery and mountains in each palette, tents and
//   flags in each tent colour, the signs, the bulbs, the flowers' blooms).
// `node scripts/campsite-scene-check.mjs` loads both tabs headless and screenshots them. Not shipped.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { lookFor, withKit, kitOf, type Look } from '../shared/hiker.ts'
import { FRAMES, POSES, pixels, type Pose, type Rect } from '../shared/pixels.ts'
import { paletteMap, pineMap } from '../shared/scenery.ts'
import { META, sheetRects, sheetSize } from '../shared/spriteData.ts'
import { SHEETS } from '../shared/sprites.gen.ts'
import { HIKER_H, HIKER_W } from '../shared/sprites.ts'
import { paletteAt, type Palette, type Phase, type Season } from '../shared/world.ts'
import {
  ANIMALS,
  DEFAULT_SCENE,
  NOTES,
  SCENARIOS,
  SEASONS,
  TOOLS,
  WEATHERS,
  WIDTH_MAX,
  WIDTH_MIN,
  ZOOM_MAX,
  ZOOM_MIN,
  harnessQuery,
  sceneFromQuery,
  sceneToQuery,
  type SceneState
} from './sceneState.ts'

const CSS = `
.sc { display: flex; flex-direction: column; height: 100%; }
.sc-tabs { display: flex; gap: 4px; align-items: center; padding: 8px 12px; border-bottom: 1px solid #2a2730; flex: none; }
.sc-tabs button { background: none; border: 1px solid transparent; color: #9c95a6; padding: 4px 12px; border-radius: 6px; font: inherit; cursor: pointer; }
.sc-tabs button[aria-selected="true"] { color: #f1edf5; background: #24212b; border-color: #3a3542; }
.sc-tabs .sc-title { margin-left: auto; color: #6f6878; }
.sc-body { flex: 1; min-height: 0; display: flex; }
.sc-controls { width: 250px; flex: none; overflow-y: auto; padding: 12px; border-right: 1px solid #2a2730; display: flex; flex-direction: column; gap: 8px; }
.sc-control { display: grid; grid-template-columns: 70px 1fr; align-items: center; gap: 8px; }
.sc-control > span { color: #9c95a6; }
.sc-control select, .sc-control input[type="range"] { width: 100%; min-width: 0; }
.sc-control select:disabled { opacity: 0.45; }
.sc-control select { background: #1b1920; color: #e6e1ec; border: 1px solid #3a3542; border-radius: 4px; padding: 3px 4px; font: inherit; }
.sc-check { display: flex; align-items: center; gap: 6px; padding-left: 78px; }
.sc-btn { background: #2b2732; color: #f1edf5; border: 1px solid #44404c; border-radius: 6px; padding: 5px 10px; font: inherit; cursor: pointer; }
.sc-btn:hover { background: #35303d; }
.sc-hint { color: #6f6878; font-size: 12px; line-height: 1.4; }
.sc-stage { flex: 1; min-width: 0; overflow: auto; display: flex; flex-direction: column; }
.sc-stage iframe { flex: 1; min-height: 300px; border: 0; display: block; background: #111113; }
.sc-url { flex: none; padding: 6px 12px; color: #6f6878; font: 11px ui-monospace, Menlo, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sc-gallery { flex: 1; min-width: 0; overflow: auto; padding: 4px 16px 40px; }
.sc-gallery-bar { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 10px; padding: 8px 0; background: #111113; }
.sc-gallery h2 { font-size: 15px; color: #f1edf5; margin: 22px 0 10px; font-weight: 600; }
.sc-gallery h3 { font-size: 13px; color: #cfc9d6; margin: 14px 0 8px; font-weight: 600; }
.sc-items { display: flex; flex-wrap: wrap; gap: 18px 22px; align-items: flex-end; }
.sc-item { display: flex; flex-direction: column; gap: 4px; max-width: 100%; }
.sc-frames { display: flex; gap: 6px; align-items: flex-end; flex-wrap: wrap; }
.sc-variants { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: flex-end; }
.sc-variant { display: flex; flex-direction: column; gap: 2px; }
.sc-variant-name { color: #6f6878; font-size: 11px; white-space: nowrap; }
.sc-label { color: #cfc9d6; font-size: 12px; line-height: 1.35; }
.sc-label small { color: #7d7688; font-size: 11px; display: block; }
.sc-hikers-scroll { overflow-x: auto; padding-bottom: 6px; }
.sc-hikers { display: grid; gap: 6px 6px; align-items: end; justify-content: start; }
.sc-hikers > span { color: #7d7688; font-size: 11px; text-align: center; white-space: nowrap; }
.sc-hikers > .sc-row-name { text-align: right; padding-right: 4px; align-self: center; }
canvas.sc-px { display: block; image-rendering: pixelated; }
`

/** Draws rects (in art cells) crisp at `zoom` px a cell, over a checkerboard (or `bg`) */
function Pixels({ rects, w, h, zoom, bg }: { rects: readonly Rect[]; w: number; h: number; zoom: number; bg?: string }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext('2d')
    if (!ctx) return
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, w * zoom, h * zoom)
    for (const r of rects) {
      ctx.fillStyle = r.fill
      ctx.fillRect(r.x * zoom, r.y * zoom, r.w * zoom, r.h * zoom)
    }
  }, [rects, w, h, zoom])
  const checker = `repeating-conic-gradient(#26232c 0 25%, #1d1b22 0 50%) 0 0 / ${2 * zoom}px ${2 * zoom}px`
  return <canvas ref={ref} className="sc-px" width={w * zoom} height={h * zoom} style={{ background: bg ?? checker }} />
}

/**
 * The widest a sheet's frames are drawn (px): a wider sheet (the ridge, the mountains) is shown at a
 * smaller zoom, and a sheet in several colours at half that, so two of its variants share a row
 */
const FIT_W = 1240
const fitZoom = (w: number, zoom: number, variants: number): number => Math.max(1, Math.min(zoom, Math.floor((variants > 1 ? FIT_W / 2 : FIT_W) / w)))

/**
 * The rects for a key, computed once: the gallery's sheets and hikers per (sheet or look, frame,
 * variant), so a zoom change only repaints. A sprite saved reloads the page, which empties it.
 */
const rectCache = new Map<string, readonly Rect[]>()
function cachedRects(key: string, make: () => readonly Rect[]): readonly Rect[] {
  let rects = rectCache.get(key)
  if (!rects) rectCache.set(key, (rects = make()))
  return rects
}

interface Variant {
  name: string
  map?: Readonly<Record<string, string>>
  bg?: string
}

/** One sheet: every frame, in each variant (a recolour), named with its size and frames */
function Sheet({ name, zoom, variants, note, fitZ }: { name: string; zoom: number; variants?: readonly Variant[]; note?: string; fitZ?: number }): React.JSX.Element {
  const { w, h, frames } = sheetSize(name)
  const z = fitZ !== undefined ? Math.min(zoom, fitZ) : fitZoom(w * frames, zoom, variants?.length ?? 1)
  const rows = variants ?? [{ name: '' }]
  return (
    <div className="sc-item" data-sheet={name}>
      <div className="sc-variants">
        {rows.map((v) => (
          <div key={v.name} className="sc-variant">
            <div className="sc-frames">
              {Array.from({ length: frames }, (_, f) => (
                <Pixels key={f} rects={cachedRects(`${name}\0${f}\0${v.name}`, () => sheetRects(name, f, v.map))} w={w} h={h} zoom={z} bg={v.bg} />
              ))}
            </div>
            {variants && <span className="sc-variant-name">{v.name}</span>}
          </div>
        ))}
      </div>
      <span className="sc-label">
        {name}
        <small>
          {w}×{h} · {frames} {frames === 1 ? 'frame' : 'frames'}
          {z !== zoom ? ` · shown ${z}×` : ''}
          {note ? ` · ${note}` : ''}
        </small>
      </span>
    </div>
  )
}

const LOOKS: readonly [string, Look][] = [
  ['claude', lookFor('g1', 'claude')],
  ['codex', lookFor('g2', 'codex')],
  ['gemini', lookFor('g3', 'gemini')],
  ['grok', lookFor('g4', 'grok')],
  ['gear 1', withKit(lookFor('g1', 'claude'), kitOf('1111'))],
  ['gear 2', withKit(lookFor('g1', 'claude'), kitOf('2222'))],
  ['gear 3', withKit(lookFor('g1', 'claude'), kitOf('3333'))]
]
const CELLS: readonly { pose: Pose; frame: number }[] = POSES.flatMap((pose) => Array.from({ length: FRAMES[pose] }, (_, frame) => ({ pose, frame })))

/** Every pose and frame, composed, for the sample looks and the gear tiers */
function Hikers({ zoom }: { zoom: number }): React.JSX.Element {
  return (
    <div className="sc-hikers" style={{ gridTemplateColumns: `auto repeat(${CELLS.length}, ${HIKER_W * zoom}px)` }}>
      <span />
      {CELLS.map(({ pose, frame }) => (
        <span key={`${pose}${frame}`} title={pose}>
          {zoom >= 5 || frame === 0 ? `${pose}${FRAMES[pose] === 2 ? ` ${frame}` : ''}` : ''}
        </span>
      ))}
      {LOOKS.flatMap(([label, look]) => [
        <span key={label} className="sc-row-name">
          {label}
        </span>,
        ...CELLS.map(({ pose, frame }) => <Pixels key={`${label}${pose}${frame}`} rects={cachedRects(`hiker\0${label}\0${pose}\0${frame}`, () => pixels(look, pose, frame))} w={HIKER_W} h={HIKER_H} zoom={zoom} bg="#2c2536" />)
      ])}
    </div>
  )
}

const PALETTE_VARIANTS: readonly { name: string; phase: Phase; season: Season | null }[] = [
  { name: 'dawn', phase: 'dawn', season: null },
  { name: 'day', phase: 'day', season: null },
  { name: 'dusk', phase: 'dusk', season: null },
  { name: 'night', phase: 'night', season: null },
  { name: 'dusk winter', phase: 'dusk', season: 'winter' },
  { name: 'dusk autumn', phase: 'dusk', season: 'autumn' }
]
const palettes: readonly { name: string; p: Readonly<Palette> }[] = PALETTE_VARIANTS.map((v) => ({ name: v.name, p: paletteAt(v.phase, v.phase, 0, v.season) }))
/** The pines' tone and rust (sprites.json's scenery.pines), by sheet */
const pineOf = (name: string): { tone: 'light' | 'dark'; rust: boolean } => META.scenery.pines.find((p) => p.sheet === name) ?? { tone: 'light', rust: false }

const sceneryVariants = (name: string): Variant[] =>
  palettes.flatMap(({ name: label, p }) => {
    if (!name.startsWith('scenery/pine-')) return [{ name: label, map: paletteMap(p), bg: p.sky }]
    const own = pineOf(name)
    return [
      { name: `${label} light`, map: pineMap(p, 'light', false), bg: p.sky },
      { name: `${label} dark`, map: pineMap(p, 'dark', false), bg: p.sky },
      ...(own.rust && p.pineRust !== null ? [{ name: `${label} rust`, map: pineMap(p, own.tone, true), bg: p.sky }] : [])
    ]
  })
const tentVariants = (): Variant[] => {
  const [k0, k1] = META.tent.keys
  return META.tent.colors.map(([a, b]) => ({ name: a, map: { [k0]: a, [k1]: b }, bg: META.palettes.dusk.sky }))
}
const signVariants = (key: string): Variant[] => ['#e2a336', '#b18cff'].map((c) => ({ name: c, map: { [key]: c } }))
const bulbVariants = (): Variant[] => [...META.lights.colors, META.lights.unlit].map((c) => ({ name: c === META.lights.unlit ? 'unlit' : c, map: { [META.lights.key]: c }, bg: META.palettes.dusk.sky }))
const bloomVariants = (): Variant[] => META.scenery.flowers.blooms.map((c) => ({ name: c, map: { [META.scenery.flowers.bloomKey]: c }, bg: META.palettes.day.sky }))

/** The palette's sheets: the backdrop's (scenery.keys) and the mountains */
const BACKDROP = new Set([META.scenery.star, META.scenery.moon.sheet, META.scenery.moon.bite, META.scenery.ridge.sheet, META.scenery.ground.sheet, ...META.scenery.pines.map((p) => p.sheet)])
const paletted = (name: string): boolean => BACKDROP.has(name) || name.startsWith('trails/mountain-')

/** The mountains' widths differ: all of them at one zoom (the widest's, two thirds of the row), so they compare */
const MOUNTAINS_Z = Math.max(1, Math.floor((FIT_W * 2) / 3 / Math.max(...META.scenery.mountains.map((m) => sheetSize(m.sheet).w))))

function variantsOf(name: string): { variants?: Variant[]; note?: string; fitZ?: number } {
  if (name.startsWith('trails/mountain-')) return { variants: sceneryVariants(name), note: 'in each palette', fitZ: MOUNTAINS_Z }
  if (paletted(name)) return { variants: sceneryVariants(name), note: 'in each palette' }
  if (name === META.scenery.tent.sheet || name.startsWith('trails/flag')) return { variants: tentVariants(), note: 'in each tent colour' }
  if (name === META.lights.sheet) return { variants: bulbVariants(), note: 'in each bulb colour' }
  for (const sign of Object.values(META.signs)) if (name === sign.sheet) return { variants: signVariants(sign.key), note: 'attention and decision colours' }
  if (name === META.scenery.flowers.short || name === META.scenery.flowers.tall) return { variants: bloomVariants(), note: 'in each bloom' }
  return {}
}

/** The sheets by folder (hikers/body/stand → hikers/body), sorted */
function folders(): [string, string[]][] {
  const by = new Map<string, string[]>()
  for (const name of Object.keys(SHEETS).sort()) {
    const folder = name.slice(0, name.lastIndexOf('/'))
    by.set(folder, [...(by.get(folder) ?? []), name])
  }
  return [...by.entries()]
}

function Gallery({ zoom, setZoom }: { zoom: number; setZoom: (z: number) => void }): React.JSX.Element {
  const groups = folders()
  return (
    <div className="sc-gallery">
      <div className="sc-gallery-bar">
        <span>Zoom</span>
        <input type="range" aria-label="Zoom" min={ZOOM_MIN} max={ZOOM_MAX} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
        <span>{zoom}× (a px per art cell)</span>
        <span className="sc-hint">· {Object.keys(SHEETS).length} sheets</span>
      </div>
      <h2>Hikers, composed</h2>
      <p className="sc-hint">Every pose and frame for a look per provider jacket, and gear tiers 1, 2 and 3 on the first.</p>
      <div className="sc-hikers-scroll">
        <Hikers zoom={zoom} />
      </div>
      {groups.map(([folder, names]) => (
        <section key={folder}>
          <h2>{folder}</h2>
          <div className="sc-items">
            {names.map((name) => (
              <Sheet key={name} name={name} zoom={zoom} {...variantsOf(name)} />
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

function Choice<T extends string | number>({ label, value, options, onChange, disabled }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; disabled?: boolean }): React.JSX.Element {
  return (
    <label className="sc-control">
      <span>{label}</span>
      <select value={String(value)} disabled={disabled} onChange={(e) => onChange(options.find(([v]) => String(v) === e.target.value)?.[0] ?? value)}>
        {options.map(([v, text]) => (
          <option key={String(v)} value={String(v)}>
            {text}
          </option>
        ))}
      </select>
    </label>
  )
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }): React.JSX.Element {
  return (
    <label className="sc-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}

const same = <T extends string>(list: readonly T[]): (readonly [T, T])[] => list.map((v) => [v, v] as const)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function Scene({ s, set }: { s: SceneState; set: (patch: Partial<SceneState>) => void }): ReactNode {
  const [reloads, setReloads] = useState(0)
  const src = `index.html?${harnessQuery(s)}`
  const clock = s.time !== 'dusk'
  return (
    <>
      <div className="sc-controls">
        <Choice label="Scenario" value={s.scenario} options={same(SCENARIOS)} onChange={(scenario) => set({ scenario })} />
        <Choice
          label="Time"
          value={s.time}
          options={[
            ['dusk', 'Always dusk'],
            ['dawn', 'Dawn · 06:30'],
            ['day', 'Day · 12:00'],
            ['evening', 'Dusk · 18:00'],
            ['night', 'Night · 22:00']
          ]}
          onChange={(time) => set({ time })}
        />
        <Choice label="Month" value={s.month} disabled={!clock} options={MONTHS.map((m, i) => [i + 1, m] as const)} onChange={(month) => set({ month })} />
        <Choice label="Seasons" value={s.seasons} disabled={!clock} options={same(SEASONS)} onChange={(seasons) => set({ seasons })} />
        <Choice label="Weather" value={s.weather} options={same(WEATHERS)} onChange={(weather) => set({ weather })} />
        <Choice label="Tower" value={s.tower} options={[[0, 'none'], [1, 'tier 1'], [2, 'tier 2']]} onChange={(tower) => set({ tower })} />
        <Choice label="Notes" value={s.notes} options={same(NOTES)} onChange={(notes) => set({ notes })} />
        <Choice label="Tool" value={s.tool} options={same(TOOLS)} onChange={(tool) => set({ tool })} />
        <Choice label="Animal" value={s.animal} options={[['', 'none'], ...same(ANIMALS)]} onChange={(animal) => set({ animal })} />
        <Choice label="Heading" value={s.dir} disabled={!s.animal} options={[['left', 'left'], ['right', 'right']]} onChange={(dir) => set({ dir })} />
        <Check label="Built out" checked={s.built} onChange={(built) => set({ built })} />
        <Check label="Trails" checked={s.trails} onChange={(trails) => set({ trails })} />
        <Check label="Geared crew" checked={s.geared} onChange={(geared) => set({ geared })} />
        <Check label="Dog" checked={s.dog} onChange={(dog) => set({ dog })} />
        <Check label="Freeze clocks" checked={s.freeze} onChange={(freeze) => set({ freeze })} />
        <label className="sc-control">
          <span>Width</span>
          <input type="range" aria-label="Width" min={WIDTH_MIN} max={WIDTH_MAX} step={10} value={s.width} onChange={(e) => set({ width: Number(e.target.value) })} />
        </label>
        <span className="sc-hint" style={{ paddingLeft: 78 }}>{s.width} px</span>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button className="sc-btn" onClick={() => setReloads((n) => n + 1)}>
            Reload strip
          </button>
          <button className="sc-btn" onClick={() => set({ ...DEFAULT_SCENE, tab: s.tab, zoom: s.zoom })}>
            Reset
          </button>
        </div>
        <p className="sc-hint">Saving a PNG in plugins/campsite/sprites/ regenerates the sprites and reloads this window. An animal crosses once, as the strip comes up: Reload strip to see it again.</p>
      </div>
      <div className="sc-stage">
        <iframe key={reloads} title="Campsite strip" src={src} style={{ width: s.width, flex: '1 0 auto' }} />
        <div className="sc-url" title={src}>
          {src}
        </div>
      </div>
    </>
  )
}

function App(): React.JSX.Element {
  const [s, setState] = useState<SceneState>(() => sceneFromQuery(location.search))
  const set = (patch: Partial<SceneState>): void => setState((prev) => ({ ...prev, ...patch }))
  // The URL keeps the state: a reload (a sprite saved) comes back to it
  useEffect(() => {
    const q = sceneToQuery(s)
    history.replaceState(null, '', q ? `?${q}` : location.pathname)
  }, [s])
  return (
    <div className="sc">
      <style>{CSS}</style>
      <div className="sc-tabs" role="tablist">
        {(['scene', 'gallery'] as const).map((tab) => (
          <button key={tab} role="tab" aria-selected={s.tab === tab} onClick={() => set({ tab })}>
            {tab === 'scene' ? 'Scene' : 'Gallery'}
          </button>
        ))}
        <span className="sc-title">Campsite test scene (dev)</span>
      </div>
      <div className="sc-body">{s.tab === 'scene' ? <Scene s={s} set={set} /> : <Gallery zoom={s.zoom} setZoom={(zoom) => set({ zoom })} />}</div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
