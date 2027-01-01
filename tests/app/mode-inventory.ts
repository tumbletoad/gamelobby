import assert from 'node:assert/strict'
import type { Page, Request } from 'playwright-core'
import type { Catalog } from '../../sdk/catalog'
import { fileURL, playURL, type LaunchFiles } from '../../shared/package'
import type { Room } from '../../shared/protocol'
import { noticeReader } from '../../web/network/validate'

/** One party window. A late reply and a new read of the same URL are different requests. */
export function watchInventory(page: Page, catalog: Catalog) {
  const list = (game: string) => new URL(playURL(game, 'relay') + 'package.json', page.url()).href
  const dash = list('dash'), loop = list('loop')
  const lists = new Map<Request, { game: string, start?: string, reply?: string }>()
  const files: string[] = [], problems: string[] = []
  let room: Room | undefined, self = ''
  page.on('websocket', socket => {
    const read = noticeReader(catalog)
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      const event = read(payload)
      if (!event || event.type === 'error') problems.push('invalid or refused update')
      if (event?.type === 'state') {
        room = event.room
        self = event.selfId
      }
    })
  })
  page.on('request', request => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/files/')) {
      if (room?.phase !== 'loading' || room.gameId !== 'loop') problems.push('file outside Loop loading')
      files.push(pathname)
    }
    if (request.url() === dash || request.url() === loop) {
      lists.set(request, { game: request.url() === dash ? 'Dash' : 'Loop', start: room?.phase })
    }
  })
  page.on('response', response => {
    const row = lists.get(response.request())
    if (row) row.reply = response.status() === 200 ? room?.phase : 'failed'
  })
  return {
    dash, loop, files, lists,
    async completed(request: Request, game: 'Dash' | 'Loop', reply: 'lobby' | 'playing') {
      const response = await request.response()
      assert.ok(response && response.ok())
      assert.equal(await response.finished(), null)
      assert.deepEqual(lists.get(request), { game, start: 'lobby', reply })
    },
    selected() {
      assert.equal(room?.gameId, 'loop')
      assert.equal(room?.mapId, 'relay')
      assert.equal(room?.modeId, 'pairs')
      assert.equal(room?.phase, 'lobby')
    },
    playing() {
      assert.ok(room?.phase === 'playing' && room.match?.gameId === 'loop' && room.match.mapId === 'relay')
      assert.equal(room.match.modeId, 'pairs')
      return { team: room.match.players.find(p => p.id === self)!.team, scores: room.teamScores }
    },
    async verify() {
      const launch = [...lists].find(([, row]) => row.game === 'Loop' && row.start === 'loading' && row.reply === 'loading')
      assert.ok(launch, 'fresh Loop list inside loading')
      const response = await launch[0].response()
      assert.ok(response)
      const { core, map }: LaunchFiles = await response.json()
      const expected = new Set([...core, ...map].filter(f => f.bytes).map(f => fileURL(f.digest)))
      assert.ok(expected.size && files.length === expected.size)
      assert.deepEqual(new Set(files), expected)
      assert.deepEqual(problems, [])
    },
  }
}

/** At 992 px the two initials and both scores are painted. Full names are for screen readers. */
export async function teamBar(page: Page, points: number[]) {
  const report = page.locator('.matchbar .report')
  await page.waitForFunction(expected => [...document.querySelectorAll('.matchbar .tally b')]
    .map(node => node.textContent).join(',') === expected, points.join(','))
  assert.deepEqual(await report.locator('.initial[aria-hidden="true"]').allTextContents(), ['R', 'B'])
  assert.deepEqual(await report.locator('.full').allTextContents(), ['Red', 'Blue'])
  const names = await report.ariaSnapshot()
  assert.ok(names.includes('Red') && names.includes('Blue'))
  const clipped = await report.locator('.tally .initial, .tally b').evaluateAll(nodes => nodes.flatMap(node => {
    const rect = node.getBoundingClientRect(), parent = node.closest('.tally')!.getBoundingClientRect()
    const { left, top, right, bottom, width, height } = rect
    return width && height && node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      left >= Math.max(0, parent.left) - 1 && right <= Math.min(innerWidth, parent.right) + 1 &&
      top >= Math.max(0, parent.top) - 1 && bottom <= Math.min(innerHeight, parent.bottom) + 1 &&
      node.contains(document.elementFromPoint(left + width / 2, top + height / 2)) ? [] : [node.textContent]
  }))
  assert.deepEqual(clipped, [], 'each initial and score fits in its tally')
}
