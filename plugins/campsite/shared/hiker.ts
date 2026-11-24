// A hiker's look, from its session's id: the same id always gives the same hiker (after a restart
// too). The provider picks the jacket; everything else comes from the id. A crew member's gear
// (campsite part 3b) is worn over it: `withKit`. Pure.
import { GEAR_SLOTS, type GearTiers } from './catalog.ts'
import { META } from './spriteMeta.gen.ts'

export const HATS = ['beanie', 'bucket', 'cap', 'headlamp', 'none'] as const
export type Hat = (typeof HATS)[number]
const GEARS = ['pole', 'map', 'mug', 'compass'] as const
export type Gear = (typeof GEARS)[number]

// The colour lists live in sprites/sprites.json (hiker.colors). Changing a list's length there
// reshuffles every existing hiker (lookFor picks by index)
const COLORS = META.hiker.colors
export const HAT_COLORS: readonly string[] = COLORS.hatColors
export const HAIRS: readonly string[] = COLORS.hairs
export const SKINS: readonly string[] = COLORS.skins
export const PACKS: readonly string[] = COLORS.packs
export const PANTS: readonly string[] = COLORS.pants

export const JACKETS: Readonly<Record<string, string>> = COLORS.jackets
export const NEUTRAL_JACKET: string = COLORS.neutralJacket

export interface Look {
  jacket: string
  hat: Hat
  hatColor: string
  hair: string
  skin: string
  beard: boolean
  pack: string
  gear: Gear
  pants: string
  /** A crew member's gear tiers, worn over the look (pixels.ts); absent: none */
  kit?: Readonly<GearTiers>
}

/** 32-bit FNV-1a */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** mulberry32: a small seeded generator, numbers in [0, 1) */
function generator(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function lookFor(terminalId: string, provider: string): Look {
  const next = generator(fnv1a(terminalId))
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]
  // A fixed order of draws: adding a field later goes at the end, so existing hikers keep their looks.
  // Changing the length of a palette list (HATS, or HAIRS, … in sprites.json) reshuffles every existing hiker too.
  const hat = pick(HATS)
  const hatColor = pick(HAT_COLORS)
  const hair = pick(HAIRS)
  const skin = pick(SKINS)
  const beard = next() < 0.3
  const pack = pick(PACKS)
  const gear = pick(GEARS)
  // Added after the first release: drawn last, so earlier traits are unchanged
  const pants = pick(PANTS)
  const jacket = Object.hasOwn(JACKETS, provider) ? JACKETS[provider] : NEUTRAL_JACKET
  return { jacket, hat, hatColor, hair, skin, beard, pack, gear, pants }
}

/** The look wearing a member's gear (the same look when it has none) */
export function withKit(look: Look, gear: Readonly<GearTiers> | null | undefined): Look {
  if (!gear || GEAR_SLOTS.every((slot) => gear[slot] === 0)) return look
  return { ...look, kit: { ...gear } }
}

/** Gear tiers as a short key ("1203": pack, boots, hat, tool), for memos and texture keys; '' for none */
export const kitKey = (gear: Readonly<GearTiers> | null | undefined): string => (!gear || GEAR_SLOTS.every((slot) => gear[slot] === 0) ? '' : GEAR_SLOTS.map((slot) => gear[slot]).join(''))

/** The tiers a kitKey holds; null for '' (or anything that isn't one) */
export function kitOf(key: string): GearTiers | null {
  if (!/^[0-3]{4}$/.test(key)) return null
  const out = {} as GearTiers
  GEAR_SLOTS.forEach((slot, i) => {
    out[slot] = Number(key[i])
  })
  return out
}
