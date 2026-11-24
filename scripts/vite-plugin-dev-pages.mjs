// scripts/vite-plugin-dev-pages.mjs — dev-only (serve) Vite plugin for the app's renderer: serves each
// plugin's dev pages (plugins/<id>/dev/*) at /__plugin-dev/<id>/…, and regenerates the plugins'
// sprites (plugins/<id>/sprites/) when a file there changes (and once at start), so open windows
// reload with them (spriteWatcher). Errors show in Vite's overlay until fixed. Not used by builds.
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

/**
 * The sprites' save → regenerate → reload step, without Vite (configureServer wires it): `changed(path)`
 * for a file under one of `folders` runs `regenerate` (regenerateSprites' result) once `delay` ms pass
 * with no other change; `start()` runs it once soon after the server starts, so generated files already
 * stale are fixed (it writes only what changed; the generated files aren't under `folders`, so a write
 * never triggers another run). The windows' reloads are all this step's:
 * - a failure sends Vite's error overlay ({ type: 'error' }), and keeps it: `connected(sendTo)` sends it
 *   again to a window that connects meanwhile (a Cmd+R would otherwise hide a still-broken sprite);
 * - a good run that wrote files has `invalidate(wrote)` drop their modules from Vite's graph, then sends
 *   one full-reload (not one per file, and not a React refresh: the strip's texture caches start fresh);
 * - a good run after a failure that wrote nothing (the fix undid the broken change) reloads too, to
 *   clear the overlay.
 * The plugin's handleHotUpdate swallows Vite's own update for a generated file (`generated`), so a
 * write reloads once. A run that starts while one is going waits for it, then runs again.
 */
export function spriteWatcher({ folders = [], regenerate, send, invalidate = () => {}, delay = 150, setTimer = setTimeout, clearTimer = clearTimeout, log = console }) {
  /** Every generated file seen so far (absolute) */
  const generated = new Set()
  let timer = null
  let error = null
  let running = null
  let again = false
  let disposed = false

  const errorPayload = () => ({ type: 'error', err: { message: `Sprites: ${error.message}`, stack: '', plugin: 'trek-dev-pages' } })

  const once = async () => {
    const result = await regenerate()
    if (disposed) return
    if (result.error) {
      error = result.error
      log.error(`[dev-pages] sprites: ${error.message}`)
      send(errorPayload())
      return
    }
    for (const f of result.files) generated.add(resolve(f))
    const recovered = error !== null
    error = null
    if (result.wrote.length > 0) invalidate(result.wrote.map((f) => resolve(f)))
    if (result.wrote.length > 0 || recovered) send({ type: 'full-reload' })
  }

  const run = async () => {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        do {
          again = false
          await once()
        } while (again && !disposed)
      } finally {
        running = null
      }
    })()
    return running
  }

  const schedule = () => {
    if (disposed) return
    clearTimer(timer)
    timer = setTimer(() => {
      timer = null
      void run()
    }, delay)
  }

  return {
    generated,
    /** A file under the watched folders was added, changed or removed */
    changed(path) {
      if (folders.some((dir) => inside(dir, resolve(path)))) schedule()
    },
    /** One run soon after the server starts */
    start: schedule,
    /** Runs now (tests; the timers call it) */
    run,
    /** A window's socket connected: the current error again, if the sprites are still broken */
    connected(sendTo = send) {
      if (error) sendTo(errorPayload())
    },
    get failed() {
      return error !== null
    },
    dispose() {
      disposed = true
      clearTimer(timer)
      timer = null
    }
  }
}

/** A path as the module graph's key (forward slashes) */
const graphPath = (abs) => abs.split(sep).join('/')

export function devPages({ root }) {
  /** The sprite step (configureServer's), for handleHotUpdate */
  let watcher = null
  return {
    name: 'trek-dev-pages',
    apply: 'serve',
    configureServer(server) {
      // 1. The pages: before Vite's own middlewares (its SPA fallback would answer with the app's
      // index.html). Anything else under the prefix is a 404, never the app's page.
      server.middlewares.use(async (req, res, next) => {
        if (typeof req.url !== 'string' || !req.url.startsWith(PREFIX)) return next()
        // Only pages: a page's module scripts are served at /@fs (rewriteScripts), never here
        const file = devPagePath(root, req.url)
        if (!file || !file.endsWith('.html')) return notFound(res)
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

      // 2. The sprites: regenerate on a change under any plugins/<id>/sprites/ (debounced), and once at start
      const folders = spritePlugins(root).map((id) => join(root, 'plugins', id, 'sprites'))
      if (folders.length === 0) return
      const graph = server.environments?.client?.moduleGraph ?? server.moduleGraph
      watcher = spriteWatcher({
        folders,
        regenerate: () => regenerateSprites(root, console),
        send: (payload) => server.ws.send(payload),
        invalidate: (files) => {
          for (const file of files) for (const mod of graph?.getModulesByFile(graphPath(file)) ?? []) graph.invalidateModule(mod)
        }
      })
      server.watcher.add(folders)
      for (const event of ['add', 'change', 'unlink']) server.watcher.on(event, (path) => watcher.changed(path))
      server.ws.on('connection', (socket) => watcher.connected((payload) => socket.send(JSON.stringify(payload))))
      watcher.start()
      server.httpServer?.once('close', () => watcher.dispose())
    },
    // A generated sprites module changed: the sprite step has reloaded the windows (one full reload,
    // so the strip's texture caches start fresh; a React refresh would keep them). Vite's own update
    // is dropped (it has invalidated the module). A generated file written by hand (npm run
    // campsite:sprites) while the server runs shows on the next reload.
    handleHotUpdate({ file }) {
      if (watcher?.generated.has(resolve(file))) return []
    }
  }
}

/** A 404 for a URL under the prefix that isn't a dev page */
function notFound(res) {
  res.statusCode = 404
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end('Not found')
}
