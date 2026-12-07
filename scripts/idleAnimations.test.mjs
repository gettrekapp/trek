// A CSS animation that never ends (an indicator that pulses, spins or breathes for as long as a
// state lasts) must step: `steps(n)` timing. A smooth one (ease, linear) makes Chromium draw a new
// frame on every display refresh (120 Hz on ProMotion Macs) for as long as it runs, and a
// box-shadow, background or SVG transform repaints on each of them. In Trek 0.17.0 five sleeping
// campsite hikers and a spinning worktree dot kept the renderer at ~25% and the GPU process at
// ~30% CPU with nothing else happening; stepped, each costs a few percent (measured in Chrome).
// Stepped timing only asks for a frame when the next step is due.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Smooth infinite animations that only run while something short is under way, not in a resting state
const TRANSIENT = new Map([
  ['.move-step.active .move-step-glyph', 'a worktree move in progress'],
  ['.summary-bubble-wave', 'the voice summary while it plays'],
  ['.sim-spinner', 'the simulator column while it starts']
])

function cssFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...cssFiles(path))
    else if (entry.name.endsWith('.css')) out.push(path)
  }
  return out
}

/** Each `animation:` declaration with `infinite`, with the selector of its rule */
function infiniteAnimations(css) {
  const found = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (const [, selector, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(rule)) {
    for (const decl of body.split(';')) {
      const m = decl.match(/^\s*animation\s*:\s*(.+)$/s)
      if (m && /\binfinite\b/.test(m[1])) found.push({ selector: selector.trim().replace(/\s+/g, ' '), value: m[1].trim() })
    }
  }
  return found
}

test('infinite CSS animations step (no smooth animation runs for as long as a state lasts)', () => {
  const files = [...cssFiles(join(root, 'src/renderer/src')), ...cssFiles(join(root, 'plugins'))]
  assert.ok(files.length > 0)
  const smooth = []
  for (const file of files) {
    for (const { selector, value } of infiniteAnimations(readFileSync(file, 'utf8'))) {
      if (/\bsteps\(|\bstep-(start|end)\b/.test(value)) continue
      if ([...TRANSIENT.keys()].some((s) => selector.includes(s))) continue
      smooth.push(`${relative(root, file)}: ${selector} { animation: ${value} }`)
    }
  }
  assert.deepEqual(smooth, [])
})

test('the scan sees an infinite animation and its timing', () => {
  assert.deepEqual(infiniteAnimations('.a, .b { color: red; animation: x 1s ease-in-out infinite; }'), [{ selector: '.a, .b', value: 'x 1s ease-in-out infinite' }])
  assert.deepEqual(infiniteAnimations('.a { animation: x 1s; }'), [])
})
