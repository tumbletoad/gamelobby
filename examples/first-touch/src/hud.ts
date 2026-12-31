import type { GameSession, Team } from 'gamelobby-sdk'
import { chalk, disc, font, ink, label, trace, type Pen } from './shapes'

/** Behind text, so it reads on any ground. */
export const panel = 'rgba(15, 18, 26, 0.86)'

/** Without teams, every player has a colour of their own. */
const colours = ['#ff6656', '#4d8dff', '#c07bff', '#2fd3c4']

export function playerColour({ match }: GameSession, id: string, teams: Team[] = []) {
  const index = match.players.findIndex(player => player.id === id)
  const side = match.players[index]?.team
  return teams.find(team => team.id === side)?.color ?? colours[Math.max(0, index) % colours.length]
}

/** A player's own shape, chosen in the lobby. */
export function marker(pen: Pen, shape: unknown, x: number, y: number, size: number, colour: string) {
  for (const [grow, paint] of [[5, ink], [0, colour]] as const) {
    const reach = size + grow
    if (shape === 'round') disc(pen, x, y, reach * 0.85, paint)
    else if (shape === 'diamond') trace(pen, [[x, y - reach], [x + reach, y], [x, y + reach], [x - reach, y]], paint)
    else trace(pen, [[x, y - reach], [x + reach, y + reach * 0.75], [x - reach, y + reach * 0.75]], paint)
  }
}

const keyNames: Record<string, string> = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift',
  ControlLeft: 'Left Ctrl', ControlRight: 'Right Ctrl', AltLeft: 'Left Alt', AltRight: 'Right Alt',
  Mouse0: 'Left mouse', Mouse1: 'Middle mouse', Mouse2: 'Right mouse', WheelUp: 'Wheel up', WheelDown: 'Wheel down'
}
/** A short name for the key a player chose in Preferences. */
export const keyName = (code: unknown) => keyNames[String(code)] ?? String(code).replace(/^(Key|Digit)/, '').replace(/^Numpad/, 'Num ')

/** The controls in one centred line, with the keys this player uses. */
export function controls(pen: Pen, { localSettings: { previous, next, pass } }: GameSession) {
  const y = 350, items = [{ keys: [previous, next], does: 'Choose' }, { keys: [pass], does: 'Pass, or tap a player' }]
  const size = 23
  const measure = (text: string, weight: number) => {
    pen.font = `${weight} ${size}px ${font}`
    return pen.measureText(text).width
  }
  const cap = (key: unknown) => Math.max(38, measure(keyName(key), 700) + 24)
  const width = items.reduce((sum, { keys, does }) => sum + keys.reduce<number>((all, key) => all + cap(key) + 6, 0) + measure(does, 600) + 6, 0) + (items.length - 1) * 40
  pen.beginPath()
  pen.roundRect(-width / 2 - 12, y - 23, width + 24, 46, 13)
  pen.fillStyle = panel
  pen.fill()
  let x = -width / 2
  for (const { keys, does } of items) {
    for (const key of keys) {
      pen.beginPath()
      pen.roundRect(x, y - 17, cap(key), 34, 8)
      pen.fillStyle = chalk
      pen.fill()
      label(pen, keyName(key), x + cap(key) / 2, y + 1, size, ink)
      x += cap(key) + 6
    }
    label(pen, does, x + 6, y + 1, size, chalk, { align: 'left', weight: 600 })
    x += measure(does, 600) + 6 + 40
  }
}
