// scripts/serverLabelsUi.test.mjs — Settings chips, the Needs labels field and its suggestions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { labelChips, suggestLabels, tagInputProblem, requirementsProblem } from '../src/renderer/src/v2/serverLabelsUi.ts'

test('labelChips: detected (muted) then custom (removable); a custom that repeats a detected one shows once, as custom', () => {
  assert.deepEqual(labelChips({ detected: ['macos', 'arm64'], custom: ['gpu', 'arm64'] }), [
    { text: 'macos', kind: 'detected' },
    { text: 'gpu', kind: 'custom' },
    { text: 'arm64', kind: 'custom' }
  ])
  assert.deepEqual(labelChips(undefined), [])
})

test('suggestLabels: every server label plus name>= forms for versioned ones, minus what is typed already, sorted', () => {
  const out = suggestLabels([{ detected: ['macos', 'xcode:27.2'], custom: ['gpu'] }, { detected: ['linux'], custom: [] }], ['gpu'])
  assert.deepEqual(out, ['linux', 'macos', 'xcode', 'xcode:27.2', 'xcode>=27.2'])
})

test('tagInputProblem and requirementsProblem explain bad input', () => {
  assert.equal(tagInputProblem('gpu', ['x']), null)
  assert.match(tagInputProblem('Not ok', []), /lowercase letters/)
  assert.match(tagInputProblem('x', ['x']), /already/)
  assert.equal(requirementsProblem(['macos', 'xcode>=27']), null)
  assert.match(requirementsProblem(['x>=']), /not a valid requirement/)
})
