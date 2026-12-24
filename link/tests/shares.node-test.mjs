import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createShares } from '../shares.mjs'
import { createWatching } from '../watching.mjs'

function desk() {
  const windows = new Map([[11, { pid: 1, exe: 'EXCEL.EXE', title: 'budget', minimized: false }], [22, { pid: 2, exe: 'OUTLOOK.EXE', title: 'Inbox', minimized: false }]])
  const seen = { changes: 0 }
  const look = (h) => (windows.has(h) ? { open: true, ...windows.get(h) } : { open: false, pid: 0, exe: null, title: '', minimized: false })
  const shares = createShares({ look, onChange: () => { seen.changes++ } })
  return { windows, shares, seen }
}

test('nothing is shared until it is ticked, and only that', () => {
  const { shares } = desk()
  assert.deepEqual(shares.list(), [])
  assert.equal(shares.tick(11, 'window:11:0'), true)
  assert.deepEqual(shares.list().map((w) => w.app), ['EXCEL.EXE'])
  assert.match(shares.list()[0].id, /^win_[a-z0-9]{8}$/)
  assert.equal(shares.source('win_00000000'), undefined)
  assert.equal(shares.tick(99, 'window:99:0'), false)
})

test('a window that was closed is not shared any more, nor another program that got its number', () => {
  for (const change of [(w) => w.delete(11), (w) => w.set(11, { pid: 7, exe: 'KeePass.exe', title: 'Passwords', minimized: false }), (w) => w.set(11, { pid: 1, exe: 'other.exe', title: 'x', minimized: false })]) {
    const { shares, windows } = desk()
    shares.tick(11, 'window:11:0')
    const { id } = shares.list()[0]
    change(windows)
    assert.equal(shares.source(id), undefined)
    assert.deepEqual(shares.list(), [])
  }
})

test('a share that ends and is ticked again gets another id', () => {
  const { shares } = desk()
  shares.tick(11, 's')
  const first = shares.list()[0].id
  shares.stop()
  assert.deepEqual(shares.list(), [])
  shares.tick(11, 's')
  assert.notEqual(shares.list()[0].id, first)
})

test('a watched window: started, paused while minimized, tried again when the capture ends, over when it is not shared', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { shares, windows } = desk()
  const did = []
  const watching = createWatching({ source: shares.source, start: (_id, s) => did.push(`start ${s}`), end: () => did.push('end'), whole: () => did.push('whole'), gone: () => did.push('gone'), onChange() {} })
  shares.tick(11, 'excel')
  const { id } = shares.list()[0]
  watching.watch('win_notshared')
  assert.deepEqual(did.splice(0), ['gone'])
  watching.update(shares.list())
  assert.deepEqual(watching.ids(), [])
  watching.watch(id)
  watching.watch(id)
  assert.deepEqual(did.splice(0), ['start excel', 'whole'])
  windows.get(11).minimized = true
  shares.refresh()
  watching.update(shares.list())
  windows.get(11).minimized = false
  shares.refresh()
  watching.update(shares.list())
  assert.deepEqual(did.splice(0), ['end', 'start excel'])
  watching.ended(id)
  t.mock.timers.tick(2000)
  assert.deepEqual(did.splice(0), ['gone', 'start excel'])
  shares.stop()
  watching.update(shares.list())
  assert.deepEqual(did.splice(0), ['end'])
  assert.deepEqual(watching.ids(), [])
})
