// scripts/serverPluginBundle.test.mjs — compiling an installed plugin's server.js (installable
// feature plugins 0a): CommonJS with Node's built-ins only, the contract on __trekServerPlugin.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadServerBundle } from '../server/src/plugins/serverBundle.ts'

const PLUGIN = `
const { pluginError } = globalThis.__trekServerPlugin
const path = require('node:path')
module.exports = { default: { manifest: { id: 'prapps' }, setup: () => ({ handlers: { ping: () => path.basename('/a/b'), fail: () => { throw pluginError('NOT_FOUND', 'gone') } } }) } }
`

test('a bundle that exports a plugin as default, using a built-in and the contract', () => {
  const plugin = loadServerBundle(PLUGIN, 'trek-plugin:prapps/server.js')
  assert.equal(plugin.manifest.id, 'prapps')
  const instance = plugin.setup({})
  assert.equal(instance.handlers.ping(), 'b')
  assert.throws(() => instance.handlers.fail(), (err) => err.code === 'NOT_FOUND')
})

test('module.exports itself may be the plugin', () => {
  const plugin = loadServerBundle(`module.exports = { manifest: { id: 'x' }, setup: () => ({ handlers: {} }) }`, 'f.js')
  assert.equal(plugin.manifest.id, 'x')
})

test('require of anything but a built-in is refused, with the reason', () => {
  assert.throws(() => loadServerBundle(`require('left-pad')`, 'f.js'), /its server\.js failed when loaded: Cannot require "left-pad": an installed plugin's server\.js must be bundled/)
  assert.throws(() => loadServerBundle(`require('./other.js')`, 'f.js'), /Cannot require "\.\/other\.js"/)
  assert.doesNotThrow(() => loadServerBundle(`require('fs'); module.exports = { manifest: { id: 'x' }, setup() { return { handlers: {} } } }`, 'f.js'), 'a bare built-in name')
})

test('a bundle that does not compile, throws, or exports no plugin', () => {
  assert.throws(() => loadServerBundle(`module.exports = {`, 'f.js'), /its server\.js does not compile/)
  assert.throws(() => loadServerBundle(`throw new Error('boom')`, 'f.js'), /its server\.js failed when loaded: boom/)
  assert.throws(() => loadServerBundle(`module.exports = { setup() {} }`, 'f.js'), /does not export a plugin/)
  assert.throws(() => loadServerBundle(`module.exports = 5`, 'f.js'), /does not export a plugin/)
})

test('a plugin-shaped module.exports wins over a stray default export', () => {
  const plugin = loadServerBundle(`module.exports = { manifest: { id: 'x' }, setup: () => ({ handlers: {} }), default: { other: 1 } }`, 'f.js')
  assert.equal(plugin.manifest.id, 'x')
})

test("esbuild's ESM-to-CJS shape (__esModule + exports.default) loads", () => {
  const plugin = loadServerBundle(`Object.defineProperty(exports, '__esModule', { value: true }); exports.default = { manifest: { id: 'x' }, setup: () => ({ handlers: {} }) }`, 'f.js')
  assert.equal(plugin.manifest.id, 'x')
})

test('__filename and __dirname are given to the bundle', () => {
  const plugin = loadServerBundle(`module.exports = { manifest: { id: __filename, dir: __dirname }, setup(){ return { handlers: {} } } }`, 'trek-plugin:p/server.js')
  assert.equal(plugin.manifest.id, 'trek-plugin:p/server.js')
  assert.equal(plugin.manifest.dir, 'trek-plugin:p')
  assert.equal(loadServerBundle(`module.exports = { manifest: { dir: __dirname }, setup(){ return { handlers: {} } } }`, 'f.js').manifest.dir, '.')
})

test('require of a non-string is refused', () => {
  assert.throws(() => loadServerBundle(`require(5)`, 'f.js'), /Cannot require 5/)
})
