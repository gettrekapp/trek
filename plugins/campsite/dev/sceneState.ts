// The test scene's state (plugins/campsite/dev/scene.tsx): what its controls are set to, kept in the
// page's URL so a reload (a sprite saved) comes back the same, and the harness URL (index.html) the
// Scene tab's iframe shows (its params: harness.tsx's header). Pure.
// wildlife.ts's runtime imports are world.ts, catalog.ts and spriteMeta.gen.ts: never sprites.gen.ts,
// so this stays importable in node (scripts/devPages.test.mjs)
import { META } from '../shared/spriteMeta.gen.ts'
import { SPECIES } from '../shared/wildlife.ts'

export const TABS = ['scene', 'gallery'] as const
export const SCENARIOS = ['few', 'grouped', 'empty', 'exited'] as const
export const TIMES = ['dusk', 'dawn', 'day', 'evening', 'night'] as const
export const SEASONS = ['north', 'south', 'off'] as const
export const WEATHERS = ['clear', 'rain', 'fog'] as const
export const TOWERS = [0, 1, 2] as const
export const NOTES = ['none', 'some', 'read', 'many'] as const
export const TOOLS = ['none', 'read', 'edit', 'run', 'delegate', 'web', 'mcp', 'other', 'think'] as const
export const DIRS = ['left', 'right'] as const
/** The wildlife's species (shared/wildlife.ts) that have a sheet (sprites/animals/<id>.png), in the field guide's order */
export const ANIMALS: readonly string[] = SPECIES.map((s) => s.id).filter((id) => Object.hasOwn(META.sheets, `animals/${id}`))

export const WIDTH_MIN = 360
export const WIDTH_MAX = 2400
export const ZOOM_MIN = 2
export const ZOOM_MAX = 12

export interface SceneState {
  tab: (typeof TABS)[number]
  scenario: (typeof SCENARIOS)[number]
  /** 'dusk' = no clock (the strip's look before 3d); the rest pin the clock at that hour */
  time: (typeof TIMES)[number]
  /** Month (1–12) for the season; pinned with the time */
  month: number
  seasons: (typeof SEASONS)[number]
  weather: (typeof WEATHERS)[number]
  built: boolean
  tower: (typeof TOWERS)[number]
  trails: boolean
  geared: boolean
  dog: boolean
  notes: (typeof NOTES)[number]
  tool: (typeof TOOLS)[number]
  /** A species to send a sighting of ('' none) */
  animal: string
  dir: (typeof DIRS)[number]
  freeze: boolean
  /** The strip's width (px) */
  width: number
  /** The gallery's px per art cell */
  zoom: number
}

export const DEFAULT_SCENE: Readonly<SceneState> = Object.freeze({
  tab: 'scene',
  scenario: 'few',
  time: 'dusk',
  month: 11,
  seasons: 'north',
  weather: 'clear',
  built: true,
  tower: 0,
  trails: true,
  geared: false,
  dog: true,
  notes: 'none',
  tool: 'none',
  animal: '',
  dir: 'left',
  freeze: false,
  width: 1600,
  zoom: 6
})

/** The clock's hour for each pinned time (local) */
export const HOURS = { dawn: '06:30', day: '12:00', evening: '18:00', night: '22:00' } as const

const KEYS = Object.keys(DEFAULT_SCENE) as (keyof SceneState)[]

const oneOf = <T>(list: readonly T[], raw: string | null, fallback: T): T => list.find((v) => String(v) === raw) ?? fallback
const flag = (raw: string | null, fallback: boolean): boolean => (raw === '1' ? true : raw === '0' ? false : fallback)
const int = (raw: string | null): number | null => (raw !== null && /^-?\d+$/.test(raw) ? Number(raw) : null)
const clamp = (n: number | null, min: number, max: number, fallback: number): number => (n === null ? fallback : Math.min(max, Math.max(min, n)))

/** The state in a page's query (a leading ? is fine; unknown or bad values fall back to the defaults) */
export function sceneFromQuery(query: string): SceneState {
  const q = new URLSearchParams(query)
  const d = DEFAULT_SCENE
  const month = int(q.get('month'))
  return {
    tab: oneOf(TABS, q.get('tab'), d.tab),
    scenario: oneOf(SCENARIOS, q.get('scenario'), d.scenario),
    time: oneOf(TIMES, q.get('time'), d.time),
    month: month !== null && month >= 1 && month <= 12 ? month : d.month,
    seasons: oneOf(SEASONS, q.get('seasons'), d.seasons),
    weather: oneOf(WEATHERS, q.get('weather'), d.weather),
    built: flag(q.get('built'), d.built),
    tower: oneOf(TOWERS, q.get('tower'), d.tower),
    trails: flag(q.get('trails'), d.trails),
    geared: flag(q.get('geared'), d.geared),
    dog: flag(q.get('dog'), d.dog),
    notes: oneOf(NOTES, q.get('notes'), d.notes),
    tool: oneOf(TOOLS, q.get('tool'), d.tool),
    animal: oneOf(ANIMALS, q.get('animal'), d.animal),
    dir: oneOf(DIRS, q.get('dir'), d.dir),
    freeze: flag(q.get('freeze'), d.freeze),
    width: clamp(int(q.get('width')), WIDTH_MIN, WIDTH_MAX, d.width),
    zoom: clamp(int(q.get('zoom')), ZOOM_MIN, ZOOM_MAX, d.zoom)
  }
}

/** The query for a state (only values that differ from the default; booleans as 1/0) */
export function sceneToQuery(s: SceneState): string {
  const q = new URLSearchParams()
  for (const key of KEYS) {
    const v = s[key]
    if (v === DEFAULT_SCENE[key]) continue
    q.set(key, typeof v === 'boolean' ? (v ? '1' : '0') : String(v))
  }
  return q.toString()
}

/** The harness page's query (index.html) for the Scene tab's iframe */
export function harnessQuery(s: SceneState): string {
  const q: [string, string][] = [['scenario', s.scenario]]
  if (!s.dog) q.push(['dog', '0'])
  if (s.built) q.push(['built', 'out'])
  if (s.tower > 0) q.push(['tower', String(s.tower)])
  if (s.trails) q.push(['trails', 'all'])
  if (s.geared) q.push(['crew', 'geared'])
  if (s.notes !== 'none') q.push(['notes', s.notes])
  if (s.tool !== 'none') q.push(['tool', s.tool])
  if (s.animal) q.push(['animal', s.animal], ['dir', s.dir])
  if (s.freeze) q.push(['freeze', '1'])
  // Without ?at the harness is always dusk with no season: the seasons go with the clock
  if (s.time !== 'dusk') q.push(['at', `2026-${String(s.month).padStart(2, '0')}-15T${HOURS[s.time]}`], ['seasons', s.seasons])
  if (s.weather !== 'clear') q.push(['weather', s.weather])
  // Every value is a plain word or a local time (its colons kept, as the harness's ?at is written)
  return q.map(([k, v]) => `${k}=${v}`).join('&')
}
