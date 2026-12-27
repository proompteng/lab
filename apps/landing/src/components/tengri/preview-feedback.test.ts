import { expect, test } from 'bun:test'
import { commentContext, markedArea, readPick, splitPreviewComment } from './preview-feedback'

test('keeps invalid geometry, unexpected app markup and URL secrets out of feedback', () => {
  expect(
    readPick({
      selector: 'input[value]',
      rect: [0, 0, 1, Infinity],
      label: '[link](https://example.com)',
      scroll: ['x', 1],
    }),
  ).toEqual({})
  expect(readPick({ label: '<script>alert(1)</script>', selector: 'x'.repeat(900), scroll: [0, 9e50] })).toEqual({})
  const pick = readPick({
    label: 'Cottage roof (day)',
    selector: 'canvas:nth-of-type(1)',
    rect: [10, 10, 580, 410],
    scroll: [0, 47],
  })
  const app = { port: 5173, path: '/world?token=a', fragment: '#private' }
  const context = commentContext({ app, point: { x: 122, y: 127 }, width: 618, height: 708, pick })
  expect(context).toContain('localhost:5173/world · 618 × 708')
  expect(context).toContain('Point (122, 127)')
  expect(context).toContain('Page scroll (0, 47)')
  expect(context).not.toMatch(/token|private/)
  expect(splitPreviewComment('Make it blue.\n\n' + context)).toEqual({
    message: 'Make it blue.',
    details: context,
    name: 'Cottage roof (day)',
    width: '618',
  })
  expect(splitPreviewComment('My own text\n\nPreview on localhost:5173')).toBeUndefined()
})
test('supports dragging in either direction without turning small movements into regions', () => {
  expect(markedArea({ x: 80, y: 70 }, { x: 70, y: 20 })).toEqual({ x: 70, y: 20, width: 10, height: 50 })
  expect(markedArea({ x: 70, y: 20 }, { x: 80, y: 70 })).toEqual({ x: 70, y: 20, width: 10, height: 50 })
  expect(markedArea({ x: 80, y: 70 }, { x: 81, y: 72 })).toBeUndefined()
})
