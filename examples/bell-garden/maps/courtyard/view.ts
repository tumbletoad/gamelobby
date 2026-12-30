import type { MapView } from '../../src/core'
import { cream, font, marker } from '../../src/draw'

const colours = ['#c2410c', '#1d5fa8', '#24753a', '#8a3a9c']
/** Where each marker is drawn now, so it can glide to the score. */
const shown = new Map<string, number>()

const view: MapView = {
  colour: (session, id) => colours[session.match.players.findIndex(player => player.id === id) % colours.length],

  background(pen, { session, snapshot, layout, step, width, height }) {
    pen.fillStyle = '#eadfc6'
    pen.fillRect(-width / 2, -height / 2, width, height)
    pen.fillStyle = '#d9c9a3'
    pen.fillRect(-width / 2, 185, width, height)

    // An alcove in the wall for each bell.
    for (const [x, y] of layout) {
      pen.fillStyle = '#25352f'
      pen.beginPath()
      pen.arc(x, y, 94, Math.PI, 0)
      pen.lineTo(x + 94, y + 74)
      pen.lineTo(x - 94, y + 74)
      pen.fill()
      pen.fillStyle = '#b9a67e'
      pen.fillRect(x - 102, y + 74, 204, 9)
    }

    // One path per player, with a stone for every bell they need.
    const goal = session.match.mapSettings.goal as number
    const { players } = session.match
    players.forEach(({ id, name, settings }, row) => {
      const y = 265 + (row - (players.length - 1) / 2) * 50
      const place = (score: number) => -190 + score / goal * 620
      const score = snapshot.scores[id] ?? 0
      const from = shown.get(id) ?? 0
      const at = from + (score - from) * (1 - Math.exp(-step * 12))
      shown.set(id, at)

      pen.font = `${id === session.selfId ? 700 : 400} 24px ${font}`
      pen.textAlign = 'right'
      pen.textBaseline = 'middle'
      pen.fillStyle = '#2b2a22'
      pen.fillText(name, -225, y, 230)
      for (let stone = 0; stone <= goal; stone++) {
        pen.fillStyle = stone <= score ? '#5f5338' : '#b39f74'
        pen.fillRect(place(stone) - 7, y - 4, 14, 8)
      }
      marker(pen, settings.marker, place(at), y, 21, cream)
      marker(pen, settings.marker, place(at), y, 16, view.colour(session, id))
    })
  }
}
openGarden(view)
