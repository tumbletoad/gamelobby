import { readFileSync } from 'node:fs'
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js'
import { accepts, statColumns, statLimit, type GameDefinition, type GuideSection, type ModeDefinition, type Setting } from '../sdk/catalog'

const schema = JSON.parse(readFileSync(new URL('../sdk/game.schema.json', import.meta.url), 'utf8'))
// Select the oneOf branch by kind so a malformed choice never gets a toggle's
// error. Keep this Ajv hint out of the portable schema used by other editors.
const valueSetting = schema.$defs.valueSetting
const local = schema.properties.localSettings.items
local.oneOf = local.oneOf.flatMap((rule: { $ref?: string }) =>
  rule.$ref === '#/$defs/valueSetting' ? valueSetting.oneOf : rule)
for (const item of [valueSetting, local]) {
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
    const item = instancePath.startsWith('/localSettings/') ? local : valueSetting
    const kinds = item.oneOf.map((rule: { properties: { kind: { const: string } } }) => rule.properties.kind.const)
    return new ManifestError(instancePath + '/kind', 'must be one of ' + kinds.join(', '))
  }
  if (keyword === 'false schema' && instancePath.endsWith('/shared')) {
    return new ManifestError(instancePath, 'belongs to a local setting')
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
  const purposes = new Set<string>()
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
    if (field.kind !== 'choice' && field.shared) {
      unique(purposes, field.shared, 'shared setting', pointer + '/shared')
    }
  }
}

function playerCount(field: Setting | undefined) {
  return field?.kind === 'number' && field.min >= 0 &&
    [field.min, field.max, field.step, field.default].every(Number.isInteger)
}

function checkMinutes(minutes: [number, number] | undefined, path: string) {
  if (minutes && minutes[0] > minutes[1]) throw new ManifestError(path + '/minutes', 'must run from the shorter round to the longer one')
}

function checkGuide(source: GameDefinition, guide: GuideSection[] | undefined, path: string) {
  for (const [i, { entries }] of (guide ?? []).entries()) {
    for (const [j, { uses }] of (entries ?? []).entries()) {
      for (const [k, { key }] of (uses ?? []).entries()) {
        if (!source.localSettings.some(field => field.kind === 'key' && field.id === key)) {
          throw new ManifestError(`${path}/guide/${i}/entries/${j}/uses/${k}/key`, 'must name a local key setting: ' + key)
        }
      }
    }
  }
}

function validateRules(source: GameDefinition, gameStats: Set<string>, rules: ModeDefinition,
                       maxPlayers: number, path: string) {
  if (statColumns(source, rules).length > statLimit) {
    throw new ManifestError(path, `Game and map share a limit of ${statLimit} stats for ${rules.id}`)
  }
  distinct('stat', rules.stats ?? [], path + '/stats', gameStats)
  distinct('team', rules.teams, path + '/teams')
  if (rules.teamScoreLabel && !rules.teams.length) {
    throw new ManifestError(path + '/teamScoreLabel', `teamScoreLabel requires a team on ${rules.id}`)
  }
  if (rules.fill) {
    if (rules.teams.length) {
      throw new ManifestError(path + '/fill', `Map fill needs individual play on ${rules.id}. Use teamBalance.fill for teams.`)
    }
    if (!playerCount(source.settings.find(setting => setting.id === rules.fill))) {
      throw new ManifestError(path + '/fill', `Map fill on ${rules.id} must name a nonnegative integer game setting: ${rules.fill}`)
    }
  }
  if (rules.teamBalance) {
    if (rules.teams.length < 2 || rules.teams.length > maxPlayers) {
      throw new ManifestError(path + '/teamBalance', `teamBalance needs at least two teams and a place for each on ${rules.id}`)
    }
    const { fill } = rules.teamBalance
    if (fill) {
      const field = source.settings.find(setting => setting.id === fill)
      if (!playerCount(field) && field?.kind !== 'toggle') {
        throw new ManifestError(path + '/teamBalance/fill',
          `teamBalance.fill on ${rules.id} must name a toggle or nonnegative integer game setting: ${fill}`)
      }
    }
  }
  checkMinutes(rules.minutes, path)
  settings(rules.settings, path + '/settings')
}

/** Structural checks are shared with manifest editors. Cross-field checks run at build time. */
export function validateGame(source: unknown): GameDefinition {
  if (!validator(source)) throw structuralError(validator.errors![0])
  checkId('game', source.id, '/id')
  checkMinutes(source.minutes, '')
  // The schema knows the shape of a date, but not how long a month is.
  if (source.released && new Date(source.released).toISOString().slice(0, 10) !== source.released) {
    throw new ManifestError('/released', 'must be a day that exists')
  }
  checkGuide(source, source.guide, '')
  distinct('map', source.maps, '/maps')
  for (const group of ['settings', 'playerSettings', 'localSettings'] as const) {
    settings(source[group], '/' + group)
  }
  const gameStats = distinct('stat', source.stats ?? [], '/stats')
  for (const [i, map] of source.maps.entries()) {
    const path = '/maps/' + i
    if (map.minPlayers > map.maxPlayers) throw new ManifestError(path, `Invalid player count for ${map.id}`)
    checkGuide(source, map.guide, path)
    if (map.practice && map.minPlayers > 1) throw new ManifestError(path + '/minPlayers', 'must be 1 for practice')
    validateRules(source, gameStats, map, map.maxPlayers, path)
    if (map.modes) {
      distinct('mode', map.modes, path + '/modes')
      for (const [j, mode] of map.modes.entries()) {
        validateRules(source, gameStats, mode, map.maxPlayers, path + '/modes/' + j)
      }
    }
  }
  return source
}
