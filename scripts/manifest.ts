import { readFileSync } from 'node:fs'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { accepts, statColumns, statLimit, type GameDefinition, type Setting } from '../sdk/catalog'

const schema = JSON.parse(readFileSync(new URL('../sdk/game.schema.json', import.meta.url), 'utf8'))
const validator = new Ajv2020().compile<GameDefinition>(schema)

function unique(label: string, ids: string[]) {
  if (new Set(ids).size !== ids.length) throw new Error(`Duplicate ${label}`)
}

function distinct(label: string, items: { id: string }[]) {
  unique(`${label} ID`, items.map(item => item.id))
  for (const { id } of items) {
    if (id in Object.prototype || id === 'prototype') throw new Error(`Reserved ${label} ID: ${id}`)
  }
}

function settings(fields: Setting[]) {
  distinct('setting', fields)
  for (const field of fields) {
    const { id } = field
    if (field.kind === 'choice') {
      unique(`choice value in ${field.id}`, field.options.map(o => o.value))
    }
    if (field.kind === 'number' && (field.max <= field.min || !accepts(field, field.max))) {
      throw new Error(`Invalid number range or step: ${field.id}`)
    }
    if (!accepts(field, field.default)) throw new Error(`Invalid default for ${id}`)
  }
}

function playerCount(field: Setting | undefined) {
  return field?.kind === 'number' && field.min >= 0 &&
    [field.min, field.max, field.step, field.default].every(Number.isInteger)
}

/** Structural checks are shared with manifest editors. Cross-field checks run at build time. */
export function validateGame(source: unknown): GameDefinition {
  if (!validator(source)) {
    const error = validator.errors![0]
    throw new Error(`game.json${error.instancePath} ${error.message}`)
  }
  distinct('game', [source])
  distinct('map', source.maps)
  for (const group of [source.settings, source.playerSettings, source.localSettings]) settings(group)
  unique('key binding', source.localSettings.filter(f => f.kind === 'key').map(f => f.default))
  for (const map of source.maps) {
    if (map.minPlayers > map.maxPlayers) throw new Error(`Invalid player count for ${map.id}`)
    const stats = statColumns(source, map)
    if (stats.length > statLimit) throw new Error(`Game and map share a limit of ${statLimit} stats for ${map.id}`)
    distinct('stat', stats)
    distinct('team', map.teams)
    if (map.teamScoreLabel && !map.teams.length) throw new Error(`teamScoreLabel requires a team on ${map.id}`)
    if (map.fill) {
      if (map.teams.length) throw new Error(`Map fill needs individual play on ${map.id}. Use teamBalance.fill for teams.`)
      if (!playerCount(source.settings.find(setting => setting.id === map.fill))) {
        throw new Error(`Map fill on ${map.id} must name a nonnegative integer game setting: ${map.fill}`)
      }
    }
    if (map.teamBalance) {
      if (map.teams.length < 2 || map.teams.length > map.maxPlayers) {
        throw new Error(`teamBalance needs at least two teams and a place for each on ${map.id}`)
      }
      const { fill } = map.teamBalance
      if (fill) {
        const field = source.settings.find(setting => setting.id === fill)
        if (!playerCount(field) && field?.kind !== 'toggle') {
          throw new Error(`teamBalance.fill on ${map.id} must name a toggle or nonnegative integer game setting: ${fill}`)
        }
      }
    }
    settings(map.settings)
  }
  return source
}
