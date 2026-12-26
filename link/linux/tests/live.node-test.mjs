import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { clearlyOther, createLive, reader } from '../live.mjs'

const ID = 'win_abcdefgh'
const message = (kind, data) => {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data))
  const head = Buffer.alloc(5)
  head.write(kind)
  head.writeUInt32BE(body.length, 1)
  return Buffer.concat([head, body])
}
const soon = () => new Promise((done) => setTimeout(done, 20))

function setUp(over = {}) {
  const made = [], said = [], pictures = [], notes = []
  const shown = { title: 'Home', width: 700, height: 520, minimized: false, alone: true, ...over }
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), killed: false, wrote: [] })
    child.stdin = Object.assign(new EventEmitter(), { write: (text) => child.wrote.push(text) })
    child.kill = () => { child.killed = true }
    child.out = (kind, data) => child.stdout.emit('data', message(kind, data))
    made.push(child)
    return child
  }
  const live = createLive({ window: () => shown, say: (m) => said.push(m), picture: (d) => { pictures.push(d) }, note: (t) => notes.push(t), spawn, quietMs: 0 })
  return { live, made, said, pictures, notes }
}
const give = (child, original = [750, 570]) => {
  child.out('S', { token: 'kept' })
  child.out('V', { codec: 'vp8', width: original[0], height: original[1], original })
}

test('messages of the helper, cut anywhere', () => {
  const heard = []
  const read = reader((kind, data) => heard.push([kind, data.toString()]))
  const all = Buffer.concat([message('S', { a: 1 }), message('P', Buffer.from('xyz'))])
  for (const byte of all) read(Buffer.from([byte]))
  assert.deepEqual(heard, [['S', '{"a":1}'], ['P', 'xyz']])
})

test('captured only while watched, and pictures carry the window', () => {
  const { live, made, said, pictures } = setUp()
  assert.equal(made.length, 0)
  live.watch(ID)
  give(made[0])
  made[0].out('P', Buffer.alloc(12, 1))
  assert.deepEqual(said, [{ type: 'video', window: ID, codec: 'vp8', width: 750, height: 570 }])
  assert.equal(pictures[0].toString('latin1', 0, 12), ID)
  assert.equal(pictures[0].length, 24)
  live.unwatch(ID)
  assert.equal(made[0].killed, true)
  // What was on its way goes nowhere.
  made[0].out('P', Buffer.alloc(12, 1))
  assert.equal(pictures.length, 1)
})

test('stopping agents, unsharing and a lost connection end the capture', () => {
  const { live, made } = setUp()
  live.watch(ID)
  give(made[0])
  live.pause(true)
  assert.equal(made[0].killed, true)
  live.watch(ID)
  assert.equal(made.length, 1)
  live.pause(false)
  // The same window: GNOME need not ask again.
  assert.deepEqual(made[1].wrote, ['{"token":"kept"}\n'])
  live.update([])
  assert.equal(made[1].killed, true)
  live.watch(ID)
  live.clear()
  assert.equal(made[2].killed, true)
})

test('after a no, GNOME is not asked again until the person wants it', () => {
  const { live, made, said, notes } = setUp()
  live.watch(ID)
  made[0].out('E', { why: 'GNOME did not give a window.', refused: true })
  made[0].emit('close')
  live.whole(ID)
  live.unwatch(ID)
  live.watch(ID)
  live.update([{ id: ID, minimized: false }])
  assert.equal(made.length, 1)
  assert.deepEqual(said.at(-1), { type: 'gone', window: ID })
  assert.match(notes.join('\n'), /Type v/)
  live.retry()
  assert.equal(made.length, 2)
  live.clear()
})

test('a picture of clearly another window is not shown', () => {
  const { live, made, said, pictures } = setUp()
  live.watch(ID)
  give(made[0], [410, 666])
  made[0].out('P', Buffer.alloc(12, 1))
  assert.equal(made[0].killed, true)
  assert.equal(pictures.length, 0)
  assert.deepEqual(said, [{ type: 'gone', window: ID }])
  const window = { width: 700, height: 520 }
  for (const size of [[750, 570], [700, 520], [1500, 1140], [875, 650]]) assert.equal(clearlyOther(size, window), false, String(size))
  for (const size of [[410, 666], [1280, 768], [400, 300]]) assert.equal(clearlyOther(size, window), true, String(size))
})

test('one question at a time, and none while an agent acts', async () => {
  let acting = true
  const made = []
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() {} })
    child.stdin = Object.assign(new EventEmitter(), { write() {} })
    made.push(child)
    return child
  }
  const live = createLive({ window: () => ({ title: 'A', width: 1, height: 1, minimized: false, alone: true }), say() {}, picture() {}, note() {}, spawn, busy: () => acting })
  live.watch('win_aaaaaaaa')
  live.watch('win_bbbbbbbb')
  assert.equal(made.length, 0)
  acting = false
  await new Promise((done) => setTimeout(done, 550))
  await soon()
  assert.equal(made.length, 1)
  made[0].stdout.emit('data', message('S', { token: '' }))
  assert.equal(made.length, 2)
  live.clear()
})
