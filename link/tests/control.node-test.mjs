import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createControl } from '../control.mjs'
import { makeKey, pageSide } from '../sealed.mjs'

const tick = () => new Promise((r) => setTimeout(r, 15))
/** The app with a window W of 1000x500 at 100,100, hands that note what they do, and a page that speaks to it. */
function setUp() {
  const s = { on: true, time: 1_000_000, open: true, under: true, front: true, person: false, yes: true, asked: [], did: [], said: new Map(), ended: [], held: [], states: [], looks: [], seen: [] }
  const note = (name) => (...a) => { s.did.push([name, ...a]) }
  s.control = createControl({
    key: makeKey(), on: () => s.on, target: (w) => (s.open && /^W/.test(w) ? { handle: 1, pid: 2, title: 'budget', app: 'EXCEL.EXE', minimized: false } : s.open && w === 'S' ? { handle: 0, pid: 0, title: 'Whole screen', app: '', minimized: false, screen: { x: 0, y: 0, width: 2000, height: 1000 } } : undefined), keyOf: () => 'the key', onSee: (w) => s.seen.push([w, s.control.sees(w)]),
    ask: async (q) => { s.asked.push(q); return typeof s.yes === 'function' ? s.yes(q) : s.yes }, hold: async (on) => { s.held.push(on) },
    hands: { start() {}, person: () => s.person, frame: () => ({ x: 100, y: 100, width: 1000, height: 500 }), under: () => s.under, front: () => s.front, move: note('move'), down: note('down'), wheel: note('wheel'), text: note('text'), key: note('key'), letGo: note('letGo') },
    say: (view, data) => s.said.set(view, [...(s.said.get(view) ?? []), data]), end: (view) => s.ended.push(view), onChange: (now, why) => s.states.push(now ? now.window : why),
    clock: () => s.time, every: (run) => { s.looks.push(run); return () => { s.looks = s.looks.filter((r) => r !== run) } },
  })
  s.page = async (id, key, window = 'W', change = {}) => {
    const p = { id, send: (m) => s.control.heard(id, window, JSON.stringify(m)), last: () => s.said.get(id)?.at(-1) }
    const side = await pageSide(key, change.window ?? window)
    await p.send(side.hi)
    if (p.last()?.t !== 'app') return p
    const c = await side.answer(p.last())
    Object.assign(p, { number: c.number, seal: c.seal, open: c.open, me: c.me, does: async (e) => p.send(await c.seal(e)) })
    await p.send({ ...c.me, ...change.me })
    await tick()
    return p
  }
  return s
}
const click = { k: 'down', b: 0, x: 0.5, y: 0.5, w: 1600, h: 800 }

test('the person allows a browser once, by a number that is the same on both sides; then its clicks reach the window', async () => {
  const s = setUp()
  const key = await makeKey()
  const a = await s.page('a', key)
  assert.equal(s.asked[0].number, a.number)
  assert.match(a.number, /^\d{3} \d{3}$/)
  assert.deepEqual(await a.open(a.last()), { k: 'on' })
  await a.does(click)
  await a.does({ k: 'text', text: 'hé' })
  await a.does({ k: 'key', key: 'ctrl+s' })
  assert.deepEqual(s.did, [['move', { x: 600, y: 350 }], ['down', 0, []], ['text', 'hé'], ['key', 's', ['ctrl']]])
  assert.deepEqual([s.held, s.states], [[true], ['W']])
  await a.does({ k: 'back' })
  assert.deepEqual([s.did.at(-1), s.held, s.states], [['letGo'], [true, false], ['W', 'back']])
  await a.does(click)
  assert.equal(s.did.at(-1)[0], 'letGo')
  s.control.gone('a')
  await s.page('b', key)
  assert.deepEqual([s.asked.length, s.states.at(-1)], [1, 'W'])
  s.control.gone('b')
  s.time += 13 * 3_600_000
  await s.page('c', key)
  assert.equal(s.asked.length, 2)
})

test('each of the four conditions alone keeps the page out', async () => {
  const key = await makeKey()
  const refused = async (change, page = {}) => {
    const s = setUp()
    Object.assign(s, change)
    await s.page('a', key, page.window ?? 'W', page)
    assert.deepEqual([s.did, s.states, s.ended], [[], [], ['a']], JSON.stringify([change, page]))
    return s
  }
  await refused({ on: false })
  await refused({}, { window: 'X' })
  assert.equal((await refused({ yes: false })).said.get('a').at(-1).why, 'refused')
  // Somebody who has the public key of an allowed browser, but not the key itself.
  const s = setUp()
  const good = await s.page('a', key)
  s.control.gone('a')
  await s.page('b', await makeKey(), 'W', { me: { key: good.me.key } })
  await s.page('c', key, 'W', { me: { take: { t: 'x', d: 'AAAA' } } })
  assert.deepEqual([s.asked.length, s.ended.slice(-2), s.states.length], [1, ['b', 'c'], 2])
})

test('the service cannot move control to another window, repeat, change or leave out a message', async () => {
  const key = await makeKey()
  const start = async () => { const s = setUp(); return { s, p: await s.page('a', key) } }
  for (const bad of [async (p) => { const m = await p.seal(click); await p.send(m); await p.send(m) }, async (p) => { await p.seal({ k: 'text', text: 'lost' }); await p.does(click) }, async (p) => { const m = await p.seal(click); await p.send({ ...m, d: `${m.d.slice(0, 8)}${m.d[8] === 'A' ? 'B' : 'A'}${m.d.slice(9)}` }) }, (p) => p.send(click), (p) => p.does({ k: 'run' }), (p) => p.does({ ...click, x: 1.5 }), (p) => p.does({ k: 'text', text: 'x'.repeat(4000) }), (p) => p.send({ t: 'x', d: 'A'.repeat(5000) })]) {
    const { s, p } = await start()
    await bad(p)
    await tick()
    assert.deepEqual([s.ended, s.states.at(-1), s.did.at(-1), s.held.at(-1)], [['a'], 'broken', ['letGo'], false])
  }
  const s = setUp()
  await s.page('a', key, 'W', { window: 'W2' })
  assert.deepEqual([s.asked, s.ended], [[], ['a']])
})

test('nothing lands outside the window, in one of another size, or while the person is at the computer', async () => {
  const s = setUp()
  const p = await s.page('a', await makeKey())
  const none = async (change, e, back) => { Object.assign(s, change); await p.does(e); Object.assign(s, back); assert.deepEqual(s.did.filter(([n]) => n !== 'letGo'), [], JSON.stringify(change)) }
  await none({ under: false }, click, { under: true })
  await none({ front: false }, click, { front: true })
  await none({ front: false }, { k: 'text', text: 'pw' }, { front: true })
  await none({}, { ...click, w: 800, h: 800 })
  for (const key of ['win+r', 'alt+Tab', 'ctrl+Escape', 'ctrl+alt+Delete']) await none({}, { k: 'key', key })
  await none({ person: true }, click, { person: false })
  s.time += 1_900
  await none({}, click)
  s.time += 200
  await p.does(click)
  assert.deepEqual(s.did.at(-1), ['down', 0, []])
})

test('somebody in between cannot begin again and again until the number fits', async () => {
  const s = setUp()
  s.yes = false
  const key = await makeKey()
  let answered = 0
  for (let i = 0; i < 40; i++) {
    const side = await pageSide(key, 'W')
    await s.control.heard(`v${i}`, 'W', JSON.stringify(side.hi))
    if (s.said.get(`v${i}`).at(-1).t === 'app') answered++
    // Going on to the end, or just leaving, gives no try back.
    if (i % 2) s.control.gone(`v${i}`)
    else if (s.said.get(`v${i}`).at(-1).t === 'app') { const c = await side.answer(s.said.get(`v${i}`).at(-1)); await s.control.heard(`v${i}`, 'W', JSON.stringify(c.me)); await tick() }
  }
  assert.equal(answered, 5)
  assert.equal(s.asked.length, 1)
  s.time += 61_000
  s.yes = true
  await s.page('later', key)
  assert.equal(s.states.at(-1), 'W')
})

test('a fast mouse loses moves and not the control, and a button does not stay down when the page is silent', async () => {
  const s = setUp()
  const p = await s.page('a', await makeKey())
  for (let i = 0; i < 300; i++) await p.does({ k: 'move', x: 0.5, y: 0.5, w: 1600, h: 800 })
  await p.does(click)
  assert.deepEqual([s.ended, s.did.at(-1)[0]], [[], 'down'])
  assert.ok(s.did.length < 130)
  s.time += 2_000
  s.looks[0]()
  assert.equal(s.did.at(-1)[0], 'down')
  s.time += 1_100
  s.looks[0]()
  assert.deepEqual([s.did.at(-1), s.control.now()], [['letGo'], 'W'])
})

test('one person at a time, and every way to end lets go of all', async () => {
  const s = setUp()
  const key = await makeKey()
  await s.page('a', key)
  await s.page('b', key)
  assert.equal(s.said.get('b').at(-1).why, 'busy')
  assert.deepEqual(s.ended, ['b'])
  const ends = [['closed', () => { s.open = false; s.looks[0]() }], ['off', () => { s.on = false; s.looks[0]() }], ['idle', () => { s.time += 121_000; s.looks[0]() }], ['gone', () => s.control.gone('c')], ['locked', () => s.control.pause('locked')], ['stopped', () => s.control.stop()]]
  s.control.gone('a')
  for (const [why, end] of ends) {
    Object.assign(s, { open: true, on: true, did: [] })
    await s.page('c', key)
    assert.equal(s.control.now(), 'W')
    end()
    assert.deepEqual([s.states.at(-1), s.did, s.held.at(-1), s.control.now(), s.looks.length], [why, [['letGo']], false, undefined, 0])
    s.control.gone('c')
  }
  assert.equal(s.asked.length, 1)
  // Stop forgets the browsers.
  s.yes = false
  await s.page('d', key)
  assert.equal(s.asked.length, 2)
  // And after a refusal nobody can go on asking.
  await s.page('e', key)
  assert.equal(s.asked.length, 2)
})

test('a whole screen is seen only by a browser the person allowed for that, and controlled only with the switch', async () => {
  const s = setUp()
  const key = await makeKey()
  await s.page('w', key)
  s.control.gone('w')
  s.on = false
  s.yes = false
  const no = await s.page('no', key, 'S')
  assert.deepEqual([s.asked.length, s.asked[1].screen, no.last(), s.control.sees('S')], [2, true, { t: 'no', why: 'refused' }, false])
  s.time += 120_000
  s.yes = true
  const a = await s.page('a', key, 'S')
  assert.deepEqual([await a.open(a.last()), s.control.sees('S'), s.seen.at(-1)], [{ k: 'see', key: 'the key' }, true, ['S', true]])
  await a.does(click)
  assert.deepEqual(s.did.filter(([what]) => what === 'down'), [])
  await a.does({ k: 'take' })
  await tick()
  assert.deepEqual(await a.open(a.last()), { k: 'off', why: 'off' })
  s.on = true
  await a.does({ k: 'take' })
  await tick()
  assert.deepEqual(await a.open(a.last()), { k: 'on' })
  await a.does({ ...click, w: 2000, h: 1000 })
  assert.deepEqual(s.did.at(-2), ['move', { x: 1000, y: 500 }])
  await a.does({ k: 'back' })
  assert.equal(s.control.sees('S'), true)
  s.control.close('S')
  assert.deepEqual([s.control.sees('S'), s.seen.at(-1), s.ended.at(-1), a.last()], [false, ['S', false], 'a', { t: 'no', why: 'closed' }])
})
