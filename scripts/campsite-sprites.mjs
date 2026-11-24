// scripts/campsite-sprites.mjs — decodes the campsite's sprites (plugins/campsite/sprites/: PNGs, 1 px
// per cell, frames side by side, and sprites.json) into plugins/campsite/shared/sprites.gen.ts (the
// sheets) and spriteMeta.gen.ts (sprites.json alone, so the server's camp can read the colour lists
// without loading the sheets), which the plugin imports. Run after editing a sprite: `npm run
// campsite:sprites` (`-- --watch` to keep regenerating while you edit; `-- --check` fails when either
// generated file is stale).
import { existsSync, readFileSync, readdirSync, realpathSync, watch, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALPHABET, scaleGroups, scaleOf } from '../plugins/campsite/shared/sprites.ts'
import { readPng } from './campsite-sprites/png.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SPRITES = join(root, 'plugins/campsite/sprites')
export const GENERATED = join(root, 'plugins/campsite/shared/sprites.gen.ts')
export const GENERATED_META = join(root, 'plugins/campsite/shared/spriteMeta.gen.ts')
const hex = (n) => n.toString(16).padStart(2, '0')

/** Every PNG under dir as its name ('hikers/body/walk'), sorted */
function names(dir, prefix = '') {
  const out = []
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...names(dir, rel))
    else if (e.name.endsWith('.png')) out.push(rel.slice(0, -4))
  }
  return out.sort()
}

/**
 * Whether a PNG file can hold clear pixels: an alpha channel (colour types 4 and 6) or a tRNS chunk.
 * Without either, pngjs reads every pixel as opaque, so a cleared cell would come back white.
 */
function hasAlpha(bytes) {
  const type = bytes[25]
  if (type === 4 || type === 6) return true
  for (let at = 8; at + 8 <= bytes.length; ) {
    const len = bytes.readUInt32BE(at)
    const kind = bytes.toString('latin1', at + 4, at + 8)
    if (kind === 'tRNS') return true
    if (kind === 'IDAT' || kind === 'IEND') return false
    at += 12 + len
  }
  return false
}

const COLOUR = /^#[0-9a-f]{6}$/
/** Palette colours that may be null */
const NULLABLE = new Set(['pineRust', 'snow'])

/**
 * sprites.json's key colours and colour lists, each a lowercase #rrggbb: the app matches key colours
 * against the PNGs' pixels (read as lowercase #rrggbb), so '#D97757' or '#fff' would never match
 */
function checkColours(meta) {
  const at = (path) => path.reduce((o, k) => (o == null ? undefined : o[k]), meta)
  const check = (field, value) => {
    if (typeof value !== 'string' || !COLOUR.test(value)) throw new Error(`sprites.json's ${field} is ${JSON.stringify(value)}; use a lowercase #rrggbb colour`)
  }
  /** A colour, a list of them (or of lists), or a record of them, at path; absent is fine */
  const walk = (field, value) => {
    if (value === undefined) return
    if (Array.isArray(value)) value.forEach((v, i) => walk(`${field}[${i}]`, v))
    else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(`${field}.${k}`, v)
    else check(field, value)
  }
  for (const path of [
    ['hiker', 'keys'],
    ['hiker', 'colors'],
    ['tent', 'keys'],
    ['tent', 'colors'],
    ['lights', 'key'],
    ['lights', 'colors'],
    ['lights', 'unlit'],
    ['scenery', 'keys'],
    ['scenery', 'flowers', 'bloomKey'],
    ['scenery', 'flowers', 'blooms']
  ])
    walk(path.join('.'), at(path))
  for (const [sign, s] of Object.entries(meta.signs ?? {})) walk(`signs.${sign}.key`, s?.key)
  // The palettes' colours (the scenery's keys recolour to them): numbers and flags are not colours, and
  // pineRust and snow may be null (no rust, no snow)
  for (const [name, palette] of Object.entries(meta.palettes ?? {}))
    for (const [k, v] of Object.entries(palette ?? {})) {
      if (typeof v === 'number' || typeof v === 'boolean' || (v === null && NULLABLE.has(k))) continue
      check(`palettes.${name}.${k}`, v)
    }
}

/**
 * Each sheet's `scale` (strip px per cell; 1 when left out) a number above 0, and the sheets that are
 * drawn as one (scaleGroups: the dog, the hiker's layers, the cairn, a building's tiers, the
 * noticeboard) at one scale
 */
function checkScales(meta) {
  for (const [name, entry] of Object.entries(meta.sheets ?? {})) {
    if (entry?.scale === undefined) continue
    if (typeof entry.scale !== 'number' || !Number.isFinite(entry.scale) || entry.scale <= 0)
      throw new Error(`sprites.json's ${name} has scale ${JSON.stringify(entry.scale)}; use a number above 0 (a whole number keeps the pixels even)`)
  }
  for (const [group, sheets] of scaleGroups({ sheets: meta.sheets ?? {}, buildings: meta.buildings })) {
    const first = sheets[0]
    const other = sheets.find((n) => scaleOf(meta.sheets[n]) !== scaleOf(meta.sheets[first]))
    if (other)
      throw new Error(`sprites.json: ${group} must share one scale, but ${first} has ${scaleOf(meta.sheets[first])} and ${other} has ${scaleOf(meta.sheets[other])}; give them the same scale`)
  }
}

/** { meta: sprites.json, sheets: { name: SheetData } } */
export function readSheets(dir = SPRITES) {
  const meta = JSON.parse(readFileSync(join(dir, 'sprites.json'), 'utf8'))
  checkColours(meta)
  checkScales(meta)
  const listed = meta.sheets ?? {}
  const found = names(dir)
  for (const name of Object.keys(listed)) if (!found.includes(name)) throw new Error(`sprites.json lists ${name}, but there is no ${name}.png; add the PNG or remove ${name} from sprites.json's sheets`)
  const sheets = {}
  for (const name of found) {
    const file = `${name}.png`
    const entry = listed[name]
    if (!entry) throw new Error(`${file} is not in sprites.json's sheets; delete it (an editor's copy?) or add "${name}": { "w", "h", "frames" } to sprites.json`)
    const { w, h } = entry
    const frames = entry.frames ?? 1
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) throw new Error(`sprites.json's ${name} needs a frame size: whole-number "w" and "h" (px)`)
    const bytes = readFileSync(join(dir, file))
    if (!hasAlpha(bytes)) throw new Error(`${file} has no alpha channel, so its clear cells would turn opaque; save it as RGBA (or grey + alpha)`)
    const { width, height, data } = readPng(join(dir, file))
    if (width !== w * frames || height !== h) throw new Error(`${file} is ${width}×${height} px, but sprites.json says ${frames} frame${frames === 1 ? '' : 's'} of ${w}×${h} (${w * frames}×${h}); resize the PNG or fix ${name} in sprites.json`)
    const palette = []
    const index = new Map()
    let cells = ''
    for (let i = 0; i < width * height; i++) {
      const a = data[i * 4 + 3]
      if (a === 0) {
        cells += '.'
        continue
      }
      if (a !== 255) throw new Error(`${file}: pixel ${i % width},${Math.floor(i / width)} is partly transparent (alpha ${a}); use fully opaque or fully clear pixels`)
      const c = `#${hex(data[i * 4])}${hex(data[i * 4 + 1])}${hex(data[i * 4 + 2])}`
      let k = index.get(c)
      if (k === undefined) {
        if (palette.length === ALPHABET.length) throw new Error(`${file} has more than ${ALPHABET.length} colours; use fewer`)
        k = palette.length
        palette.push(c)
        index.set(c, k)
      }
      cells += ALPHABET[k]
    }
    sheets[name] = { w, h, frames, palette, cells }
  }
  return { meta, sheets }
}

const HEADER = [
  '// GENERATED by scripts/campsite-sprites.mjs from plugins/campsite/sprites/: do not edit. Edit the PNGs',
  '// and sprites.json there, then run `npm run campsite:sprites` (or `npm run campsite:sprites -- --watch`).'
]

/** sprites.gen.ts: the sheets, and META re-exported from spriteMeta.gen.ts */
export function renderModule({ sheets }) {
  return [
    ...HEADER,
    "import type { SheetData } from './sprites.ts'",
    '',
    "export { META } from './spriteMeta.gen.ts'",
    '',
    'export const SHEETS: Readonly<Record<string, SheetData>> = {',
    ...Object.keys(sheets).map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(sheets[name])},`),
    '}',
    ''
  ].join('\n')
}

/** spriteMeta.gen.ts: sprites.json alone (no sheets) */
export function renderMeta({ meta }) {
  return [...HEADER, "import type { SpriteMeta } from './sprites.ts'", '', `export const META: SpriteMeta = ${JSON.stringify(meta, null, 2)}`, ''].join('\n')
}

/** Each generated file's path and text */
export function buildGenerated(dir = SPRITES) {
  const read = readSheets(dir)
  return [
    [GENERATED, renderModule(read)],
    [GENERATED_META, renderMeta(read)]
  ]
}

/** A generated file as it is, CRs dropped (a Windows checkout may hold CRLF; we write LF) */
export const current = (file) => (existsSync(file) ? readFileSync(file, 'utf8').replace(/\r/g, '') : '')

/** The generated files that differ from what the sprites make */
export const stale = (built = buildGenerated()) => built.filter(([file, text]) => text !== current(file)).map(([file]) => file)

function write() {
  const built = buildGenerated()
  const out = stale(built)
  if (out.length === 0) return console.log('campsite sprites: up to date')
  for (const [file, text] of built) {
    if (!out.includes(file)) continue
    writeFileSync(file, text)
    console.log(`campsite sprites: wrote ${file}`)
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  if (args.includes('--check')) {
    const out = stale()
    if (out.length > 0) {
      console.error(`campsite sprites: ${out.map((f) => basename(f)).join(' and ')} ${out.length === 1 ? 'is' : 'are'} stale; run \`npm run campsite:sprites\``)
      process.exit(1)
    }
    console.log('campsite sprites: up to date')
  } else {
    write()
    if (args.includes('--watch')) {
      let timer = null
      watch(SPRITES, { recursive: true }, () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          try {
            write()
          } catch (e) {
            console.error(`campsite sprites: ${e.message}`)
          }
        }, 150)
      })
      console.log(`campsite sprites: watching ${SPRITES}`)
    }
  }
}
