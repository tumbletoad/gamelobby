import assert from 'node:assert/strict'
import { test } from 'node:test'
import { whereNow } from '../../web/ui/reading'

test('the keyboard returns to the same one of two controls that share a name', () => {
  // The buttons of the guide come before the headings that they lead to.
  const names = ['Contents', 'Moves', 'Sounds', 'Moves', 'Sounds']
  for (const index of [1, 2, 3, 4]) assert.equal(whereNow(names, { name: names[index]!, index }), index)
  assert.equal(whereNow(['Contents', 'New', 'Moves', 'New', 'Moves'], { name: 'Moves', index: 3 }), 2, 'the closest one after a change')
  assert.equal(whereNow(['Contents', 'Moves', 'Sounds', 'New', 'Moves', 'Sounds'], { name: 'Moves', index: 3 }), 4)
  assert.equal(whereNow(names, { name: 'Gone', index: 2 }), 2, 'without the name its place counts')
})
