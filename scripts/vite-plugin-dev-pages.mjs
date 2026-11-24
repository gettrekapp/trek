// scripts/vite-plugin-dev-pages.mjs — dev-only (serve) Vite plugin for the app's renderer: serves each
// plugin's dev pages (plugins/<id>/dev/*) at /__plugin-dev/<id>/…, and regenerates the plugins'
// sprites (plugins/<id>/sprites/) when a file there changes, so open windows reload with them.
// Errors show in Vite's overlay. Not used by builds.
//
// The config bundles this file (electron-vite), so it never reads its own import.meta.url: every path
// comes from `root`, the repo.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const PREFIX = '/__plugin-dev/'
const ID = /^[a-z0-9-]+$/
const SEGMENT = /^[A-Za-z0-9._-]+$/

/** Whether `path` is inside `dir` (not dir itself) */
const inside = (dir, path) => {
  const rel = relative(dir, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * `/__plugin-dev/<id>/<rest>` as the absolute path of that file under `<root>/plugins/<id>/dev/`, or
 * null: the id a plain name, each segment of rest a plain name (no '.' or '..'), the file existing
 * inside that folder (symlinks followed). A query string is ignored.
 */
export function devPagePath(root, url) {
  if (typeof url !== 'string' || !url.startsWith(PREFIX)) return null
  const [id, ...rest] = url.slice(PREFIX.length).split(/[?#]/)[0].split('/')
  if (!ID.test(id) || rest.length === 0) return null
  if (!rest.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..')) return null
  const dir = join(root, 'plugins', id, 'dev')
  const file = resolve(dir, ...rest)
  if (!inside(dir, file) || !existsSync(file)) return null
  try {
    if (!statSync(file).isFile() || !inside(realpathSync(dir), realpathSync(file))) return null
  } catch {
    return null
  }
  return file
}

/** A path as Vite's /@fs URL (forward slashes; a Windows drive as /@fs/C:/…) */
const fsUrl = (abs) => `/@fs/${abs.split(sep).join('/').replace(/^\/+/, '')}`

/** The page's relative module scripts (`<script type="module" src="./x.tsx">`) pointed at /@fs */
export function rewriteScripts(html, file) {
  const dir = resolve(file, '..')
  return html.replace(/<script\b[^>]*>/g, (tag) => {
    if (!/\btype=["']module["']/.test(tag)) return tag
    return tag.replace(/\bsrc=(["'])([^"']+)\1/, (whole, q, src) => {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(src)) return whole
      const abs = resolve(dir, src)
      return inside(dir, abs) ? `src=${q}${fsUrl(abs)}${q}` : whole
    })
  })
}

/**
 * The plugins whose sprites have a generator, and the script that holds it (its buildGenerated()
 * returns [path, text] pairs). Today only the campsite's.
 */
const GENERATORS = { campsite: 'scripts/campsite-sprites.mjs' }

/** The plugin ids with a plugins/<id>/sprites/sprites.json */
export function spritePlugins(root) {
  const dir = join(root, 'plugins')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'sprites', 'sprites.json')))
    .map((e) => e.name)
    .sort()
}

const current = (file) => (existsSync(file) ? readFileSync(file, 'utf8').replace(/\r/g, '') : null)

/**
 * Runs every plugin's sprite generator and writes the files whose text changed: `{ wrote, files }`
 * (files: every generated path), or `{ error }` with nothing written when any generator fails.
 * `builds` replaces a plugin's generator (tests); `write` replaces writeFileSync.
 */
export async function regenerateSprites(root, log = console, { builds = {}, write = writeFileSync } = {}) {
  const built = []
  try {
    for (const id of spritePlugins(root)) {
      let build = builds[id]
      if (!build) {
        if (!GENERATORS[id]) continue
        const mod = await import(pathToFileURL(join(root, GENERATORS[id])).href)
        build = () => mod.buildGenerated()
      }
      built.push(...(await build()))
    }
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  const wrote = []
  for (const [file, text] of built) {
    if (current(file) === text) continue
    write(file, text)
    wrote.push(file)
    log.log(`[dev-pages] sprites: wrote ${relative(root, file)}`)
  }
  return { wrote, files: built.map(([file]) => file) }
}

export function devPages({ root }) {
  /** The generated files seen so far: a change to one reloads the windows, not a hot update */
  const generated = new Set()
  return {
    name: 'trek-dev-pages',
    apply: 'serve',
    configureServer(server) {
      // 1. The pages: before Vite's own middlewares (its SPA fallback would answer with the app's index.html)
      server.middlewares.use(async (req, res, next) => {
        const file = devPagePath(root, req.url)
        if (!file || !file.endsWith('.html')) return next()
        try {
          const html = await server.transformIndexHtml(req.url, rewriteScripts(readFileSync(file, 'utf8'), file), req.originalUrl)
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Cache-Control', 'no-cache')
          res.end(html)
        } catch (err) {
          next(err)
        }
      })

      // 2. The sprites: regenerate on a change under any plugins/<id>/sprites/ (debounced)
      const folders = spritePlugins(root).map((id) => join(root, 'plugins', id, 'sprites'))
      if (folders.length === 0) return
      server.watcher.add(folders)
      let timer = null
      let failed = false
      const run = async () => {
        const result = await regenerateSprites(root, console)
        if (result.error) {
          failed = true
          console.error(`[dev-pages] sprites: ${result.error.message}`)
          server.ws.send({ type: 'error', err: { message: `Sprites: ${result.error.message}`, stack: '', plugin: 'trek-dev-pages' } })
          return
        }
        for (const f of result.files) generated.add(resolve(f))
        // Each written file reloads the windows through handleHotUpdate, once Vite's watcher sees it.
        // A fix that only undid the broken change writes nothing: reload to clear the overlay.
        if (result.wrote.length === 0 && failed) server.ws.send({ type: 'full-reload' })
        failed = false
      }
      const onChange = (path) => {
        if (!folders.some((dir) => inside(dir, resolve(path)))) return
        clearTimeout(timer)
        timer = setTimeout(() => void run(), 150)
      }
      server.watcher.on('add', onChange)
      server.watcher.on('change', onChange)
      server.watcher.on('unlink', onChange)
      server.httpServer?.once('close', () => clearTimeout(timer))
    },
    // A generated sprites module changed: a full reload, so the strip's texture caches start fresh
    // (a React refresh would keep them). Vite has already invalidated the module.
    handleHotUpdate({ file, server }) {
      if (!generated.has(resolve(file))) return
      server.ws.send({ type: 'full-reload' })
      return []
    }
  }
}
