// scripts/campsite-scene-check.mjs — loads the campsite's test scene (plugins/campsite/dev/scene.html)
// headless, as `npm run dev` serves it: a Vite server rooted at the renderer with the app's renderer
// plugins (React with its refresh, and scripts/vite-plugin-dev-pages.mjs), HMR on. It fails on a page
// error, a CSP violation, Vite's error overlay, a gallery that draws fewer than 100 canvases, a Scene
// tab whose iframe's strip doesn't draw, or controls that don't reach the iframe and the URL. It
// screenshots both tabs into .campsite-render/scene/ (gitignored). Not part of `npm test` (it needs
// Chrome; CHROME_PATH picks it). Usage: node scripts/campsite-scene-check.mjs [outDir]
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { chromium } from 'playwright-core'
import { PNG } from 'pngjs'
import { createServer } from 'vite'
import { devPages } from './vite-plugin-dev-pages.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = resolve(process.argv[2] ?? join(root, '.campsite-render/scene'))
const CHROME = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: '/usr/bin/google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
}
const PAGE = '/__plugin-dev/campsite/scene.html'

mkdirSync(out, { recursive: true })
// The last run's gallery parts (there may have been more of them)
for (const f of readdirSync(out)) if (/^gallery-\d+\.png$/.test(f)) rmSync(join(out, f))
const server = await createServer({
  configFile: false,
  root: join(root, 'src/renderer'),
  logLevel: 'warn',
  plugins: [react(), devPages({ root })],
  // The page is outside the renderer's root: the dependency scan doesn't find its imports up front
  optimizeDeps: { include: ['react', 'react-dom/client', 'react/jsx-dev-runtime', 'pixi.js'] },
  server: { host: '127.0.0.1', port: 0 }
})
await server.listen()
const base = server.resolvedUrls.local[0].replace(/\/$/, '')
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? CHROME[process.platform], args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
const problems = []

/** The distinct colours in a PNG (up to `cap`) */
function colours(buffer, cap = 64) {
  const png = PNG.sync.read(buffer)
  const seen = new Set()
  for (let i = 0; i < png.data.length && seen.size < cap; i += 4 * 7) seen.add(png.data.readUInt32BE(i))
  return seen.size
}

async function open(name, query, viewport = { width: 1400, height: 800 }) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 })
  page.on('pageerror', (e) => problems.push(`${name}: page error: ${e.message}`))
  // Console messages come from every frame (the iframe's too)
  page.on('console', (m) => {
    const text = m.text()
    if (text.startsWith('Failed to load resource')) return
    if (m.type() === 'error' || text.includes('Content Security Policy') || text.includes('[campsite]')) problems.push(`${name}: console ${m.type()}: ${text}`)
  })
  // A 404's console line has no URL: name it (the browser's own favicon.ico ask is fine)
  page.on('response', (r) => {
    if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) problems.push(`${name}: ${r.status()} for ${r.url()}`)
  })
  page.on('requestfailed', (r) => problems.push(`${name}: request failed: ${r.url()} ${r.failure()?.errorText ?? ''}`))
  await page.goto(`${base}${PAGE}${query}`)
  await page.waitForSelector('.sc-tabs', { timeout: 30000 })
  return page
}

const overlay = async (page, name) => {
  for (const frame of page.frames()) {
    if (await frame.evaluate(() => document.querySelector('vite-error-overlay') !== null).catch(() => false)) problems.push(`${name}: Vite's error overlay is up in ${frame.url()}`)
  }
}

/** The Scene tab's strip: the iframe's Pixi canvas up and drawing (its pixels many colours) */
async function strip(page, name) {
  const frame = page.frameLocator('iframe[title="Campsite strip"]')
  await frame.locator('.cs-canvas canvas').waitFor({ timeout: 20000 })
  await page.waitForTimeout(1500)
  const box = await frame.locator('.campsite').boundingBox()
  if (!box || box.height < 100) problems.push(`${name}: the strip is ${JSON.stringify(box)}`)
  const shot = await frame.locator('.cs-canvas canvas').screenshot()
  const n = colours(shot)
  if (n < 12) problems.push(`${name}: the strip's canvas shows ${n} colours: not drawing`)
  return n
}

try {
  // The Scene tab, defaults: the strip at 1600 px, built out, with trails
  {
    const page = await open('scene', '')
    const n = await strip(page, 'scene')
    await overlay(page, 'scene')
    await page.screenshot({ path: join(out, 'scene.png') })
    console.log(`wrote ${join(out, 'scene.png')} (strip: ${n}+ colours)`)

    // A control reaches the iframe and the URL
    await page.selectOption('label.sc-control:has-text("Scenario") select', 'grouped')
    await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src')?.includes('scenario=grouped') && location.search.includes('scenario=grouped'), null, { timeout: 5000 }).catch(() => problems.push('scene: the scenario select reached neither the iframe nor the URL'))
    await page.close()
  }
  // The Scene tab in another state, from the URL: night in January, rain, tower II, geared crew, a deer, notes, a tool, 1200 px
  {
    const page = await open('scene-night', '?time=night&month=1&weather=rain&tower=2&geared=1&animal=deer&notes=some&tool=edit&width=1200')
    const src = await page.getAttribute('iframe', 'src')
    const want = 'index.html?scenario=few&built=out&tower=2&trails=all&crew=geared&notes=some&tool=edit&animal=deer&dir=left&at=2026-01-15T22:00&seasons=north&weather=rain'
    if (src !== want) problems.push(`scene-night: the iframe shows ${src}, not ${want}`)
    await strip(page, 'scene-night')
    await overlay(page, 'scene-night')
    await page.screenshot({ path: join(out, 'scene-night.png') })
    console.log(`wrote ${join(out, 'scene-night.png')}`)
    await page.close()
  }
  // The Gallery tab: many canvases, each drawn (some pixel not clear); its top, then all of it
  {
    const page = await open('gallery', '?tab=gallery')
    await page.waitForSelector('canvas.sc-px', { timeout: 20000 })
    await page.waitForTimeout(300)
    const counts = await page.evaluate(() => {
      const all = [...document.querySelectorAll('canvas.sc-px')]
      const drawn = all.filter((c) => {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
        for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) return true
        return false
      })
      const blank = all.filter((c) => !drawn.includes(c)).map((c) => c.closest('[data-sheet]')?.getAttribute('data-sheet') ?? 'a hiker')
      return { all: all.length, drawn: drawn.length, blank: [...new Set(blank)], sheets: document.querySelectorAll('[data-sheet]').length }
    })
    console.log(`gallery: ${counts.drawn} of ${counts.all} canvases drawn, ${counts.sheets} sheets`)
    if (counts.drawn < 100) problems.push(`gallery: only ${counts.drawn} canvases drawn`)
    if (counts.blank.length > 0) console.log(`gallery: frames with no pixels (fine when the art is empty there): ${counts.blank.join(', ')}`)
    // Labels don't overlap one another
    const overlaps = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('.sc-label, .sc-variant-name, .sc-hikers > span')].map((el) => ({ el, r: el.getBoundingClientRect() })).filter((b) => b.r.width > 0)
      const found = []
      for (let i = 0; i < boxes.length; i++)
        for (let j = i + 1; j < boxes.length; j++) {
          const [a, b] = [boxes[i].r, boxes[j].r]
          if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) found.push(`${boxes[i].el.textContent} / ${boxes[j].el.textContent}`)
        }
      return found.slice(0, 10)
    })
    for (const o of overlaps) problems.push(`gallery: labels overlap: ${o}`)
    await overlay(page, 'gallery')
    await page.screenshot({ path: join(out, 'gallery.png') })
    console.log(`wrote ${join(out, 'gallery.png')}`)
    // All of it, in parts 4000 px tall: the gallery scrolled down a part at a time
    const PART = 4000
    await page.setViewportSize({ width: 1400, height: PART })
    await page.waitForTimeout(200)
    const { scroll, view } = await page.evaluate(() => {
      const g = document.querySelector('.sc-gallery')
      return { scroll: g.scrollHeight, view: g.clientHeight }
    })
    for (let i = 0, top = 0; top < scroll; i++, top += view) {
      await page.evaluate((y) => (document.querySelector('.sc-gallery').scrollTop = y), top)
      await page.waitForTimeout(100)
      const path = join(out, `gallery-${i + 1}.png`)
      await page.screenshot({ path })
      console.log(`wrote ${path}`)
    }
    await page.setViewportSize({ width: 1400, height: 800 })
    // The zoom slider redraws at its value, and keeps it in the URL
    const dogWidth = () => page.evaluate(() => document.querySelector('[data-sheet="dog/run"] canvas')?.width ?? 0)
    const at6 = await dogWidth()
    await page.locator('input[aria-label="Zoom"]').fill('3')
    await page.waitForFunction(() => location.search.includes('zoom=3'), null, { timeout: 5000 }).catch(() => problems.push('gallery: the zoom did not reach the URL'))
    const at3 = await dogWidth()
    if (!(at6 > 0 && at3 * 2 === at6)) problems.push(`gallery: dog/run is ${at6} px wide at zoom 6 and ${at3} at zoom 3`)
    await page.close()
  }
} finally {
  await browser.close()
  await server.close()
}
if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('campsite scene: ok')
