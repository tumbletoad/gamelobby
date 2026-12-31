import { readFileSync } from 'node:fs'
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js'
import { accepts, statColumns, statLimit, type GameDefinition, type Setting } from '../sdk/catalog'

const schema = JSON.parse(readFileSync(new URL('../sdk/game.schema.json', import.meta.url), 'utf8'))
// Select the oneOf branch by kind so a malformed choice never gets a toggle's
// error. Keep this Ajv hint out of the portable schema used by other editors.
const shared = schema.$defs.settings.items
const local = schema.properties.localSettings.items
local.oneOf = local.oneOf.flatMap((rule: { $ref?: string }) =>
  rule.$ref === '#/$defs/settings/items' ? shared.oneOf : rule)
for (const item of [shared, local]) {
  item.type = 'object'
  item.discriminator = { propertyName: 'kind' }
}
const validator = new Ajv2020({ discriminator: true }).compile<GameDefinition>(schema)

export class ManifestError extends Error {
  readonly pointer: string
  constructor(pointer: string, detail: string) {
    super(`game.json${pointer} ${detail}`)
    this.pointer = pointer
  }
}

function structuralError({ instancePath, keyword, params, message }: ErrorObject) {
  if (keyword === 'discriminator') {
    const item = instancePath.startsWith('/localSettings/') ? local : shared
    const kinds = item.oneOf.map((rule: { properties: { kind: { const: string } } }) => rule.properties.kind.const)
    return new ManifestError(instancePath + '/kind', 'must be one of ' + kinds.join(', '))
  }
  if (keyword === 'additionalProperties') {
    const name: string = params.additionalProperty
    const hint = name.length > 96 ? name.slice(0, 96) + '…' : name
    return new ManifestError(instancePath, 'has unknown property ' + JSON.stringify(hint))
  }
  return new ManifestError(instancePath, message ?? 'does not match the schema')
}

function unique(seen: Set<string>, value: string, label: string, path: string) {
  if (seen.has(value)) throw new ManifestError(path, `Duplicate ${label}: ${JSON.stringify(value)}`)
  seen.add(value)
}

function checkId(label: string, id: string, path: string) {
  if (id in Object.prototype || id === 'prototype') throw new ManifestError(path, `Reserved ${label} ID: ${id}`)
}

function distinct(label: string, items: { id: string }[], path: string, existing?: Set<string>) {
  const ids = new Set(existing)
  for (const [i, { id }] of items.entries()) {
    const pointer = `${path}/${i}/id`
    checkId(label, id, pointer)
    unique(ids, id, label + ' ID', pointer)
  }
  return ids
}

function settings(fields: Setting[], path: string) {
  distinct('setting', fields, path)
  const keys = new Set<string>()
  for (const [i, field] of fields.entries()) {
    const pointer = `${path}/${i}`
    const { id } = field
    if (field.kind === 'choice') {
      const values = new Set<string>()
      for (const [j, { value }] of field.options.entries()) {
        unique(values, value, 'choice value in ' + id, `${pointer}/options/${j}/value`)
      }
    }
    if (field.kind === 'number' && (field.max <= field.min || !accepts(field, field.max))) {
      throw new ManifestError(pointer, `Invalid number range or step: ${id}`)
    }
    if (!accepts(field, field.default)) {
      throw new ManifestError(pointer + '/default', 'Invalid default for ' + id)
    }
    if (field.kind === 'key') unique(keys, field.default, 'key binding', pointer + '/default')
  }
}

function playerCount(field: Setting | undefined) {
  return field?.kind === 'number' && field.min >= 0 &&
    [field.min, field.max, field.step, field.default].every(Number.isInteger)
}

/** Structural checks are shared with manifest editors. Cross-field checks run at build time. */
export function validateGame(source: unknown): GameDefinition {
  if (!validator(source)) throw structuralError(validator.errors![0])
  checkId('game', source.id, '/id')
  distinct('map', source.maps, '/maps')
  for (const group of ['settings', 'playerSettings', 'localSettings'] as const) {
    settings(source[group], '/' + group)
  }
  const gameStats = distinct('stat', source.stats ?? [], '/stats')
  for (const [i, map] of source.maps.entries()) {
    const path = '/maps/' + i
    if (map.minPlayers > map.maxPlayers) throw new ManifestError(path, `Invalid player count for ${map.id}`)
    if (statColumns(source, map).length > statLimit) {
      throw new ManifestError(path, `Game and map share a limit of ${statLimit} stats for ${map.id}`)
    }
    distinct('stat', map.stats ?? [], path + '/stats', gameStats)
    distinct('team', map.teams, path + '/teams')
    if (map.teamScoreLabel && !map.teams.length) {
      throw new ManifestError(path + '/teamScoreLabel', `teamScoreLabel requires a team on ${map.id}`)
    }
    if (map.fill) {
      if (map.teams.length) {
        throw new ManifestError(path + '/fill', `Map fill needs individual play on ${map.id}. Use teamBalance.fill for teams.`)
      }
      if (!playerCount(source.settings.find(setting => setting.id === map.fill))) {
        throw new ManifestError(path + '/fill', `Map fill on ${map.id} must name a nonnegative integer game setting: ${map.fill}`)
      }
    }
    if (map.teamBalance) {
      if (map.teams.length < 2 || map.teams.length > map.maxPlayers) {
        throw new ManifestError(path + '/teamBalance', `teamBalance needs at least two teams and a place for each on ${map.id}`)
      }
      const { fill } = map.teamBalance
      if (fill) {
        const field = source.settings.find(setting => setting.id === fill)
        if (!playerCount(field) && field?.kind !== 'toggle') {
          throw new ManifestError(path + '/teamBalance/fill',
            `teamBalance.fill on ${map.id} must name a toggle or nonnegative integer game setting: ${fill}`)
        }
      }
    }
    settings(map.settings, path + '/settings')
  }
  return source
}
