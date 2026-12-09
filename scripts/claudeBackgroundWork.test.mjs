// scripts/claudeBackgroundWork.test.mjs — Claude Code's background-work markers (screens captured from Claude Code 2.1.340)
import test from 'node:test'
import assert from 'node:assert/strict'
import { claudeBackgroundWork } from '../plugins/claude/shared/claude.ts'

const turnEndedWithShell = [
  '⏺ The command is running in the background; I\'ll reply when it finishes.',
  '✻ Baked for 2s · done 8:49 AM · 1 shell still running',
  '────────────────────',
  '❯ ',
  '────────────────────',
  '  ⏵⏵ auto mode on · 1 shell · ← 1 agent · ↓ to manage'
].join('\n')

const turnEnded = [
  '⏺ OK',
  '✻ Cooked for 0s · done 8:49 AM',
  '────────────────────',
  '❯ ',
  '────────────────────',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent'
].join('\n')

test('a turn that ended with a shell still running in the background is background work', () => {
  assert.equal(claudeBackgroundWork(turnEndedWithShell), true)
  // Either marker alone: the turn line, or the footer's shell count (the turn line scrolled away)
  assert.equal(claudeBackgroundWork('✻ Baked for 2s · done 8:49 AM · 2 shells still running'), true)
  assert.equal(claudeBackgroundWork('  ⏵⏵ auto mode on · 1 shell · ← 1 agent · ↓ to manage'), true)
  assert.equal(claudeBackgroundWork('  3 shells · ↓ to manage'), true)
})

test('a plain turn end is not background work, nor the footer\'s agent count, nor the words in the transcript', () => {
  assert.equal(claudeBackgroundWork(turnEnded), false)
  assert.equal(claudeBackgroundWork('  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent'), false)
  assert.equal(claudeBackgroundWork('⏺ The server is still running on port 3000; I opened 1 shell for it.'), false)
  assert.equal(claudeBackgroundWork(''), false)
})
