// The app's side of an account, against the real service without a network in between.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mock, test } from 'node:test'
import { createAccounts } from '../../relay/accounts/service'
import type { Catalog, Game, Setting } from '../../sdk/index'
import { settingsReply, settingsRequest, type SettingsReply, type SettingsRequest } from '../../shared/accounts'
import { createAccount, type AccountView, type Client } from '../../web/account'
import type { Session } from '../../web/network/accounts'
import type { Profile } from '../../web/profile'
import { portable } from '../../shared/sync'
import { here, itemsOf, same, there, type Side } from '../../web/synced'
import { catalog } from './fixtures'

const color: Setting = { id: 'color', label: 'Armour colour', kind: 'choice', default: 'amber', options: [{ value: 'amber', label: 'Amber' }, { value: 'sky', label: 'Sky' }] }
const motion: Setting = { id: 'motion', label: 'Tool sway and bob', kind: 'toggle', default: true }
const arena: Game = { ...catalog.games[0]!, playerSettings: [color], localSettings: [...catalog.games[0]!.localSettings, motion] }
const games: Catalog['games'] = [arena, { ...arena, id: 'orbit', name: 'Orbit' }]
/** A later version of the same games. Only that one knows mint. */
const newer = games.map(game => ({ ...game, playerSettings: [{ ...color, options: [...color.options, { value: 'mint', label: 'Mint' }] }] }))
const address = 'player@example.test', other = 'other@example.test'
const minute = 60_000
/** Lets everything that waits for an answer go on. */
const rest = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

type Call = 'request' | 'verify' | 'read' | 'update' | 'erase' | 'status' | 'revoke'

function world(t: { after(run: () => void): void }, file?: { path: string; key: Uint8Array }) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  let elapsed = 0
  const codes: string[] = []
  const start = (known: Catalog['games'], file?: { path: string; key: Uint8Array }) =>
    createAccounts({ clock: () => elapsed, deliver: async ({ code }) => { codes.push(code) }, sync: portable(known), file })
  let service = start(newer, file)
  t.after(() => { service.close(); mock.timers.reset() })
  /** Another version of the service takes over the same file. Every sign-in is over. */
  const replace = (known: Catalog['games']) => { service.close(); service = start(known, file) }
  const pass = async (ms: number) => { elapsed += ms; mock.timers.tick(ms); await rest() }

  /** One window. Two windows of one browser know each other through `beside`. */
  function device(profile: Partial<Profile> = {}, known = games) {
    let held: Profile = { name: 'Morgan', theme: 'system', fullscreen: true, ahead: 256, favorites: [], games: {}, ...profile }
    const calls: Call[] = []
    const net: { down: boolean; busy: boolean; lose: Call | ''; hold: Call | ''; release: () => void; wait?: () => Promise<void>; on: Partial<Record<'asked' | 'due' | 'given' | 'arrived', (call: Call, token: string, reply: unknown) => void>> } = { down: false, busy: false, lose: '', hold: '', release: () => {}, on: {} }
    async function go<T>(call: Call, work: () => T, token = ''): Promise<T | { type: 'offline' | 'busy' }> {
      calls.push(call)
      net.on.asked?.(call, token, null)
      await (net.wait?.() ?? Promise.resolve())
      if (net.down) return { type: 'offline' }
      if (net.busy) return { type: 'busy' }
      net.on.due?.(call, token, null)
      const answer = work()
      net.on.given?.(call, token, answer)
      await net.wait?.()
      // Given by the service, and still on its way.
      if (net.hold === call) {
        net.hold = ''
        await new Promise<void>(go => { net.release = go })
      }
      if (net.lose !== call) {
        net.on.arrived?.(call, token, answer)
        return answer
      }
      net.lose = ''
      return { type: 'offline' }
    }
    // As the real client does on both ways.
    async function settings(call: Call, input: SettingsRequest, token: string): Promise<SettingsReply | { type: 'offline' | 'busy' }> {
      const sync = portable(known), request = settingsRequest(input, sync)
      if (!request) return { type: 'invalid' }
      const reply = await go(call, () => service.settings(request, token), token)
      if (reply.type === 'offline') return reply
      return settingsReply(JSON.parse(JSON.stringify(reply)), { settings: 200, conflict: 409, busy: 429, invalid: 400 }[reply.type], request, sync) ?? { type: 'offline' }
    }
    const session = (token: string, expiresAt: number): Session => ({
      type: 'session', expiresAt,
      readSettings: () => settings('read', { type: 'read' }, token),
      updateSettings: (version, changes) => settings('update', { type: 'update', version, changes }, token),
      eraseSettings: version => settings('erase', { type: 'erase', version }, token),
      status: () => go('status', () => service.handle({ type: 'status' }, token) as { type: 'active' }),
      revoke: () => go('revoke', () => service.handle({ type: 'revoke' }, token) as { type: 'revoked' })
    })
    const client: Client = {
      request: async email => {
        const reply = await go('request', () => service.handle({ type: 'request', email }))
        if (reply.type !== 'pending') return reply as { type: 'invalid' }
        return { type: 'pending', verify: async code => {
          const answer = await go('verify', () => service.handle({ type: 'verify', challenge: reply.challenge, code }))
          return answer.type === 'session' ? session(answer.token, answer.expiresAt) : answer as { type: 'invalid' }
        } }
      }
    }
    const views: AccountView[] = []
    let beside: ((profile: Profile) => void) | undefined
    function write(change: (profile: Profile) => Profile) {
      held = change(held)
      account.changed()
      beside?.(held)
    }
    let applied: (() => void) | undefined
    const account = createAccount(client, known, { read: () => held, refresh() {}, write(change) {
      write(change)
      applied?.()
    } }, view => views.push(view), 'terminal')
    const view = () => account.view()
    return {
      account, view, views, calls, net, held: () => held,
      onDecision(watch: () => void) { applied = watch },
      /** What the player does elsewhere in the app. */
      async set(patch: Partial<Profile>) { write(profile => ({ ...profile, ...patch })); await rest() },
      /** What another window of the same browser wrote. */
      take(profile: Profile) { held = profile; account.changed(true) },
      join(next: { take(profile: Profile): void }) { beside = profile => next.take(profile) },
      async signIn(email = address) {
        await pass(minute)
        void account.ask(email)
        await rest()
        void account.verify(codes.at(-1)!)
        await rest()
        assert.equal(view().step, 'in')
      },
      async sync(on = true) { account.sync(on); await rest() },
      async keep(side: 'here' | 'account' | 'both', seen = view().differences) { account.decide(Object.fromEntries(seen.map(({ id }) => [id, side])), seen); await rest() }
    }
  }
  /** Every session is over for the service, and no window knows yet. */
  const end = () => { elapsed += 8 * 60 * minute }
  /** What an account holds, as the latest version reads it. */
  const held = (token: string) => {
    const reply = service.settings({ type: 'read' }, token)
    return reply.type === 'settings' ? there(itemsOf(newer), newer, reply) : null
  }
  return { device, codes, pass, end, held, replace }
}
type Device = ReturnType<ReturnType<typeof world>['device']>
const differing = (one: Device) => one.view().differences.map(({ id, here, account }) => [id, here, account])

test('only reviewed fields of known games can travel', () => {
  assert.deepEqual(itemsOf(games).map(({ id }) => id), ['theme', 'favorites', 'arena/player/color', 'arena/local/motion'])
})

test('signing in reads and sends nothing until the player chooses to sync on this device', async t => {
  const { device } = world(t), one = device({ theme: 'dark', favorites: ['arena'] })
  await one.signIn()
  await one.set({ theme: 'light' })
  assert.deepEqual(one.calls, ['request', 'verify'])
  assert.equal(one.view().sync, 'off')
})

test('the player always hears where a code arrives, also after a sign-out and after the sign-in ended', async t => {
  const { device, end } = world(t), one = device({})
  assert.equal(one.view().codes, 'terminal')
  await one.signIn()
  await one.account.leave()
  assert.equal(one.view().step, 'out')
  await one.signIn()
  end()
  await one.sync()
  assert.deepEqual([one.view().step, one.view().news], ['out', 'ended'])
  assert.ok(one.views.every(({ codes }) => codes === 'terminal'))
})

test('the first sync changes neither side before the player answers', async t => {
  const { device } = world(t), one = device({ theme: 'dark', favorites: ['arena'], games: { arena: { player: { color: 'sky' } } } })
  await one.signIn()
  await one.sync()
  assert.equal(one.view().sync, 'differs')
  assert.deepEqual(differing(one), [['theme', 'dark', 'system'], ['favorites', ['arena'], []], ['arena/player/color', 'sky', 'amber']])
  assert.deepEqual(one.calls.slice(2), ['read'], 'nothing is sent')
  await one.keep('here')
  assert.equal(one.view().sync, 'synced')

  const before = { theme: 'light' as const, favorites: ['elsewhere', 'orbit'], games: { arena: { local: { motion: false, fov: 90 } } } }
  const two = device(before)
  await two.signIn()
  await two.sync()
  assert.deepEqual(differing(two), [['theme', 'light', 'dark'], ['favorites', ['orbit'], ['arena']], ['arena/player/color', 'amber', 'sky'], ['arena/local/motion', false, true]])
  for (const [key, value] of Object.entries(before)) assert.deepEqual(two.held()[key as keyof Profile], value, 'nothing here changes')
  two.account.decide({ theme: 'account', favorites: 'both', 'arena/player/color': 'account', 'arena/local/motion': 'here' }, two.view().differences)
  await rest()
  assert.equal(two.view().sync, 'synced')
  assert.equal(two.held().theme, 'dark')
  assert.deepEqual(two.held().favorites, ['elsewhere', 'arena', 'orbit'], 'a favourite from another host stays')
  assert.deepEqual(two.held().games.arena, { player: { color: 'sky' }, local: { motion: false, fov: 90 } })
  // The first device hears what the second one kept.
  one.account.check()
  await rest()
  assert.deepEqual(differing(one), [['favorites', ['arena'], ['arena', 'orbit']], ['arena/local/motion', true, false]])
})

test('a terminal trial cannot ask the service for a code for a real mailbox', async t => {
  const one = world(t).device()
  await one.account.ask('player@example.invalid')
  assert.equal(one.view().trouble, 'address')
  assert.deepEqual(one.calls, [])
  await one.account.ask('player@Example.TEST')
  assert.equal(one.view().step, 'code')
})

test('the account changed after the question was shown, so the player sees the new choice', async t => {
  const { device } = world(t), one = device({ theme: 'dark' }), two = device({ theme: 'light' })
  await one.signIn()
  await one.sync()
  await one.keep('here')
  await two.signIn()
  await two.sync()
  assert.deepEqual(differing(two), [['theme', 'light', 'dark']])
  await one.set({ theme: 'system' })
  await two.keep('account')
  assert.equal(two.held().theme, 'light')
  assert.deepEqual(differing(two), [['theme', 'light', 'system']])
  await two.keep('account')
  assert.equal(two.held().theme, 'system')
  assert.equal(two.view().sync, 'synced')
  assert.ok(!two.calls.includes('update'))
})

test('a choice cannot overwrite a local edit that arrives while its account values are checked', async t => {
  const one = world(t).device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  one.net.hold = 'read'
  const before = one.net.release
  await one.keep('account')
  assert.notEqual(one.net.release, before)
  assert.equal(one.held().theme, 'dark')
  await one.set({ theme: 'light' })
  one.net.release()
  await rest()
  assert.deepEqual(differing(one), [['theme', 'light', 'system']])
  assert.equal(one.held().theme, 'light')
})

test('a sign-out cancels a decision still waiting for the account', async t => {
  const one = world(t).device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  one.net.hold = 'read'
  const seen = one.view().differences
  await one.keep('account', seen)
  await one.keep('here', seen)
  assert.equal(one.view().sync, 'checking')
  assert.equal(one.calls.filter(call => call === 'read').length, 2)
  await one.account.leave()
  one.net.release()
  await rest()
  assert.equal(one.view().step, 'out')
  assert.equal(one.held().theme, 'dark')
  assert.ok(!one.calls.includes('update'))
})

test('a decision that could not be checked waits for the player to choose again', async t => {
  const one = world(t).device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  one.net.down = true
  await one.keep('account')
  assert.equal(one.view().sync, 'away')
  one.net.down = false
  one.account.check()
  await rest()
  assert.deepEqual(differing(one), [['theme', 'dark', 'system']])
  assert.ok(!one.calls.includes('update'))
})

test('an answer that leaves something out changes nothing', async t => {
  const { device } = world(t), one = device({ theme: 'dark', favorites: ['arena'] })
  await one.signIn()
  await one.sync()
  one.account.decide({ theme: 'here' }, one.view().differences)
  await rest()
  assert.equal(one.view().sync, 'differs')
  assert.ok(!one.calls.includes('update'))
})

test('later choices here go along without a question, and a default leaves no trace', async t => {
  const { device, pass } = world(t), one = device()
  await one.signIn()
  await one.sync()
  assert.equal(one.view().sync, 'synced')
  await one.set({ theme: 'dark' })
  await one.set({ theme: 'system', name: 'Kit' })
  assert.equal(one.view().sync, 'synced')
  assert.equal(one.calls.filter(call => call === 'update').length, 2)
  // A name is nobody's business but this device's.
  const { checked } = one.view()
  await pass(1000)
  await one.set({ name: 'River' })
  assert.equal(one.calls.filter(call => call === 'update').length, 2)
  assert.equal(one.view().checked, checked, 'the account said nothing new')
  // A choice during a write is the next one.
  one.net.hold = 'update'
  await one.set({ theme: 'dark' })
  await one.set({ theme: 'light' })
  one.net.release()
  await rest()
  assert.equal(one.view().sync, 'synced')
  assert.ok(one.views.every(({ sync }) => sync !== 'differs'))
  await one.set({ theme: 'system' })
  const two = device()
  await two.signIn()
  await two.sync()
  assert.equal(two.view().sync, 'synced')
})

test('a stale write asks about what really differs and never overwrites it', async t => {
  const { device } = world(t), one = device(), two = device()
  for (const each of [one, two]) { await each.signIn(); await each.sync() }
  await one.set({ favorites: ['orbit'], theme: 'dark' })
  // Only the favourites are news to the second device, because it just chose its own motion.
  await two.set({ theme: 'dark', games: { arena: { local: { motion: false } } } })
  assert.deepEqual(differing(two), [['favorites', [], ['orbit']]])
  assert.deepEqual(two.held().favorites, [])
  await two.keep('account')
  assert.equal(two.view().sync, 'synced')
  assert.deepEqual(two.held().favorites, ['orbit'])
  one.account.check()
  await rest()
  assert.deepEqual(differing(one), [['arena/local/motion', true, false]], 'and its own choice got through')
  // Both change the same thing.
  await one.keep('account')
  await one.set({ theme: 'light' })
  await two.set({ theme: 'system' })
  assert.deepEqual(differing(two), [['theme', 'system', 'light']])
  // What a player settles by hand needs no answer.
  await two.set({ theme: 'light' })
  assert.equal(two.view().sync, 'synced')
})

test('an outage is told once and loses neither side', async t => {
  const { device, pass } = world(t), one = device(), two = device()
  for (const each of [one, two]) { await each.signIn(); await each.sync() }
  one.net.down = true
  await one.set({ theme: 'dark' })
  assert.equal(one.view().sync, 'away')
  assert.equal(one.view().aside, 'away')
  one.account.seen()
  await one.set({ theme: 'light' })
  await pass(5 * minute)
  assert.equal(one.view().aside, null, 'once is enough')
  assert.equal(one.held().theme, 'light')
  await two.set({ favorites: ['arena'] })
  one.net.down = false
  await pass(5 * minute)
  assert.deepEqual(differing(one), [['favorites', [], ['arena']]], 'only what the other device did')
  await one.keep('account')
  two.account.check()
  await rest()
  assert.deepEqual(differing(two), [['theme', 'system', 'light']])
})

test('an answer that comes after sync was turned off counts for nothing', async t => {
  const { device } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  one.account.sync(true)
  one.account.sync(false)
  await rest()
  assert.deepEqual([one.view().sync, one.view().differences, one.view().aside], ['off', [], null])
  await one.sync()
  one.account.decide({ theme: 'here' }, one.view().differences)
  one.account.sync(false)
  await rest()
  assert.deepEqual([one.view().sync, one.held().theme], ['off', 'dark'])
})

test('a write whose answer got lost proves nothing, so an equal value there is a question', async t => {
  const { device, pass } = world(t), one = device()
  await one.signIn()
  await one.sync()
  one.net.lose = 'update'
  await one.set({ theme: 'dark' })
  assert.equal(one.view().sync, 'away')
  await pass(5 * minute)
  assert.equal(one.view().sync, 'synced', 'both have it, whoever wrote it')
  one.net.lose = 'update'
  await one.set({ theme: 'light' })
  await one.set({ theme: 'system' })
  await pass(5 * minute)
  assert.deepEqual(differing(one), [['theme', 'system', 'light']])
  await one.keep('here')
  assert.equal(one.view().sync, 'synced')
  // Both were equal since, so another outage is news.
  one.net.down = true
  await one.set({ theme: 'dark' })
  assert.equal(one.view().aside, 'away')
})

test('turning sync off and signing out keep everything here and stop at once', async t => {
  const { device } = world(t), one = device({ theme: 'dark', favorites: ['arena'] })
  await one.signIn()
  await one.sync()
  await one.keep('here')
  const before = one.held()
  await one.sync(false)
  await one.set({ theme: 'light' })
  const count = one.calls.length
  assert.equal(one.view().sync, 'off')
  await one.sync()
  assert.deepEqual(differing(one), [['theme', 'light', 'dark']], 'it compares again from the start')
  await one.keep('account')
  assert.ok(one.calls.length > count)
  void one.account.leave()
  await rest()
  assert.equal(one.view().step, 'out')
  assert.equal(one.view().news, 'left')
  assert.deepEqual(one.held(), before)
  // Somebody else can sign in here next, so the choice ends with the player who made it.
  const last = one.calls.length
  await one.signIn(other)
  assert.equal(one.view().sync, 'off')
  assert.equal(one.calls.length, last + 2)
})

test('a sign-out without an answer says so, and can be tried again', async t => {
  const { device } = world(t), one = device()
  await one.signIn()
  await one.sync()
  one.net.down = true
  void one.account.leave()
  await rest()
  assert.deepEqual([one.view().step, one.view().trouble, one.view().sync], ['unconfirmed', 'offline', 'off'])
  one.net.down = false
  void one.account.leave()
  await rest()
  assert.deepEqual([one.view().step, one.view().news], ['out', 'left'])
})

test('a session that ended keeps the settings, and the next one asks for the choice to sync again', async t => {
  const { device, pass } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  await one.keep('here')
  await pass(8 * 60 * minute)
  assert.deepEqual([one.view().step, one.view().news, one.view().aside], ['out', 'ended', 'ended'])
  await one.set({ theme: 'light' })
  assert.equal(one.held().theme, 'light')
  await one.signIn()
  assert.equal(one.view().sync, 'off')
  await one.sync()
  assert.deepEqual(differing(one), [['theme', 'light', 'dark']])
})

test('erasing empties the account, keeps the devices and fills nothing in again', async t => {
  const { device } = world(t), one = device({ theme: 'dark' }), two = device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  await one.keep('here')
  await two.signIn()
  await two.sync()
  assert.equal(two.view().sync, 'synced')
  void one.account.erase()
  await rest()
  assert.deepEqual([one.view().news, one.view().sync, one.held().theme], ['erased', 'off', 'dark'])
  two.account.check()
  await rest()
  assert.deepEqual(differing(two), [['theme', 'dark', 'system']], 'the other device asks first')
  two.net.down = true
  void two.account.erase()
  await rest()
  assert.deepEqual([two.view().unerased, two.view().news, two.view().step], [true, null, 'in'])
  two.net.down = false
  void two.account.erase()
  await rest()
  assert.deepEqual([two.view().unerased, two.view().news], [false, 'erased'])
})

test('a code can be wrong, expired, renewed, spent or lost on the way', async t => {
  const { device, codes, pass } = world(t), one = device()
  const verify = async (code: string) => { void one.account.verify(code); await rest(); return one.view().trouble }
  const ask = async (email = address) => { void one.account.ask(email); await rest() }
  await ask('nobody')
  assert.deepEqual([one.view().step, one.view().trouble], ['out', 'address'])
  one.net.busy = true
  await ask()
  assert.equal(one.view().trouble, 'busy')
  one.net.busy = false
  await ask()
  assert.deepEqual([one.view().step, one.view().trouble, one.view().renewable], ['code', null, false])
  const wrong = codes[0] === '00000000' ? '00000001' : '00000000'
  const before = one.calls.length
  assert.equal(await verify('1234'), 'digits')
  assert.equal(one.calls.length, before, 'half a code stays here')
  assert.equal(await verify(wrong), 'wrong')
  // Asking again too soon sends nothing, so the first code has to stay good.
  one.account.restart()
  await ask()
  assert.equal(one.view().step, 'code')
  assert.equal(one.calls.filter(call => call === 'request').length, 2, 'a mistyped trial address never leaves this device')
  await pass(minute)
  assert.equal(one.view().renewable, true)
  await ask()
  assert.equal(one.view().news, 'renewed')
  assert.equal(codes.length, 2)
  for (let i = 0; i < 4; i++) assert.equal(await verify(wrong), 'wrong')
  assert.equal(await verify(wrong), 'spent')
  await pass(5 * minute)
  assert.equal(one.view().trouble, 'expired')
  assert.equal(await verify(codes[1]!), 'expired')
  await ask()
  one.net.lose = 'verify'
  assert.equal(await verify(codes[2]!), 'offline')
  assert.equal(await verify(codes[2]!), 'unsure')
  await pass(15 * minute)
  await ask()
  const late = codes[3]!
  await pass(minute)
  await ask()
  await verify(late.slice(0, 4) + ' ' + late.slice(4))
  assert.equal(one.view().step, 'in', 'the first of two codes still works')
  assert.ok(!JSON.stringify([one.views, one.held()]).includes(address) && codes.every(code => !JSON.stringify([one.views, one.held()]).includes(code)), 'nothing the app shows or keeps holds them')
})

test('sync in one window starts nothing in another, whoever is signed in there', async t => {
  const { device } = world(t), one = device({ theme: 'dark' }), two = device({ theme: 'dark' })
  one.join(two)
  two.join(one)
  await one.signIn()
  await two.signIn(other)
  const before = two.calls.length
  await one.sync()
  await one.set({ theme: 'light' })
  await one.keep('here')
  assert.equal(one.view().sync, 'synced')
  assert.deepEqual([two.view().sync, two.calls.length], ['off', before])
})

test('a change from another window is asked about, because another account can be behind it', async t => {
  const { device, pass } = world(t), one = device(), two = device(), three = device({ theme: 'dark' })
  await three.signIn()
  await three.sync()
  await three.keep('here')
  one.join(two)
  await two.signIn(other)
  await two.sync()
  await one.signIn()
  await one.sync()
  await one.keep('account')
  assert.equal(two.held().theme, 'dark')
  assert.notEqual(two.view().sync, 'synced')
  await pass(minute)
  assert.deepEqual(differing(two), [['theme', 'dark', 'system']])
  assert.ok(!two.calls.includes('update'))
  // Both windows of one account find the same there, and nobody is asked.
  const four = device({ theme: 'dark' }), five = device({ theme: 'dark' })
  four.join(five)
  await pass(20 * minute)
  for (const each of [four, five]) { await each.signIn(); await each.sync() }
  await four.set({ theme: 'light' })
  await pass(minute)
  assert.deepEqual([four.view().sync, five.view().sync], ['synced', 'synced'])
  assert.ok(!five.calls.includes('update') && five.views.every(({ sync }) => sync !== 'differs'))
  // Also while an own change is on its way.
  five.net.hold = 'update'
  await five.set({ theme: 'dark' })
  five.take({ ...five.held(), theme: 'system' })
  five.net.release()
  await pass(minute)
  assert.deepEqual(differing(five), [['theme', 'system', 'dark']])
})

test('after an outage the same value from another device is not taken for a write of this one', async t => {
  const { device, pass } = world(t), one = device(), two = device()
  for (const each of [one, two]) { await each.signIn(); await each.sync() }
  one.net.down = true
  await one.set({ theme: 'dark' })
  await one.set({ theme: 'light' })
  await two.set({ theme: 'dark' })
  one.net.down = false
  await pass(5 * minute)
  assert.deepEqual(differing(one), [['theme', 'light', 'dark']])
  two.account.check()
  await rest()
  assert.deepEqual([two.view().sync, two.held().theme], ['synced', 'dark'])
})

test('a value that this version does not know is left alone on both sides', async t => {
  const { device } = world(t), old = device(), one = device({}, newer)
  for (const each of [old, one]) { await each.signIn(); await each.sync() }
  const wear = (color: string) => ({ games: { arena: { player: { color } } } })
  await one.set(wear('mint'))
  await old.set({ ...wear('sky'), theme: 'dark' })
  one.account.check()
  await rest()
  assert.deepEqual(differing(one), [['theme', 'system', 'dark']], 'the rest goes on, and mint is still there')
  assert.deepEqual([old.view().sync, old.view().unreadable, old.view().differences], ['synced', ['arena/player/color'], []])
  await one.keep('account')
  // The same the other way around: this device got its value from a later version.
  await one.set(wear('sky'))
  await old.set(wear('mint'))
  await old.sync(false)
  await old.sync()
  assert.deepEqual([old.view().unreadable, old.view().differences], [['arena/player/color'], []])
  assert.deepEqual(old.held().games, wear('mint').games)
  one.account.check()
  await rest()
  assert.equal(one.view().sync, 'synced')
  await old.set(wear('amber'))
  assert.deepEqual([old.view().unreadable, differing(old)], [[], [['arena/player/color', 'amber', 'sky']]], 'a known value is compared again')
})

test('an open question about one setting keeps nothing about another from being noticed', async t => {
  const { device } = world(t), one = device(), two = device()
  for (const each of [one, two]) { await each.signIn(); await each.sync() }
  await two.set({ theme: 'dark', favorites: ['arena'] })
  await one.set({ theme: 'dark' })
  assert.deepEqual(differing(one), [['favorites', [], ['arena']]])
  await two.set({ theme: 'system' })
  one.account.check()
  await rest()
  assert.deepEqual(differing(one), [['theme', 'dark', 'system'], ['favorites', [], ['arena']]])
  await one.keep('account')
  assert.deepEqual([one.view().sync, one.held().theme], ['synced', 'system'])
})

test('an answer to an old comparison changes nothing and shows the new one', async t => {
  const { device } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  const seen = one.view().differences
  one.net.hold = 'read'
  one.account.check()
  await rest()
  await one.set({ theme: 'light' })
  assert.deepEqual(differing(one), [['theme', 'light', 'system']], 'shown before the slow answer')
  await one.keep('account', seen)
  assert.equal(one.held().theme, 'light')
  assert.ok(!one.calls.includes('update'))
  one.net.release()
  await rest()
  assert.deepEqual(differing(one), [['theme', 'light', 'system']])
  await one.keep('account')
  assert.deepEqual([one.view().sync, one.held().theme], ['synced', 'system'])
})

test('who asks for another look during a slow one gets it', async t => {
  const { device } = world(t), one = device(), two = device()
  for (const each of [one, two]) { await each.signIn(); await each.sync() }
  one.net.hold = 'read'
  one.account.check()
  await rest()
  await two.set({ theme: 'dark' })
  one.account.check()
  one.net.release()
  await rest()
  assert.deepEqual(differing(one), [['theme', 'system', 'dark']])
})

test('passing the value of the account on the way to another one answers no question', async t => {
  const { device } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  await one.sync()
  void one.set({ theme: 'system' })
  await one.set({ theme: 'light' })
  assert.deepEqual(differing(one), [['theme', 'light', 'system']])
  await one.set({ theme: 'system' })
  assert.equal(one.view().sync, 'synced', 'staying there does')
  assert.ok(one.views.every(({ sync, differences }) => sync !== 'differs' || differences.length), 'a question always has something to choose')
})

test('the switch does nothing during a sign-out or an erase, and the next account starts without sync', async t => {
  const { device } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  one.net.hold = 'revoke'
  void one.account.leave()
  await one.sync()
  one.net.release()
  await rest()
  assert.equal(one.view().news, 'left')
  await one.signIn(other)
  assert.equal(one.view().sync, 'off')
  one.net.hold = 'erase'
  void one.account.erase()
  await one.sync()
  one.net.release()
  await rest()
  assert.deepEqual([one.view().news, one.view().sync], ['erased', 'off'])
  assert.ok(!one.calls.includes('update'))
})

const wear = (color: string) => ({ games: { arena: { player: { color } } } })
/** A service whose accounts survive when another version replaces it. */
function lasting(t: { after(run: () => void): void }) {
  const dir = mkdtempSync('tests/app/accounts-'), made = world(t, { path: dir + '/accounts.sqlite', key: new Uint8Array(32).fill(7) })
  t.after(() => rmSync(dir, { recursive: true }))
  return made
}

test('a value that only a later service knew survives an older one', async t => {
  const { device, replace } = lasting(t), one = device({}, newer)
  await one.signIn()
  await one.sync()
  await one.set({ ...wear('mint'), theme: 'dark' })
  assert.equal(one.view().sync, 'synced')
  replace(games)
  for (const two of [device({ ...wear('sky'), theme: 'dark' }), device({ ...wear('sky'), theme: 'dark' }, newer)]) {
    await two.signIn()
    await two.sync()
    assert.deepEqual([two.view().sync, two.view().unreadable, two.view().differences], ['synced', ['arena/player/color'], []])
    await two.set({ ...wear('amber') })
    await two.set({ theme: two.held().theme === 'dark' ? 'light' : 'dark' })
    assert.equal(two.view().sync, 'synced')
    await two.sync(false)
    await two.set({ theme: 'dark' })
    await two.sync()
    await two.keep('here')
  }
  replace(newer)
  const last = device({ theme: 'dark' }, newer)
  await last.signIn()
  await last.sync()
  assert.deepEqual(differing(last), [['arena/player/color', 'amber', 'mint']])
})

test('a field or game that the service does not review is never taken for a choice of the default', async t => {
  const { device, replace } = lasting(t), one = device({}, newer)
  await one.signIn()
  await one.sync()
  await one.set({ ...wear('mint'), favorites: ['arena'] })
  assert.equal(one.view().sync, 'synced')
  const colorless = newer.map(game => game.id === 'arena' ? { ...game, playerSettings: [] } : game), without = newer.filter(({ id }) => id !== 'arena')
  for (const [known, left] of [[colorless, ['arena/player/color'] as string[]], [without, ['favorites', ...itemsOf(newer).map(({ id }) => id).filter(id => id.startsWith('arena/'))]]] as [typeof newer, string[]][]) {
    replace(known)
    const two = device({ ...wear('sky'), favorites: [] }, newer)
    await two.signIn()
    await two.sync()
    assert.deepEqual(two.view().unreadable, left)
    assert.ok(!two.view().differences.some(({ id }) => left.includes(id)), 'nothing to choose there')
    if (two.view().sync === 'differs') await two.keep('here')
    // Nor can a change of it make the service refuse the rest.
    await two.set({ ...wear('amber'), theme: 'dark' })
    await two.set({ theme: 'light' })
    assert.equal(two.view().sync, 'synced')
    assert.equal(two.held().games.arena!.player!.color, 'amber')
  }
  replace(newer)
  const last = device({ theme: 'light' }, newer)
  await last.signIn()
  await last.sync()
  assert.deepEqual(differing(last).find(([id]) => id === 'arena/player/color'), ['arena/player/color', 'amber', 'mint'])
})

test('a service that says yes and keeps something else is asked once, not for ever', async () => {
  let version = 1, writes = 0
  const reply = () => ({ type: 'settings', version, preferences: {}, reviewed: { arena: { player: ['color'] } } })
  const session = { type: 'session', expiresAt: Date.now() + 1e6, readSettings: async () => reply(), updateSettings: async () => {
    version++
    return ++writes < 9 ? reply() : { type: 'busy' }
  }, status: async () => ({ type: 'active' }), revoke: async () => ({ type: 'revoked' }) }
  const client = { request: async () => ({ type: 'pending', verify: async () => session }) } as unknown as Client
  let held = { name: 'Noor', theme: 'system', fullscreen: true, ahead: 256, favorites: [], games: {} } as Profile
  const account = createAccount(client, newer, { read: () => held, refresh() {}, write() {} }, () => {})
  await account.ask(address)
  await account.verify('12345678')
  account.sync(true)
  await rest()
  assert.equal(account.view().sync, 'synced')
  held = { ...held, theme: 'dark' }
  account.changed()
  await rest()
  const { sync } = account.view()
  // Before the check, or a failure would keep this process waiting.
  await account.leave()
  assert.deepEqual([writes, sync, held.theme], [1, 'refused', 'dark'])
})

test('an erase that was not sent before the sign-out is never sent after it', async t => {
  const { device, pass } = world(t)
  for (const [held, attempt] of [['read', 'the first look'], ['erase', 'a retry']] as const) {
    const one = device(), two = device()
    await two.signIn()
    await two.sync()
    await two.set({ theme: 'dark' })
    await one.signIn()
    one.net.hold = 'read'
    void one.account.erase()
    await rest()
    if (held === 'erase') {
      // The account changed after the look, so the service refuses this one.
      await two.set({ theme: 'light' })
      one.net.hold = 'erase'
      const late = one.net.release
      late()
      await rest()
    }
    const sent = one.calls.length, release = one.net.release
    void one.account.leave()
    await rest()
    assert.deepEqual([one.view().news, one.view().unerased], ['left', true])
    await two.set({ favorites: ['arena'] })
    release()
    await rest()
    assert.deepEqual(one.calls.slice(sent), ['revoke'], `${attempt} ends with the sign-in`)
    two.account.check()
    await rest()
    assert.deepEqual([two.view().sync, one.view().unerased], ['synced', true])
    await two.set({ favorites: [], theme: 'system' })
    await pass(20 * minute)
  }
})

test('a refusal that comes after the sign-out asks the service nothing more', async t => {
  const { device, end } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  one.net.hold = 'read'
  void one.account.erase()
  await rest()
  end()
  const { release } = one.net
  one.net.hold = 'erase'
  release()
  await rest()
  const sent = one.calls.length
  one.net.lose = 'revoke'
  void one.account.leave()
  await rest()
  assert.equal(one.view().step, 'unconfirmed')
  one.account.settle()
  one.net.release()
  await rest()
  assert.deepEqual(one.calls.slice(sent), ['revoke'])
  assert.deepEqual([one.view().step, one.view().unerased], ['out', true])
})

test('a late confirmation says nothing about a later erase', async t => {
  const { device } = world(t), one = device({ theme: 'dark' })
  await one.signIn()
  one.net.hold = 'erase'
  void one.account.erase()
  await rest()
  const { release } = one.net
  void one.account.leave()
  await rest()
  await one.signIn()
  await one.sync()
  await one.keep('here')
  one.net.lose = 'read'
  void one.account.erase()
  await rest()
  assert.equal(one.view().unerased, true)
  release()
  await rest()
  assert.equal(one.view().unerased, true, 'the account still has what came after the first one')
  void one.account.erase()
  await rest()
  assert.deepEqual([one.view().news, one.view().unerased], ['erased', false])
})

test('an erase without an answer stays in view until that account confirms one', async t => {
  const { device, pass, end } = world(t), one = device()
  const erase = async () => { void one.account.erase(); await rest() }
  await one.signIn()
  // The session is over before the answer comes.
  one.net.hold = 'read'
  await erase()
  end()
  one.net.release()
  await rest()
  assert.deepEqual([one.view().step, one.view().news, one.view().unerased], ['out', 'ended', true])
  // Another account has nothing to do with it.
  await one.signIn(other)
  await erase()
  assert.deepEqual([one.view().news, one.view().unerased], ['erased', true])
  void one.account.leave()
  await rest()
  assert.deepEqual([one.view().news, one.view().unerased], ['left', true])
  await one.signIn()
  await erase()
  assert.deepEqual([one.view().news, one.view().unerased], ['erased', false])
  // Its time runs out, or the player signs out, and a late answer still counts.
  one.net.hold = 'erase'
  await erase()
  await pass(8 * 60 * minute)
  assert.deepEqual([one.view().news, one.view().unerased], ['ended', true])
  one.net.release()
  await rest()
  assert.deepEqual([one.view().news, one.view().unerased], ['ended', false])
  await one.signIn()
  one.net.hold = 'erase'
  await erase()
  void one.account.leave()
  await rest()
  assert.deepEqual([one.view().news, one.view().unerased], ['left', true])
})

test('a sign-in that runs out during the sign-out is a sign-out', async t => {
  const { device, pass } = world(t), one = device()
  await one.signIn()
  one.net.hold = 'revoke'
  void one.account.leave()
  await pass(8 * 60 * minute)
  assert.deepEqual([one.view().step, one.view().news], ['out', 'left'])
})

test('every code that was sent works until its time is over', async t => {
  const { device, codes, pass } = world(t), one = device()
  const ask = async (email = address) => { void one.account.ask(email); await rest() }
  await ask()
  for (let i = 0; i < 3; i++) { await pass(minute); await ask() }
  assert.equal(codes.length, 3, 'the service ignores the fourth and does not say so')
  void one.account.verify(codes[0]!)
  await rest()
  assert.equal(one.view().step, 'in')
  void one.account.leave()
  await rest()

  // Also after a look at another address, and when the player went back before the answer.
  await pass(20 * minute)
  const sent = codes.length
  await ask()
  await pass(minute)
  one.net.hold = 'request'
  await ask()
  one.account.restart()
  await ask(other)
  one.net.release()
  await rest()
  one.account.restart()
  await ask()
  assert.equal(codes.length, sent + 3)
  void one.account.verify(codes[sent + 1]!)
  await rest()
  assert.equal(one.view().step, 'in')
  // Signing in to one account leaves the code of the other one good.
  void one.account.leave()
  await rest()
  await ask(other)
  assert.equal(codes.length, sent + 3)
  void one.account.verify(codes[sent + 2]!)
  await rest()
  assert.equal(one.view().step, 'in')
})

test('the domain is the same in capitals, and the name before it is not', async t => {
  const { device, codes, pass } = world(t), one = device()
  const ask = async (email: string) => { void one.account.ask(email); await rest() }
  await ask('player@Example.Test')
  one.account.restart()
  await ask('player@example.test')
  assert.equal(one.calls.length, 1, 'the code that was sent is good for both')
  void one.account.verify(codes[0]!)
  await rest()
  assert.equal(one.view().step, 'in')
  void one.account.leave()
  await pass(minute)
  await ask('player@example.test')
  one.account.restart()
  await ask('Player@example.test')
  assert.equal(one.calls.filter(call => call === 'request').length, 3)
})

// Every pair of an edit, a read, a write, a conflict, a sign-out, an erase and another window, in both orders, and longer rows of them. Every
// request and every answer waits for its own moment.
test('in any order nothing is replaced that the player of that window did not see or agree to', async t => {
  let seed = 1, writes = 0, questions = 0, doubts = 0, answers = 0
  const random = (below: number) => {
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0
    return ((seed ^ seed >>> 13) >>> 0) % below
  }
  const any = <T>(list: readonly T[]) => list[random(list.length)]!
  for (let round = 1; round <= 100; round++) {
    seed = round * 7919
    const ends: (() => void)[] = []
    const { device, pass, held } = world({ after: run => ends.push(run) })
    const queue: (() => void)[] = []
    const wait = () => new Promise<void>(go => { queue.push(go) })
    // Two windows of one browser, another device, and one with an older version.
    const windows = [device(), device(), device({}, newer), device()].map((one, index) => ({
      one, index, account: '', token: '', /** What the account and this window had in common, or what the player was asked about. */ seen: {} as Side,
      foreign: new Set<string>(), sent: {} as Side, known: {} as Side, before: {} as Side,
      choice: null as { rows: AccountView['differences']; kept: 'here' | 'account'; asked?: boolean; read?: Side } | null,
      /** What the player of this window has by their own acts, those in the other window, and their answers. */ mine: {} as Side,
      /** For each account the latest erase without a confirmation, and which one each sign-in sent. */ unerased: new Map<string, number>(), erases: new Map<string, { account: string; press: number }>(), press: 0, out: true
    }))
    type Window = typeof windows[number]
    const list = itemsOf(newer), side = ({ one }: Window) => here(list, newer, one.held())
    for (const at of windows) at.mine = side(at)
    windows[0]!.one.join({ take: profile => foreign(windows[1]!, profile) })
    windows[1]!.one.join({ take: profile => foreign(windows[0]!, profile) })
    function foreign(at: Window, profile: Profile) {
      const old = side(at)
      at.one.take(profile)
      at.mine = here(list, newer, profile)
      for (const { id } of list) if (!same(old[id], at.mine[id])) at.foreign.add(id)
    }
    const trail: string[] = [], where = () => `round ${round}: ${trail.slice(-25).join(', ')}`, wrong: string[] = []
    const check = (right: boolean, text: string) => { if (!right) wrong.push(text) }
    for (const at of windows) {
      const { one } = at
      // The player can still edit, leave or turn off sync while the answer waits
      // for a new read. Check the write at the moment it really takes effect.
      one.onDecision(() => {
        const { choice } = at
        at.choice = null
        check(!!choice?.read && !at.out && one.view().sync !== 'off', 'a choice needs a fresh read in the same sign-in')
        if (!choice?.read) return
        const expected = { ...at.mine }
        for (const { id, here, account } of choice.rows) {
          check(same(here, at.mine[id]) && same(account, choice.read[id]), `window ${at.index} took an old answer for ${id}`)
          at.seen[id] = account
          at.foreign.delete(id)
          if (choice.kept === 'account') expected[id] = account
        }
        if (choice.kept === 'account') answers++
        at.mine = expected
      })
      one.net.on = {
        asked(call, token) {
          if (call === 'read' && at.choice && token === at.token) at.choice.asked = true
          if (['read', 'update', 'erase'].includes(call)) check(!at.out, `window ${at.index} sends ${call} after its sign-out`)
          if (call === 'erase') at.erases.set(token, { account: at.account, press: at.press })
          if (call !== 'update') return
          check(one.view().sync !== 'off', `window ${at.index} writes without sync`)
          at.sent = side(at)
          at.known = Object.fromEntries(Object.entries(at.seen).filter(([id]) => !at.foreign.has(id)))
        },
        due(_, token) { at.before = held(token) ?? {} },
        given(call, token, reply) {
          const now = held(token)
          if (call === 'update' && (reply as SettingsReply).type === 'settings') {
            writes++
            for (const { id } of list) if (!same(at.before[id], now![id])) {
              check(same(at.known[id], at.before[id]), `window ${at.index} replaced ${id} ${at.before[id]} unseen`)
              check(same(at.sent[id], now![id]), `window ${at.index} wrote another ${id}`)
            }
          }
        },
        arrived(call, token, reply) {
          const { type } = reply as { type: string }
          if (type === 'session') at.token = (reply as { token: string }).token
          if (call === 'erase' && type === 'settings') {
            const { account, press } = at.erases.get(token)!
            if (at.unerased.get(account) === press) at.unerased.delete(account)
          }
          if (type !== 'settings' || call === 'erase' || token !== at.token || one.view().sync === 'off') return
          const account = there(list, newer, reply as Extract<SettingsReply, { type: 'settings' }>), mine = side(at)
          if (call === 'read' && at.choice?.asked) at.choice.read = account
          for (const { id } of list) {
            if (same(account[id], mine[id])) at.foreign.delete(id)
            if (same(account[id], mine[id]) || call === 'update' && same(account[id], at.sent[id])) at.seen[id] = account[id]!
          }
        }
      }
      one.net.wait = wait
    }
    const drain = async () => { for (let i = 0; i < 400 && queue.length; i++) { queue.shift()!(); await rest() } }
    async function enter(at: Window, account: string) {
      const { one } = at, { net } = one
      net.wait = undefined
      net.down = false
      net.lose = ''
      if (one.view().step === 'unconfirmed') one.account.settle()
      await pass(16 * minute)
      await one.signIn(account)
      net.wait = wait
      at.account = account
      at.choice = null
      at.out = false
      at.seen = {}
      at.foreign.clear()
      assert.equal(one.view().sync, 'off', where())
      if (random(4)) await one.sync()
    }
    const unchanged = () => { for (const at of windows) assert.deepEqual(side(at), at.mine, `${where()}: window ${at.index} changed without its player`) }
    for (const at of windows) await enter(at, at.index === 1 ? any([address, other]) : address)
    for (let step = 0; step < 120; step++) {
      const at = any(windows), { one } = at, view = one.view()
      const edit = async (patch: Partial<Profile>, id: string, value: Side[string]) => { at.mine = { ...at.mine, [id]: value }; await one.set(patch) }
      const act = any(['theme', 'theme', 'color', 'favorites', 'on', 'on', 'on', 'off', 'check', 'decide', 'decide', 'decide', 'old answer', 'erase', 'leave', 'enter', 'down', 'up', 'up', 'lose', 'later', ...Array(30).fill('answer')] as const)
      trail.push(`${at.index} ${act}`)
      const recolor = () => { const theme = any(['system', 'dark', 'light'] as const); return edit({ theme }, 'theme', theme) }
      if (act === 'theme') await recolor()
      if (act === 'color') {
        const color = any(at.index === 2 ? ['amber', 'sky', 'mint'] : ['amber', 'sky'])
        await edit({ games: { arena: { player: { color } } } }, 'arena/player/color', color)
      }
      if (act === 'favorites') {
        const favorites = any([[], ['arena'], ['orbit'], ['arena', 'orbit']])
        await edit({ favorites }, 'favorites', favorites)
      }
      if (act === 'on' || act === 'off') {
        if (!view.busy && view.step === 'in' && (view.sync === 'off') === (act === 'on')) { at.seen = {}; at.foreign.clear(); at.choice = null }
        await one.sync(act === 'on')
      }
      if (act === 'check') one.account.check()
      if (act === 'decide' && view.sync === 'differs' || act === 'old answer' && view.differences.length) {
        questions++
        const seen = view.differences
        if (act === 'old answer') await recolor()
        const kept = any(['here', 'account'] as const)
        // Only what the player saw last can be answered, and only as they saw it.
        if (one.view().sync === 'differs' && JSON.stringify(one.view().differences) === JSON.stringify(seen)) at.choice = { rows: seen, kept }
        await one.keep(kept, seen)
      }
      if (act === 'erase' && view.step === 'in' && !view.busy) {
        at.choice = null
        at.unerased.set(at.account, ++at.press)
        void one.account.erase()
      }
      if (act === 'leave') {
        at.choice = null
        at.out = true
        void one.account.leave()
      }
      if (act === 'enter' && (view.step === 'out' || view.step === 'unconfirmed')) {
        // Sometimes the answers to the last sign-in are still on their way.
        if (random(2)) await drain()
        await enter(at, any([address, other]))
      }
      if (act === 'down') one.net.down = true
      if (act === 'up') one.net.down = false
      if (act === 'lose') one.net.lose = any(['read', 'update', 'update', 'erase', 'revoke'] as const)
      if (act === 'later') await pass(any([2_000, 30_000]))
      if (act === 'answer' && queue.length) queue.splice(random(queue.length), 1)[0]!()
      await rest()
      assert.deepEqual(wrong, [], where())
      unchanged()
    }
    for (const { one } of windows) { one.net.down = false; one.net.lose = '' }
    await drain()
    for (let i = 0; i < 2; i++) for (const { one } of windows) { await pass(5 * minute); one.account.check(); await rest(); await drain() }
    assert.deepEqual(wrong, [], where())
    unchanged()
    for (const at of windows) {
      const { one } = at, view = one.view()
      assert.equal(view.unerased, at.unerased.size > 0, `${where()}: window ${at.index} on an erase`)
      if (view.unerased) doubts++
      if (view.step !== 'in' || view.sync === 'off') continue
      const account = held(at.token)!, mine = side(at)
      if (view.sync === 'synced') for (const { id } of list) assert.ok(same(account[id], mine[id]) || view.unreadable.includes(id) && account[id] === 'mint', `${where()}: window ${at.index} says ${id} is the same`)
      else {
        assert.equal(view.sync, 'differs', where())
        for (const { id, here, account: theirs } of view.differences) assert.ok(same(here, mine[id]) && same(theirs, account[id]) && !same(here, theirs), `${where()}: window ${at.index} asks about ${id}`)
        // The rest waits for the answer, or only this player changed it and it goes along after that.
        for (const { id } of list) assert.ok(same(account[id], mine[id]) || view.differences.some(row => row.id === id) || view.unreadable.includes(id) && account[id] === 'mint' ||
          !at.foreign.has(id) && same(at.seen[id], account[id]), `${where()}: window ${at.index} says nothing about ${id}`)
      }
    }
    ends.forEach(run => run())
  }
  assert.ok(writes > 100 && questions > 50 && doubts > 20 && answers > 15, `the rounds have to get somewhere: ${[writes, questions, doubts, answers]}`)
})
