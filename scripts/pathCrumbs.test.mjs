// scripts/pathCrumbs.test.mjs — the Add repository folder browser's breadcrumbs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pathCrumbs } from '../src/shared/pathCrumbs.ts'

const labels = (path) => pathCrumbs(path).map((c) => c.label)
const paths = (path) => pathCrumbs(path).map((c) => c.path)

test('a POSIX path: the root, then each folder', () => {
  assert.deepEqual(labels('/home/dev/repos'), ['/', 'home', 'dev', 'repos'])
  assert.deepEqual(paths('/home/dev/repos/'), ['/', '/home', '/home/dev', '/home/dev/repos'])
  assert.deepEqual(pathCrumbs('/'), [{ label: '/', path: '/' }])
})

test('a POSIX name may hold a backslash', () => {
  assert.deepEqual(labels('/srv/a\\b'), ['/', 'srv', 'a\\b'])
})

test('a Windows path: the drive, then each folder, either slash', () => {
  assert.deepEqual(labels('C:\\Users\\dev'), ['C:\\', 'Users', 'dev'])
  assert.deepEqual(paths('C:\\Users\\dev'), ['C:\\', 'C:\\Users', 'C:\\Users\\dev'])
  assert.deepEqual(paths('D:/code/app'), ['D:/', 'D:/code', 'D:/code/app'])
  assert.deepEqual(pathCrumbs('C:\\'), [{ label: 'C:\\', path: 'C:\\' }])
})

test('a UNC path: the share is the root', () => {
  assert.deepEqual(paths('\\\\srv\\share\\a'), ['\\\\srv\\share\\', '\\\\srv\\share\\a'])
})
