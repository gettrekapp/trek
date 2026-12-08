// scripts/workflowBoard.test.mjs — the canvas's notes and frames (src/renderer/src/workflowBoard.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FRAME_HEAD, FRAME_PAD, NOTE_SIZE, FRAME_SIZE, addFrame, addNote, boardIdOf, frameAround, frameFlowId, frameMembers,
  moveCanvasItems, newBoardId, noteFlowId, removeBoardItems, resizeBoardItem, setBoardColor, setFrameLabel, setNoteText
} from '../src/renderer/src/workflowBoard.ts'

const step = (id, x, y) => ({ id, kind: 'logic.end', position: { x, y }, config: {} })
const g0 = () => ({ nodes: [step('a', 0, 0), step('b', 300, 0), step('far', 2000, 2000)], edges: [], notes: [], frames: [] })
const sizes = new Map([['a', { w: 220, h: 80 }], ['b', { w: 220, h: 80 }], ['far', { w: 220, h: 80 }]])

test('flow ids: steps keep theirs, board items are prefixed', () => {
  assert.equal(noteFlowId('n1'), 'note:n1')
  assert.equal(frameFlowId('f1'), 'frame:f1')
  assert.deepEqual(boardIdOf('note:n1'), { kind: 'note', id: 'n1' })
  assert.deepEqual(boardIdOf('frame:f1'), { kind: 'frame', id: 'f1' })
  assert.equal(boardIdOf('a'), null)
})

test('newBoardId: the first free n<k> / f<k> across both lists', () => {
  const g = { ...g0(), notes: [{ id: 'n1' }], frames: [{ id: 'n2' }] }
  assert.equal(newBoardId(g, 'n'), 'n3')
  assert.equal(newBoardId(g, 'f'), 'f1')
})

test('addNote: centred on the spot, yellow, empty, rounded', () => {
  const { graph, id } = addNote(g0(), { x: 100.4, y: 50.6 })
  assert.equal(id, 'n1')
  assert.deepEqual(graph.notes, [{ id: 'n1', position: { x: 100 - NOTE_SIZE.w / 2, y: 51 - NOTE_SIZE.h / 2 }, size: NOTE_SIZE, text: '', color: 'yellow' }])
  assert.equal(graph.nodes.length, 3)
})

test('addNote / addFrame: null at the limit', () => {
  const full = { ...g0(), notes: Array.from({ length: 50 }, (_, i) => ({ id: `n${i}` })) }
  assert.equal(addNote(full, { x: 0, y: 0 }), null)
})

test('frameAround: the selection box plus padding and a head', () => {
  assert.deepEqual(frameAround(g0(), ['a', 'b'], sizes), {
    position: { x: -FRAME_PAD, y: -FRAME_PAD - FRAME_HEAD },
    size: { w: 520 + 2 * FRAME_PAD, h: 80 + 2 * FRAME_PAD + FRAME_HEAD }
  })
  assert.equal(frameAround(g0(), ['a'], sizes), null)
})

test('addFrame: around two or more steps, otherwise FRAME_SIZE centred on the spot', () => {
  const around = addFrame(g0(), { x: 0, y: 0 }, ['a', 'b'], sizes)
  assert.deepEqual(around.graph.frames[0], { id: 'f1', ...frameAround(g0(), ['a', 'b'], sizes), label: '', color: 'grey' })
  const plain = addFrame(g0(), { x: 0, y: 0 }, ['a'], sizes)
  assert.deepEqual([plain.graph.frames[0].position, plain.graph.frames[0].size], [{ x: -FRAME_SIZE.w / 2, y: -FRAME_SIZE.h / 2 }, FRAME_SIZE])
})

test('frameMembers: steps, notes and smaller frames fully inside, never itself', () => {
  const g = addFrame(g0(), { x: 0, y: 0 }, ['a', 'b'], sizes).graph
  const withNote = { ...g, notes: [{ id: 'n1', position: { x: 10, y: 10 }, size: { w: 100, h: 50 }, text: '', color: 'yellow' }, { id: 'n2', position: { x: 500, y: 0 }, size: { w: 200, h: 120 }, text: '', color: 'yellow' }] }
  assert.deepEqual(frameMembers(withNote, 'f1', sizes).sort(), ['a', 'b', 'note:n1'])
})

test('moveCanvasItems: routes steps, notes and frames by flow id; rounds', () => {
  const g = { ...g0(), notes: [{ id: 'n1', position: { x: 0, y: 0 }, size: NOTE_SIZE, text: '', color: 'yellow' }], frames: [{ id: 'f1', position: { x: 0, y: 0 }, size: FRAME_SIZE, label: '', color: 'grey' }] }
  const next = moveCanvasItems(g, new Map([['a', { x: 5.2, y: 6 }], ['note:n1', { x: 7, y: 8 }], ['frame:f1', { x: 9, y: 10.7 }]]))
  assert.deepEqual([next.nodes[0].position, next.notes[0].position, next.frames[0].position], [{ x: 5, y: 6 }, { x: 7, y: 8 }, { x: 9, y: 11 }])
  assert.equal(next.nodes[1], g.nodes[1])
})

test('resize, recolor, retext, relabel, remove', () => {
  let g = addNote(g0(), { x: 0, y: 0 }).graph
  g = addFrame(g, { x: 0, y: 0 }, [], sizes).graph
  g = resizeBoardItem(g, 'note:n1', { x: 1, y: 2, w: 10, h: 5000 })
  assert.deepEqual([g.notes[0].position, g.notes[0].size], [{ x: 1, y: 2 }, { w: 80, h: 4000 }])
  g = setBoardColor(g, 'frame:f1', 'blue')
  assert.equal(g.frames[0].color, 'blue')
  g = setNoteText(g, 'n1', 'x'.repeat(2100))
  assert.equal(g.notes[0].text.length, 2000)
  g = setFrameLabel(g, 'f1', 'Review loop')
  assert.equal(g.frames[0].label, 'Review loop')
  g = removeBoardItems(g, ['note:n1', 'a'])
  assert.deepEqual([g.notes, g.frames.length, g.nodes.length], [[], 1, 3])
})
