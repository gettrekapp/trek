// Pixel art's smallest pieces, shared by the hikers (pixels.ts) and the sprites (sprites.ts) without
// either importing the other at runtime: a rect of one colour on a grid, and a colour's shade. Pure.

export interface Rect {
  x: number
  y: number
  w: number
  h: number
  fill: string
}

/** A hex color with each channel × 0.76: sleeves and hems, so arms do not merge into the torso */
export function shade(hex: string): string {
  return '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * 0.76).toString(16).padStart(2, '0')).join('')
}
