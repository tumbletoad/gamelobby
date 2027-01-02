import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attend, close, fitLayout, follow, least, move, noDocuments, open, placeIn, shares, show, shownIn, usualShare, type Doc, type Documents } from '../../web/documents'

const game = (id: string): Doc => ({ kind: 'game', id }), guide = (id: string, map?: string): Doc => ({ kind: 'guide', id, map })
const opened = (...docs: Doc[]) => docs.reduce(open, noDocuments)
const row = ({ tabs }: Documents) => tabs.map(({ kind, id, map }) => [kind, id, map].filter(Boolean).join(' ')).join(', ')
const party = (gameId: string, mapId: string) => ({ gameId, mapId })

test('a document has one tab, and a new one comes beside the tab in view', () => {
  const three = opened(game('arena'), game('circuit'), game('cairn'))
  assert.equal(row(three), 'game arena, game circuit, game cairn')
  const beside = open(show(three, 'game/arena'), guide('arena'))
  assert.equal(row(beside), 'game arena, guide arena, game circuit, game cairn', 'a guide is another document than its game')
  const again = open({ ...beside, open: false }, game('cairn'))
  assert.deepEqual([row(again), again.shown, again.open], [row(beside), 'game/cairn', true])
  assert.equal(shownIn(again)?.id, 'cairn')
  assert.equal(show(again, 'game/gone'), again)
})

test('a guide that opens on something else starts again, and the same one goes on', () => {
  const whole = opened(guide('arena')), same = open(whole, guide('arena')), other = open(whole, guide('arena', 'sluice'))
  assert.equal(same.tabs[0]!.opened, 0)
  assert.deepEqual([row(other), other.tabs[0]!.opened], ['guide arena sluice', 1])
})

test('the page of a game goes on from the map it was found by, and stays the same page', () => {
  const found = { ...game('arena'), map: 'sluice' }, other = open(opened(game('arena')), found)
  assert.deepEqual([other.tabs.length, other.tabs[0]!.map, other.tabs[0]!.opened], [1, 'sluice', 0])
  assert.equal(open(other, game('arena')).tabs[0]!.map, undefined, 'opened again without a search')
})

test('closing shows the neighbour, and the last one closes everything', () => {
  const three = opened(game('a'), game('b'), game('c'))
  assert.equal(close(show(three, 'game/b'), 'game/b').shown, 'game/c')
  assert.equal(close(three, 'game/c').shown, 'game/b', 'at the end the one before it')
  assert.equal(close(three, 'game/a').shown, 'game/c', 'another tab leaves the view alone')
  assert.deepEqual(close(opened(game('a')), 'game/a'), { ...noDocuments, asked: 1 })
  assert.equal(close(three, 'game/gone'), three)
})

test('a tab moves within the row and stays in view', () => {
  const three = opened(game('a'), game('b'), game('c'))
  assert.equal(row(move(three, 'game/c', 0)), 'game c, game a, game b')
  assert.equal(row(move(three, 'game/a', 1)), 'game b, game a, game c')
  assert.equal(move(three, 'game/a', 9).tabs[2]!.id, 'a')
  assert.equal(move(three, 'game/a', -1), three)
  assert.equal(move(three, 'game/c', 0).shown, 'game/c')
})

test('the guide of the party follows its choice and leaves the other tabs alone', () => {
  const tabs = opened(game('arena'), guide('arena', 'sluice'), guide('echo'))
  const next = follow(tabs, party('arena', 'sluice'), party('arena', 'heliostat'))
  assert.equal(row(next), 'game arena, guide arena heliostat, guide echo')
  assert.equal(next.tabs[1]!.opened, 0, 'the reader goes on')
  const other = follow(show(tabs, 'guide/arena'), party('arena', 'sluice'), party('signal', 'relay'))
  assert.deepEqual([row(other), other.shown], ['game arena, guide signal relay, guide echo', 'guide/signal'])
  const merged = follow(show(tabs, 'guide/arena'), party('arena', 'sluice'), party('echo', 'double'))
  assert.deepEqual([row(merged), merged.shown], ['game arena, guide echo double', 'guide/echo'], 'never two guides of one game')
  const reading = opened(guide('echo'))
  assert.equal(follow(reading, party('arena', 'sluice'), party('signal', 'relay')), reading, 'what the player opened alone stays')
  assert.equal(follow(noDocuments, null, party('arena', 'sluice')), noDocuments)
})

test('back in the party its own guide shows', () => {
  const tabs = opened(guide('arena'), guide('echo')), back = attend(tabs, party('arena', 'sluice'))
  assert.deepEqual([row(back), back.shown, back.tabs[0]!.opened], ['guide arena sluice, guide echo', 'guide/arena', 0])
  assert.equal(row(attend(opened(guide('echo')), party('arena', 'sluice'))), 'guide echo, guide arena sluice')
})

test('the window decides which places there are', () => {
  const [wide, narrow, phone, low] = [{ width: 80, height: 50 }, { width: 60, height: 50 }, { width: 24, height: 52 }, { width: 80, height: 20 }]
  for (const place of ['window', 'page', 'side'] as const) {
    assert.equal(placeIn(place, wide), place)
    assert.equal(placeIn(place, narrow), place === 'side' ? 'page' : place)
    for (const small of [phone, low]) assert.equal(placeIn(place, small), 'whole')
  }
})

test('the panel and the page both keep enough room', () => {
  const edge = { width: least.rail + least.panel + least.page, height: 50 }
  assert.equal(placeIn('side', edge), 'side')
  const tight = shares(edge, 0.9)
  assert.ok(Math.abs(tight.least - tight.most) < 1e-9 && Math.abs(tight.share - tight.least) < 1e-9, 'one width is left')
  const wide = shares({ width: 178, height: 72 }), room = 178 - least.rail
  assert.equal(wide.share, usualShare)
  assert.ok(wide.least * room >= least.panel - 1e-9 && (1 - wide.most) * room >= least.page - 1e-9)
  assert.equal(shares({ width: 178, height: 72 }, 0.01).share, wide.least)
  assert.equal(shares({ width: 178, height: 72 }, 0.99).share, wide.most)
})

test('only a place and a width that make sense come back from storage', () => {
  assert.deepEqual(fitLayout({ place: 'side', share: 0.55, more: true }), { place: 'side', share: 0.55 })
  assert.deepEqual(fitLayout({ place: 'popup', share: 0.3 }), { share: 0.3 })
  for (const share of [0, 1, -1, 7, NaN, Infinity, '0.4', null]) assert.deepEqual(fitLayout({ place: 'page', share }), { place: 'page' })
  for (const value of [undefined, null, 'side', 4, [], {}, { place: 2 }]) assert.equal(fitLayout(value), undefined)
})
