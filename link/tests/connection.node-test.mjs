import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { serviceAddress } from '../address.mjs'
import { createConnection } from '../connection.mjs'

test('the key never goes to another computer in the clear', () => {
  for (const [typed, origin] of [['127.0.0.1:3090', 'http://127.0.0.1:3090'], ['http://localhost:3090/#key=x', 'http://localhost:3090'], ['box.tail1.ts.net', 'https://box.tail1.ts.net'], [' https://a.test/ ', 'https://a.test']])
    assert.deepEqual(serviceAddress(typed), { origin })
  for (const typed of ['http://192.168.0.4:3090', 'http://127.0.0.1.evil.test', 'http://localhost.evil.test', 'ftp://127.0.0.1', 'https://me:pw@a.test', '']) assert.ok(serviceAddress(typed).problem, typed)
})

test('it connects again, waiting longer each time, until the computer is removed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const made = []
  class Fake extends EventEmitter {
    readyState = 0
    bufferedAmount = 0
    constructor(url, options) { super(); this.url = url; this.options = options; made.push(this) }
    send(m) { (this.sent ??= []).push(m) }
    terminate() { this.emit('close', 1006) }
    close() {}
  }
  const states = []
  const c = createConnection({ WebSocket: Fake, origin: 'https://a.test', key: 'lnk_x', onMessage() {}, onState: (s) => states.push(s) })
  assert.equal(made[0].url, 'wss://a.test/v1/computers/socket')
  assert.equal(made[0].options.headers.authorization, 'Bearer lnk_x')
  made[0].emit('close', 1006)
  t.mock.timers.tick(1000)
  assert.equal(made.length, 2)
  made[1].emit('close', 1006)
  t.mock.timers.tick(1000)
  assert.equal(made.length, 2)
  t.mock.timers.tick(1000)
  assert.equal(made.length, 3)
  made[2].readyState = 1
  made[2].emit('open')
  c.say({ type: 'x' })
  assert.deepEqual(made[2].sent, ['{"type":"x"}'])
  made[2].bufferedAmount = 5 * 1024 * 1024
  assert.equal(c.picture(Buffer.alloc(1)), false)
  // The line went silent: it is ended and opened again.
  t.mock.timers.tick(50_000)
  t.mock.timers.tick(1000)
  assert.equal(made.length, 4)
  made[3].emit('close', 4001)
  t.mock.timers.tick(120_000)
  assert.equal(made.length, 4)
  assert.equal(states.at(-1), 'removed')
})
