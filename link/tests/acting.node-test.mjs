import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createActing, parseKey, Refused, tidy } from '../acting.mjs'
import { createTwice, createUse, readInput } from '../person.mjs'
import { createQuiet } from '../quiet.mjs'
import { createShares } from '../shares.mjs'

const PNG = Buffer.from('png').toString('base64')
/** A driver that notes what it is told. `answer` may give another answer, or a promise. */
function setUp({ answer = () => undefined, front = true, paste = false, deaf = false, keys } = {}) {
  const windows = new Map([[11, { pid: 1, exe: 'EXCEL.EXE', title: 'budget', minimized: false, width: 2000, height: 1000 }]])
  const calls = []
  const parts = []
  let broken = 0
  let typed = 0
  let owned = []
  const shares = createShares({ look: (h) => (windows.has(h) ? { open: true, ...windows.get(h) } : { open: false, pid: 0, exe: null, title: '', minimized: false }), dialogsOf: () => owned, onChange() {} })
  shares.tick(11, 's')
  const id = shares.list()[0].id
  const did = []
  const board = { n: 7 }
  let time = 0
  const acting = createActing({
    driver: {
      async call(name, args) {
        calls.push([name, args])
        if (name === 'type_text' && (!deaf || args.delivery_mode)) typed++
        return (await answer(name, args)) ?? { structuredContent: { snapshot_id: 's7', tree_markdown: '- [3] Edit "Name"' }, content: [{ type: 'image', data: typed ? Buffer.from(`png${typed}`).toString('base64') : PNG }] }
      },
      stop: () => { broken++ },
    },
    target: shares.target, mayFront: () => front, mayPaste: () => paste, clipboard: () => board.n, wait: async (ms) => { time += ms }, clock: () => time,
    toPicture: (_png, _largest, part) => { parts.push(part); return ({ data: PNG, width: 1000, height: 500, from: { width: 2000, height: 1000 } }) },
    ...(keys ? { keys } : {}),
    dialogs: () => { shares.refresh(); return shares.list().filter((w) => w.parent) },
    onAct: (_busy, what) => { if (what) did.push(what) },
  })
  return { time: () => time, board, acting, shares, windows, calls, parts, id, did, broken: () => broken, own: (list) => { owned = list; for (const { handle } of list) windows.set(handle, { pid: 1, exe: 'EXCEL.EXE', title: 'Save as', minimized: false, width: 300, height: 200 }) } }
}
const acts = (calls) => calls.filter(([name]) => name !== 'get_window_state')

test('only a shared window is read or used, and the driver hears nothing about others', async () => {
  const { acting, shares, windows, calls, id } = setUp()
  for (const a of [{ do: 'read' }, { do: 'click', x: 1, y: 1 }, { do: 'type', text: 'x' }, { do: 'key', key: 'a' }, { do: 'scroll', dy: 1 }]) await assert.rejects(acting.act('win_00000000', a), Refused)
  windows.set(11, { pid: 9, exe: 'KeePass.exe', title: 'Passwords', minimized: false })
  await assert.rejects(acting.act(id, { do: 'read' }), Refused)
  assert.deepEqual([calls, shares.list()], [[], []])
})

test('only the known actions, and nothing the agent adds, reach the driver', async () => {
  const { acting, calls, id } = setUp()
  await acting.act(id, { do: 'read' })
  for (const a of [{ do: 'launch_app' }, { do: 'constructor' }, { do: 'click', part: '3' }, { do: 'click' }, { do: 'click', x: 1000, y: 1 }, { do: 'type', text: 'a\u001b' }, { do: 'type', text: '' }, { do: 'scroll', dy: 0 }]) await assert.rejects(acting.act(id, a), Refused)
  assert.deepEqual(acts(calls), [])
  await acting.act(id, { do: 'click', x: 100, y: 50, pid: 4, window_id: 22, scope: 'desktop', delivery_mode: 'foreground' })
  await acting.act(id, { do: 'click', part: 3 })
  assert.deepEqual(acts(calls), [['click', { pid: 1, window_id: 11, x: 200, y: 100 }], ['click', { pid: 1, window_id: 11, element_token: 's7:3' }]])
})

test('zoom cuts the part out of the whole picture, and positions stay those of the picture before', async () => {
  const { acting, calls, parts, id } = setUp()
  await assert.rejects(acting.act(id, { do: 'zoom', x: 0, y: 0, width: 100, height: 100 }), /Look at the window first/)
  await acting.act(id, { do: 'read' })
  for (const a of [{ x: 950, y: 0, width: 100, height: 50 }, { x: 0, y: 0, width: 5, height: 50 }, { x: 0, y: 0 }]) await assert.rejects(acting.act(id, { do: 'zoom', ...a }), Refused)
  assert.ok((await acting.act(id, { do: 'zoom', x: 100, y: 50, width: 300, height: 100 })).picture)
  assert.deepEqual(parts.at(-1), { x: 200, y: 100, width: 600, height: 200 })
  await acting.act(id, { do: 'click', x: 900, y: 50 })
  assert.deepEqual(acts(calls), [['click', { pid: 1, window_id: 11, x: 1800, y: 100 }]])
})

test('keys that leave the window are refused', () => {
  for (const key of ['win+r', 'super', 'meta+e', 'alt+Tab', 'alt+shift+tab', 'alt+Escape', 'ctrl+Escape', 'ctrl+shift+Escape', 'ctrl+alt+Delete', 'ctrl+alt+s', 'ctrl+', '', undefined, 'printscreen']) assert.throws(() => parseKey(key), Refused, String(key))
  assert.deepEqual(parseKey('ctrl+shift+Tab'), { key: 'tab', modifiers: ['ctrl', 'shift'] })
  assert.deepEqual(parseKey('Return'), { key: 'return', modifiers: [] })
})

test('a window comes to the front only when it has to, and the person allows it', async () => {
  const answer = (name, args) => (name === 'press_key' && !args.delivery_mode ? { isError: true, structuredContent: { code: 'background_unavailable' }, content: [] } : undefined)
  const yes = setUp({ answer })
  await yes.acting.act(yes.id, { do: 'key', key: 'Tab' })
  assert.deepEqual(acts(yes.calls).map(([, a]) => a.delivery_mode), [undefined, 'foreground'])
  const no = setUp({ answer, front: false })
  await assert.rejects(no.acting.act(no.id, { do: 'key', key: 'Tab' }), /does not allow/)
  assert.equal(acts(no.calls).length, 1)
})

test('a program that drops letters in the background gets them in front, all of them and once', async () => {
  const table = 'Month\tSales\nJan\t5'
  const heard = setUp()
  await heard.acting.act(heard.id, { do: 'type', text: table })
  assert.deepEqual(acts(heard.calls).map(([, a]) => [a.text, a.delivery_mode]), [['Month', undefined], ['\tSales\nJan\t5', undefined]])
  const { acting, calls, id } = setUp({ deaf: true })
  await acting.act(id, { do: 'type', text: table })
  await acting.act(id, { do: 'type', text: 'more' })
  assert.deepEqual(acts(calls).map(([, a]) => [a.text, a.delivery_mode]), [['Month', undefined], [table, 'foreground'], ['more', 'foreground']])
  const wrote = []
  const real = setUp({ deaf: true, keys: async (w, text, check) => { check(); wrote.push([w.handle, text]); return true } })
  await real.acting.act(real.id, { do: 'type', text: table })
  assert.deepEqual([acts(real.calls).length, wrote], [1, [[11, table]]])
  const gone = setUp({ deaf: true, keys: async () => false })
  await assert.rejects(gone.acting.act(gone.id, { do: 'type', text: table }), /only a part was typed/)
  const kept = setUp({ deaf: true, front: false })
  await assert.rejects(kept.acting.act(kept.id, { do: 'type', text: table }), /Nothing was typed/)
})

test('Stop breaks off what runs, and what waits is never done', async () => {
  let let_go
  const { acting, shares, calls, id, broken } = setUp({ answer: (name) => (name === 'type_text' ? new Promise((_r, fail) => { let_go = fail }) : undefined) })
  const running = acting.act(id, { do: 'type', text: 'a' })
  const waiting = acting.act(id, { do: 'key', key: 'Return' })
  await new Promise((r) => setTimeout(r, 5))
  acting.stop()
  shares.stop()
  let_go(new Error('killed'))
  await assert.rejects(running)
  await assert.rejects(waiting, Refused)
  assert.deepEqual([broken(), acts(calls).map(([n]) => n)], [1, ['type_text']])
})

test('a dialog comes with its window, is told to the agent, and goes with it', async () => {
  const { acting, shares, id, own, did } = setUp({ answer: (name) => { if (name === 'hotkey') own([{ handle: 33, of: 11 }]) } })
  const { note } = await acting.act(id, { do: 'key', key: 'ctrl+s' })
  const dialog = shares.list().find((w) => w.parent === id)
  assert.equal(dialog.title, 'Save as')
  assert.match(note, new RegExp(dialog.id))
  own([])
  shares.refresh()
  assert.deepEqual(shares.list().map((w) => w.id), [id])
  await acting.act(id, { do: 'type', text: 'secret words' })
  assert.doesNotMatch(JSON.stringify(did), /secret/)
  own([{ handle: 33, of: 11 }])
  shares.refresh()
  shares.untick(id)
  assert.deepEqual(shares.list(), [])
})

test('replace sets the field, or selects all and types where a program does not take that', async () => {
  let takes = true
  const { acting, calls, id } = setUp({ answer: (name) => (name === 'set_value' && !takes ? { isError: true, content: [] } : undefined) })
  await acting.act(id, { do: 'read' })
  await assert.rejects(acting.act(id, { do: 'type', text: 'x', replace: true }), Refused)
  await acting.act(id, { do: 'type', part: 3, text: 'x', replace: true })
  assert.deepEqual(acts(calls), [['click', { pid: 1, window_id: 11, element_token: 's7:3' }], ['set_value', { pid: 1, window_id: 11, element_token: 's7:3', value: 'x' }]])
  takes = false
  calls.length = 0
  await acting.act(id, { do: 'type', part: 3, text: 'x', replace: true })
  assert.deepEqual(acts(calls).slice(2).map(([n, a]) => [n, a.keys ?? a.text]), [ ['hotkey', ['ctrl', 'a']], ['type_text', 'x']])
})

test('several steps are done in one go, with one picture and one line in the log', async () => {
  const { acting, calls, id, did } = setUp()
  await acting.act(id, { do: 'read' })
  const r = await acting.act(id, { do: 'steps', steps: [{ do: 'click', part: 3 }, { do: 'type', text: 'secret words' }, { do: 'wait', ms: 5 }, { do: 'key', key: 'Return' }] })
  assert.deepEqual(acts(calls).map(([n]) => n), ['click', 'type_text', 'press_key'])
  assert.deepEqual([r.note, r.picture.width], [undefined, 1000])
  assert.deepEqual(did.map((d) => d.did), ['read', 'clicked, typed 12 characters, pressed return'])
  const read = await acting.act(id, { do: 'steps', steps: [{ do: 'key', key: 'Tab' }, { do: 'read', picture: false }] })
  assert.match(read.text, /Edit "Name"/)
  assert.equal(read.picture, undefined)
  assert.equal((await acting.act(id, { do: 'key', key: 'Tab', picture: false })).picture, undefined)
})

test('steps are looked at before the first is done, and end where one does not work, opens something or the window goes', async () => {
  const x = setUp({ answer: (name, a) => { if (a.key === 'tab') return { isError: true, structuredContent: { code: 'odd' }, content: [] }; if (name === 'hotkey') x.own([{ handle: 33, of: 11 }]); if (a.key === 'escape') x.windows.delete(11) } })
  const { acting, calls, id } = x
  const click = { do: 'key', key: 'Return' }
  for (const steps of [undefined, [], Array(11).fill(click), [click, { do: 'steps', steps: [click] }], [{ do: 'read' }, click], [click, { do: 'wait', ms: 60_000 }], [click, null], [click, { do: 'constructor' }]]) await assert.rejects(acting.act(id, { do: 'steps', steps }), Refused)
  assert.deepEqual(acts(calls), [])
  const failed = await acting.act(id, { do: 'steps', steps: [click, { do: 'key', key: 'Tab' }, click] })
  assert.match(failed.note, /^Only the first 1 of 3 steps were done\. Step 2: EXCEL\.EXE did not take that/)
  await assert.rejects(acting.act(id, { do: 'steps', steps: [{ do: 'key', key: 'Tab' }, click] }), Refused)
  const opened = await acting.act(id, { do: 'steps', steps: [{ do: 'key', key: 'ctrl+s' }, click, click] })
  assert.match(opened.note, /^Only the first 1 of 3 .*This opened another window/)
  calls.length = 0
  const gone = await acting.act(id, { do: 'steps', steps: [{ do: 'key', key: 'Escape' }, click] })
  assert.match(gone.note, /^Done\. The window is closed now.*Only the first 1 of 2/)
  assert.equal(acts(calls).length, 1)
})

test('a window is waited for until it has changed and keeps still, and not forever', async () => {
  let looks = []
  const { acting, id, time } = setUp({ answer: (name, a) => (name === 'get_window_state' && a.include_accessibility_tree === false ? { structuredContent: {}, content: [{ type: 'image', data: looks.shift() ?? 'last' }] } : undefined) })
  const took = async (list) => { looks = [...list]; const from = time(); await acting.act(id, { do: 'key', key: 'a' }); return time() - from }
  assert.equal(await took(['new', 'new']), 160)
  assert.equal(await took(['new', 'new', 'new', 'newer', 'newer']), 400)
  assert.equal(await took(Array.from({ length: 99 }, (_, i) => String(i))), 1520)
})

test('an action that closes its window is done, not failed', async () => {
  const { acting, windows, id } = setUp({ answer: (name) => { if (name === 'press_key') windows.delete(11) } })
  const r = await acting.act(id, { do: 'key', key: 'Return' })
  assert.match(r.note, /^Done\. The window is closed/)
  assert.equal(r.picture, undefined)
})

/** A sheet that shows the cells from row `top`. */
const sheet = (top, values = {}, at) => ['- [1] Button "Bold" [actions=[invoke]]', ...[0, 1].flatMap((r) => ['A', 'B'].map((c, i) => [`${c}${top + r}`, 2 + r * 2 + i])).map(([name, n]) => `  - [${n}] DataItem "${name}" [${values[name] ? `value="${values[name]}" ` : ''}id=${name} selected=${at === name} actions=[invoke,select,set_value]]`)].join('\n')
/** Excel, as far as typing goes: `loses` are texts it does not take the first time. */
function excel(loses = []) {
  const x = { top: 1, at: 'A1', values: {}, typed: [] }
  let start = 'A'
  x.answer = (name, a) => {
    const [c, r] = [x.at[0], Number(x.at.slice(1))]
    if (name === 'get_window_state') return { structuredContent: { snapshot_id: 't', tree_markdown: sheet(x.top, x.values, x.at) }, content: [{ type: 'image', data: PNG }] }
    if (name === 'click' && a.element_token && !x.misses) { x.at = `${'AB'[a.element_token.split(':')[1] % 2]}${x.top + Math.floor((a.element_token.split(':')[1] - 2) / 2)}`; start = x.at[0] }
    if (name === 'type_text') { x.typed.push(`${x.at}=${a.text}`); if (loses.includes(a.text)) loses.splice(loses.indexOf(a.text), 1); else x.values[x.at] = a.text }
    if (a.key === 'tab') x.at = `${String.fromCharCode(c.charCodeAt(0) + 1)}${r}`
    if (a.key === 'return') x.at = `${start}${r + 1}`
  }
  return x
}

test('a cell is found by its name after scrolling, and one out of view is refused', async () => {
  const x = excel()
  const { acting, id } = setUp({ answer: x.answer })
  await acting.act(id, { do: 'read' })
  x.top = 2
  await acting.act(id, { do: 'type', part: 5, text: 'Room 1' })
  assert.deepEqual(x.values, { B2: 'Room 1' })
  await assert.rejects(acting.act(id, { do: 'click', part: 2 }), /A1 is not in view/)
  await assert.rejects(acting.act(id, { do: 'type', part: 5, text: 'x\n'.repeat(200) }), Refused)
  assert.deepEqual(x.typed, ['B2=Room 1'])
})

test('a table goes cell by cell, and what Excel lost is typed again or told', async () => {
  const x = excel(['2', 'b', 'b', 'b'])
  const { acting, id } = setUp({ answer: x.answer })
  await acting.act(id, { do: 'read' })
  const { note } = await acting.act(id, { do: 'type', part: 2, text: '1\t2\na\tb\nlast' })
  assert.deepEqual(x.values, { A1: '1', B1: '2', A2: 'a', A3: 'last' })
  assert.match(note, /did not change, check them: B2\. Not checked, because not in view: A3\./)
  // Nothing lost: read before, once the cell is selected, and after.
  const y = excel([])
  const well = setUp({ answer: y.answer })
  await well.acting.act(well.id, { do: 'read' })
  well.calls.length = 0
  await well.acting.act(well.id, { do: 'type', part: 2, text: '1\t2', picture: false })
  assert.equal(well.calls.filter(([n, a]) => n === 'get_window_state' && a.include_accessibility_tree !== false).length, 3)
  // The driver takes a position only after a look with a picture.
  well.calls.length = 0
  await well.acting.act(well.id, { do: 'click', x: 9, y: 9 })
  assert.deepEqual(well.calls.slice(0, 2).map(([n, a]) => [n, a.include_accessibility_tree]), [['get_window_state', false], ['click', undefined]])
})

test('nothing is typed when the click does not select the cell, such as one cut off at the edge', async () => {
  const x = excel()
  x.misses = true
  const { acting, id } = setUp({ answer: x.answer })
  await acting.act(id, { do: 'read' })
  for (const a of [{ do: 'type', part: 5, text: '1\t2' }, { do: 'type', part: 5, text: 'x' }, { do: 'click', part: 5 }]) await assert.rejects(acting.act(id, a), /B2 could not be selected/)
  assert.deepEqual(x.typed, [])
  // Going there with the arrow keys works.
  x.at = 'B2'
  await acting.act(id, { do: 'type', text: '7\n' })
  assert.deepEqual(x.values, { B2: '7' })
})

test('the list an agent reads is short, and keeps names, values and numbers', () => {
  assert.equal(tidy(`${sheet(1)}\n  - [6] DataItem "A3" [value="a actions=[x]" id=A3 selected=true actions=[invoke]]\n  - [7] Edit "" [id=name actions=[set_value]]`),
    '- [1] Button "Bold"\n - empty: [2]A1 [3]B1 [4]A2 [5]B2\n - [6] DataItem "A3" [value="a actions=[x]" selected=true]\n - [7] Edit "" [id=name]')
})

test('an agent pastes only what it copied itself, unless the person allows more', async () => {
  const tree = '- [1] Button "Paste" []\n- [2] Button "Pasteboard notes" []'
  const x = setUp({ answer: (name, a) => { if (a.keys?.at(-1) === 'c' && !x.nothing) x.board.n++; return name === 'get_window_state' ? { structuredContent: { snapshot_id: 's', tree_markdown: tree }, content: [{ type: 'image', data: PNG }] } : undefined } })
  await x.acting.act(x.id, { do: 'read' })
  const refused = async () => { for (const a of [{ do: 'key', key: 'ctrl+v' }, { do: 'key', key: 'ctrl+shift+V' }, { do: 'click', part: 1 }]) await assert.rejects(x.acting.act(x.id, a), /Pasting is off/) }
  await refused()
  assert.deepEqual(acts(x.calls), [])
  await x.acting.act(x.id, { do: 'click', part: 2 })
  // Nothing was selected, so the clipboard is still the person's.
  x.nothing = true
  await x.acting.act(x.id, { do: 'key', key: 'ctrl+c' })
  await refused()
  x.nothing = false
  await x.acting.act(x.id, { do: 'key', key: 'ctrl+c' })
  await x.acting.act(x.id, { do: 'key', key: 'ctrl+v' })
  await x.acting.act(x.id, { do: 'click', part: 1 })
  // The person copies something.
  x.board.n++
  await refused()
  const yes = setUp({ paste: true })
  await yes.acting.act(yes.id, { do: 'key', key: 'ctrl+v' })
})

test('agents wait while the person has control, and read again after', async () => {
  let go
  const { acting, calls, id, broken } = setUp({ answer: (name) => (name === 'type_text' ? new Promise((_r, fail) => { go = fail }) : undefined) })
  await acting.act(id, { do: 'read' })
  const running = acting.act(id, { do: 'type', text: 'a' })
  await new Promise((r) => setTimeout(r, 5))
  await acting.hold(true, [id])
  assert.equal(broken(), 1)
  go(new Error('killed'))
  await assert.rejects(running)
  calls.length = 0
  await assert.rejects(acting.act(id, { do: 'read' }), /person has control/)
  await acting.hold(false)
  await assert.rejects(acting.act(id, { do: 'key', key: 'Tab' }), /computer_read first/)
  assert.deepEqual(calls, [])
  await acting.act(id, { do: 'read' })
  await acting.act(id, { do: 'key', key: 'Tab' })
})

test('an agent waits while the person uses mouse and keyboard, and its own input does not count', async () => {
  let time = 0, person = 0, did = 0
  const last = { at: 0 }
  const quiet = createQuiet({ idle: () => time - last.at, clock: () => time, wait: async (ms) => { time += ms; if (time < person) last.at = time } })
  const act = async () => { did = time; time += 300; last.at = time - 5 }
  person = 3000
  await quiet.run(act)
  assert.ok(did >= 3900 && did < 4300, `did it at ${did}`)
  const after = time
  await quiet.run(act)
  assert.equal(did, after)
  time += 500
  last.at = time
  person = Infinity
  await assert.rejects(quiet.run(act), /person is using the mouse and keyboard/)
  assert.equal(did, after)
  await createQuiet({ idle: () => undefined }).run(async () => { did = -1 })
  assert.equal(did, -1)
})

test('Escape twice stops agents in the middle of steps, until the person allows them again', async () => {
  const x = setUp({ answer: (name) => { if (name === 'press_key') x.acting.pause(true, [x.id]) } })
  const { acting, shares, calls, id, broken } = x
  await acting.act(id, { do: 'read' })
  const running = acting.act(id, { do: 'steps', steps: [{ do: 'key', key: 'Tab' }, { do: 'type', text: 'a' }] })
  const waiting = acting.act(id, { do: 'type', text: 'b' })
  await assert.rejects(running, /The person stopped agents/)
  await assert.rejects(waiting, /The person stopped agents/)
  await assert.rejects(acting.act(id, { do: 'read' }), /The person stopped agents/)
  assert.deepEqual([broken(), acts(calls).map(([n]) => n), shares.list().length], [1, ['press_key'], 1])
  acting.pause(false)
  await assert.rejects(acting.act(id, { do: 'type', text: 'c' }), /computer_read first/)
  await acting.act(id, { do: 'read' })
  await acting.act(id, { do: 'type', text: 'c' })
})

test('only two presses of Escape by a real keyboard count, close together', () => {
  let time = 0, ran = 0
  const twice = createTwice({ run: () => { ran++ }, clock: () => time })
  const press = (key, after = 100) => { time += after; twice({ key, up: false }); twice({ key, up: true }) }
  press(0x1b, 1000); press(0x1b, 900); press(0x41); press(0x1b)
  time += 1000
  for (let i = 0; i < 5; i++) twice({ key: 0x1b, up: false })
  assert.equal(ran, 0)
  twice({ key: 0x1b, up: true })
  press(0x1b, 1000); press(0x1b); press(0x1b)
  assert.equal(ran, 1)
  const raw = (device) => { const b = Buffer.alloc(40); b.writeUInt32LE(1, 0); b.writeBigUInt64LE(device, 8); b.writeUInt16LE(1, 26); b.writeUInt16LE(0x1b, 30); return b }
  assert.deepEqual([readInput(raw(0n)), readInput(raw(65_599n))], [{ real: false, key: 0x1b, up: true }, { real: true, key: 0x1b, up: true }])
})

test('a mouse that trembles by itself is not the person; keys, buttons and moving it are', () => {
  let time = 0
  const use = createUse({ clock: () => time })
  const move = (dy, more = {}) => use.heard({ real: true, placed: false, buttons: 0, dx: 0, dy, ...more })
  for (; time < 5000; time += 1000) { move(1); move(-1); move(1) }
  assert.deepEqual([use.idle(), use.since(0)], [Infinity, false])
  for (let i = 0; i < 5; i++) { time += 10; move(1) }
  assert.deepEqual([use.idle(), use.since(5000)], [0, true])
  for (const input of [{ real: true, key: 65, up: false }, { real: true, buttons: 1, dx: 0, dy: 0 }]) { time += 2000; use.heard(input); assert.equal(use.idle(), 0) }
  const before = time
  time += 2000
  // Somebody who controls this computer from another one, or an agent.
  use.heard({ real: false, placed: true, buttons: 0, dx: 9, dy: 9 })
  assert.deepEqual([use.idle(), use.since(before)], [0, false])
})
