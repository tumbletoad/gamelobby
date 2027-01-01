import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LiveInput } from './live.ts'

const frame = (serverTick: number, ack: number, phase = 'live', liveFrom = 480) =>
  ({ phase, liveFrom, net: { serverTick, ack } })

test('a predicted start, a replayed picture and old commands cannot prove live play', () => {
  const check = new LiveInput()
  check.frame(frame(470, 450, 'countdown'))
  check.frame(frame(480, 460))
  assert.equal(check.awaitingInput, false)
  check.frame(frame(482, 462))
  check.sent({ tick: 480, commands: [{ seq: 463 }] })
  check.sent({ tick: 482, commands: [{ seq: 461 }] })
  check.frame(frame(484, 464))
  assert.equal(check.awaitingInput, true)
  check.sent({ tick: 484, commands: [{ seq: 467 }, { seq: 468 }] })
  check.frame(frame(484, 470))
  check.frame(frame(486, 467))
  assert.equal(check.confirmedAt, undefined)
  check.frame(frame(488, 468))
  assert.equal(check.confirmedAt, 488)
})

test('a reconnect needs fresh snapshots, a new input and an advancing acknowledgement', () => {
  const check = new LiveInput(980)
  check.frame(frame(980, 910))
  check.sent({ tick: 980, commands: [{ seq: 911 }] })
  check.frame(frame(982, 0))
  check.frame(frame(984, 1))
  assert.equal(check.confirmedAt, undefined)
  check.sent({ tick: 984, commands: [{ seq: 2 }] })
  for (let tick = 986; tick < 1010; tick += 2) check.frame(frame(tick, 1))
  assert.equal(check.confirmedAt, undefined)
  check.frame(frame(1010, 3))
  assert.equal(check.confirmedAt, 1010)
})

test('a new stream, countdown or end of play invalidates the pending command', () => {
  for (const boundary of [frame(484, 0), frame(484, 11, 'countdown', 500), frame(484, 11, 'over')]) {
    const check = new LiveInput()
    check.frame(frame(482, 10))
    check.sent({ tick: 482, commands: [{ seq: 11 }] })
    check.frame(boundary)
    check.frame(frame(502, 12))
    assert.equal(check.confirmedAt, undefined)
    check.sent({ tick: 502, commands: [{ seq: 13 }] })
    check.frame(frame(504, 13))
    assert.equal(check.confirmedAt, 504)
  }
})
