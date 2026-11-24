// scripts/campsite-sprites/png.mjs — PNGs as RGBA bytes for the campsite sprites (any PNG an editor
// saves is read as 8-bit RGBA; written as 8-bit RGBA).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { PNG } from 'pngjs'

/** { width, height, data: RGBA bytes } */
export function readPng(path) {
  const png = PNG.sync.read(readFileSync(path))
  return { width: png.width, height: png.height, data: png.data }
}

export function writePng(path, width, height, rgba) {
  const png = new PNG({ width, height })
  png.data = Buffer.from(rgba)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, PNG.sync.write(png, { colorType: 6 }))
}
