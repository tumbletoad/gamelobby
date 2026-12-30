import type { Team } from 'gamelobby-sdk'
import type { MapView } from '../../src/core'
import { disc, font, gold } from '../../src/draw'

// Supplied by build.mjs from this map's entry in game.json.
declare const MAP_TEAMS: Team[]

const view: MapView = {
  colour: (session, id) => teamOf(session.match.players.find(player => player.id === id)?.team).color,

  background(pen, { session, layout, secondsLeft, width, height }) {
    pen.fillStyle = '#171528'
    pen.fillRect(-width / 2, -height / 2, width, height)

    // The order in which Next moves around the ring.
    pen.strokeStyle = '#37335a'
    pen.lineWidth = 4
    pen.beginPath()
    for (const [x, y] of layout) pen.lineTo(x, y)
    pen.closePath()
    pen.stroke()
    for (const [x, y] of layout) disc(pen, x, y, 94, '#221f3a')

    // The clock. The sun slides behind the moon and is covered when time runs out.
    const share = secondsLeft / (session.match.mapSettings.seconds as number)
    disc(pen, share * 95, 0, 100, gold)
    disc(pen, 0, 0, 93, '#100e1d')
    pen.textAlign = 'center'
    pen.textBaseline = 'middle'
    pen.fillStyle = '#ffffff'
    pen.font = `700 76px ${font}`
    pen.fillText(String(Math.ceil(secondsLeft)), 0, -12)
    const me = session.match.players.find(player => player.id === session.selfId)
    const team = teamOf(me?.team)
    pen.fillStyle = team.color
    pen.font = `600 28px ${font}`
    pen.fillText(team.name, 0, 44)
  }
}
const teamOf = (id: string | null | undefined) => MAP_TEAMS.find(team => team.id === id) ?? MAP_TEAMS[0]
openGarden(view)
