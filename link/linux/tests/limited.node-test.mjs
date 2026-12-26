import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createActing, Refused } from '../../acting.mjs'
import { createShares } from '../../shares.mjs'
import { createLimitedDesktop, createPartsOnly, windowsOf } from '../limited.mjs'

const w = (window_id, pid, title, app_name = 'gnome-text-editor') => ({ window_id, pid, title, app_name, width: 700, height: 500 })

test('a program is known only while it has one window, so a share never moves to another window', async () => {
  let found = [w(65536, 1, 'mine'), w(131072, 2, 'sh', 'ptyxis'), w(196608, 3, 'Main stage', 'gnome-shell')]
  const desktop = createLimitedDesktop({ list: async () => found, program: () => 'gnome-text-editor' })
  const shares = createShares({ look: desktop.look, onChange() {} })
  await desktop.refresh()
  assert.deepEqual(desktop.list().map((x) => x.title), ['mine'])
  assert.equal(shares.tick(65536, ''), true)
  // A second window opens, then the first one closes: its number means the other window now.
  found = [w(65536, 1, 'mine'), w(65537, 1, 'my bank')]
  await desktop.refresh()
  shares.refresh()
  assert.equal(shares.list().length, 0)
  assert.deepEqual(desktop.several(), ['gnome-text-editor'])
  found = [w(65536, 1, 'my bank')]
  await desktop.refresh()
  shares.refresh()
  assert.equal(shares.list().length, 0)
})

test('reading and pressing work without pictures, and keys are refused in words', async () => {
  const asked = []
  const driver = { stop() {}, async call(name, args) {
    asked.push([name, args])
    if (name === 'press_key') return { isError: true, content: [], structuredContent: { code: 'background_unavailable' } }
    return { content: [], structuredContent: { snapshot_id: 's1', tree_markdown: '- [0] Window "a"\n    - [1] Button "Save"' } }
  } }
  const acting = createActing({ driver: createPartsOnly({ driver }), pictures: false, target: () => ({ handle: 1, pid: 2, title: 't', app: 'a', minimized: false, width: 10, height: 10 }),
    toPicture: () => assert.fail('no picture'), mayFront: () => false, mayPaste: () => false, clipboard: () => undefined, dialogs: () => [], onAct() {}, wait: async () => {} })
  const read = await acting.act('w', { do: 'read' })
  assert.match(read.text, /Button "Save"/)
  assert.equal(read.picture, undefined)
  assert.equal(asked[0][1].include_screenshot, false)
  assert.match((await acting.act('w', { do: 'click', part: 1 })).note, /computer_read/)
  await assert.rejects(acting.act('w', { do: 'key', key: 'Return' }), (e) => e instanceof Refused && /by its number/.test(e.message))
})

test('the list is asked for once at a time, and a second time when it fails', async () => {
  let open = 0, asked = 0
  const list = windowsOf({ async call() {
    asked += 1
    if (open > 0 || asked === 1) return { isError: true, content: [] }
    open += 1
    await new Promise((r) => setTimeout(r, 5))
    open -= 1
    return { content: [], structuredContent: { windows: [asked] } }
  } })
  assert.deepEqual(await Promise.all([list(), list(), list()]), [[2], [2], [2]])
  assert.deepEqual(await list(), [3])
  await assert.rejects(windowsOf({ call: async () => ({ isError: true, content: [] }) })())
})
