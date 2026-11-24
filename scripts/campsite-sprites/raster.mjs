// scripts/campsite-sprites/raster.mjs — the sprite exporter's grids: { w, h, cells }, one '#rrggbb'
// (lowercase) or null per cell, row by row. Rects paint as shared/stage.ts's rasterize does (later
// over earlier, clipped); polygons fill the cells whose middles are inside (even-odd), crisp.

export const grid = (w, h) => ({ w, h, cells: new Array(w * h).fill(null) })

/** Paints rects ({x, y, w, h, fill}) onto g, each moved by (dx, dy); returns g */
export function paint(g, rects, dx = 0, dy = 0) {
  for (const r of rects) {
    const fill = r.fill.toLowerCase()
    for (let y = Math.max(0, r.y + dy); y < Math.min(g.h, r.y + dy + r.h); y++)
      for (let x = Math.max(0, r.x + dx); x < Math.min(g.w, r.x + dx + r.w); x++) g.cells[y * g.w + x] = fill
  }
  return g
}

export const rectsGrid = (rects, w, h) => paint(grid(w, h), rects)

/** Fills a polygon (flat [x, y, …]) in world coordinates; the grid's cell (0, 0) is world (ox, oy) */
export function fillPolygon(g, points, fill, ox = 0, oy = 0) {
  const n = points.length / 2
  const color = fill.toLowerCase()
  for (let y = 0; y < g.h; y++) {
    const py = y + oy + 0.5
    for (let x = 0; x < g.w; x++) {
      const px = x + ox + 0.5
      let inside = false
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = points[2 * i]
        const yi = points[2 * i + 1]
        const xj = points[2 * j]
        const yj = points[2 * j + 1]
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside
      }
      if (inside) g.cells[y * g.w + x] = color
    }
  }
  return g
}

/** Equal-sized frames side by side, left to right */
export function strip(frames) {
  const { w, h } = frames[0]
  const out = grid(w * frames.length, h)
  frames.forEach((f, i) => {
    if (f.w !== w || f.h !== h) throw new Error(`frame ${i} is ${f.w}×${f.h}, not ${w}×${h}`)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.cells[y * out.w + i * w + x] = f.cells[y * w + x]
  })
  return out
}

/** A copy with colours mapped (others kept) */
export const recolor = (g, map) => ({ w: g.w, h: g.h, cells: g.cells.map((c) => (c !== null && Object.hasOwn(map, c) ? map[c].toLowerCase() : c)) })

export const sameGrid = (a, b) => a.w === b.w && a.h === b.h && a.cells.every((c, i) => c === b.cells[i])

export const isEmpty = (g) => g.cells.every((c) => c === null)

/** RGBA bytes: empty cells fully clear, the rest opaque */
export function toRgba(g) {
  const out = new Uint8Array(g.w * g.h * 4)
  g.cells.forEach((c, i) => {
    if (c === null) return
    const n = parseInt(c.slice(1), 16)
    out[i * 4] = (n >> 16) & 255
    out[i * 4 + 1] = (n >> 8) & 255
    out[i * 4 + 2] = n & 255
    out[i * 4 + 3] = 255
  })
  return out
}

/** The integer box around rects ({x, y, w, h}) and flat points */
export function bounds(rects, points = []) {
  const xs = [...rects.flatMap((r) => [r.x, r.x + r.w]), ...points.filter((_, i) => i % 2 === 0)]
  const ys = [...rects.flatMap((r) => [r.y, r.y + r.h]), ...points.filter((_, i) => i % 2 === 1)]
  const x = Math.floor(Math.min(...xs))
  const y = Math.floor(Math.min(...ys))
  return { x, y, w: Math.ceil(Math.max(...xs)) - x, h: Math.ceil(Math.max(...ys)) - y }
}
