import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { makeKey, pageSide } from '../../sealed.mjs'
import { createScreen } from '../screen.mjs'

const tick = () => new Promise((done) => setTimeout(done, 20))
const message = (kind, data) => {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data))
  const head = Buffer.alloc(5)
  head.write(kind)
  head.writeUInt32BE(body.length, 1)
  return Buffer.concat([head, body])
}

async function setUp({ hands = true, yes = true } = {}) {
  const s = { said: [], pictures: [], asked: [], held: [], wrote: [], killed: 0 }
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => { s.killed++ } })
  child.stdin = Object.assign(new EventEmitter(), { write: (text) => s.wrote.push(text.trim()) })
  s.out = (kind, data) => child.stdout.emit('data', message(kind, data))
  s.screen = createScreen({
    say: (m) => s.said.push(m), picture: (d) => { s.pictures.push(d) }, note() {}, onChange() {}, spawn: () => child,
    ask: async (q) => { s.asked.push(q); return yes }, hold: async (on) => { s.held.push(on) },
  })
  const shared = s.screen.share()
  s.out('S', { width: 1280, height: 800, hands })
  s.why = await shared
  s.id = s.screen.list()[0].id
  /** One browser, up to where the person answered. */
  s.page = async (view) => {
    const side = await pageSide(await makeKey(), s.id)
    const mine = () => s.said.filter((m) => m.view === view && m.data).map((m) => JSON.parse(m.data))
    const send = (m) => s.screen.heard(view, s.id, JSON.stringify(m))
    await send(side.hi)
    const c = await side.answer(mine().at(-1))
    await send(c.me)
    await tick()
    // Sealed messages open only in the order they came.
    let read = mine().findIndex((m) => m.t === 'x')
    const next = async () => c.open(mine()[read++])
    return { last: () => mine().at(-1), next, does: async (e) => { await send(await c.seal(e)); await tick() } }
  }
  return s
}
const picture = Buffer.concat([Buffer.from([1]), Buffer.alloc(8), Buffer.from('the screen')])

test('nothing of the screen is captured before a browser is allowed, and only that browser can open the picture', async () => {
  const s = await setUp()
  assert.deepEqual([s.why, s.wrote], ['', ['{"screen": true}']])
  s.screen.watch(s.id)
  assert.deepEqual([s.wrote.length, s.said.at(-1).type], [1, 'gone'])
  s.screen.unwatch(s.id)
  const a = await s.page('a')
  const { k, key } = await a.next()
  assert.deepEqual([k, s.wrote.at(-1), s.asked.length], ['see', 'on', 1])
  s.out('V', { codec: 'vp8', width: 1280, height: 800 })
  s.out('P', picture)
  const sent = s.pictures[0]
  assert.equal(sent.includes('the screen'), false)
  const sealed = sent.subarray(21)
  const plain = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), sealed.subarray(0, 12)).setAuthTag(sealed.subarray(-16)).update(sealed.subarray(12, -16))
  assert.equal(plain.toString(), 'the screen')
  s.screen.gone('a')
  assert.equal(s.wrote.at(-1), 'off')
})

test('its mouse and keys arrive, agents wait, and the person at the computer comes first', async () => {
  const s = await setUp()
  const a = await s.page('a')
  await a.does({ k: 'take' })
  assert.deepEqual([s.held, s.wrote.at(-1)], [[true], 'hands'])
  await a.does({ k: 'down', b: 2, x: 0.5, y: 0.5, w: 1280, h: 800, m: ['ctrl'] })
  await a.does({ k: 'up', x: 0.5, y: 0.5, w: 1280, h: 800 })
  await a.does({ k: 'text', text: 'H€' })
  assert.deepEqual(s.wrote.slice(3), ['["move",640,400]', '["key",65507,true]', '["button",273,true]', '["move",640,400]', '["button",273,false]', '["key",65507,false]',
    '["key",72,true]', '["key",72,false]', '["key",16785580,true]', '["key",16785580,false]'])
  // Whoever controls it could press y in the terminal for the next browser, so that one is not even asked about.
  await s.page('b')
  assert.equal(s.asked.length, 1)
  const before = s.wrote.length
  s.out('U', {})
  await a.does({ k: 'text', text: 'x' })
  assert.equal(s.wrote.length, before)
  s.screen.stop()
  assert.deepEqual([s.killed, s.held.at(-1), s.screen.list()], [1, false, []])
})

test('a no, only looking, and a window instead of the screen', async () => {
  const no = await setUp({ yes: false })
  assert.equal((await no.page('a')).last().why, 'refused')
  assert.equal(no.wrote.includes('on'), false)
  const s = await setUp({ hands: false })
  const a = await s.page('a')
  await a.does({ k: 'take' })
  assert.deepEqual([(await a.next()).k, await a.next(), s.held], ['see', { k: 'off', why: 'off' }, []])
  s.screen.heard('w', 'win_aaaaaaaa', '{}')
  assert.deepEqual(JSON.parse(s.said.at(-2).data), { t: 'no', why: 'screen' })
  // The person pressed Stop in the top bar of GNOME.
  s.out('E', { why: 'It was ended in GNOME.' })
  assert.deepEqual(s.screen.list(), [])
})
