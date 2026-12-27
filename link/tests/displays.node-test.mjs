import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import { test } from 'node:test'
import { createDisplays } from '../displays.mjs'

const ONE = { display: '1', source: 'screen:1:0', title: 'Whole screen', bounds: { x: 0, y: 0, width: 10, height: 10 } }

test('a screen is sealed with its own key, and goes when its display does or nobody watched for an hour', () => {
  let time = 0
  const d = createDisplays({ onChange() {}, now: () => time })
  d.tick(ONE)
  const [{ id }] = d.list()
  const open = (sealed) => {
    const c = createDecipheriv('aes-256-gcm', Buffer.from(d.keyOf(id), 'base64'), sealed.subarray(0, 12))
    c.setAuthTag(sealed.subarray(-16))
    return Buffer.concat([c.update(sealed.subarray(12, -16)), c.final()]).toString()
  }
  const [a, b] = [d.seal(id, Buffer.from('picture')), d.seal(id, Buffer.from('picture'))]
  assert.deepEqual([open(a), open(b), a.equals(b)], ['picture', 'picture', false])
  time = 59 * 60_000
  d.refresh([id], [ONE])
  time += 59 * 60_000
  d.refresh([], [ONE])
  assert.equal(d.has(id), true)
  time += 2 * 60_000
  d.refresh([], [ONE])
  assert.equal(d.has(id), false)
  d.tick(ONE)
  d.refresh([], [])
  assert.deepEqual([d.list(), d.seal(id, Buffer.alloc(1))], [[], undefined])
})
