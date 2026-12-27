import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStopKey, onStopKey, STOP_KEY } from '../stop-key.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { createActing, Refused, tidy } from '../../acting.mjs'
import { createAllowed } from '../allowed.mjs'
import { createDesktop, isTerminal, unquote } from '../desktop.mjs'
import { translate } from '../parts.mjs'
import { toPicture } from '../picture.mjs'

import { belongs, entry } from '../programs.mjs'

test('parts read as on Windows', () => {
  const tree = ['- [0] window "note.txt" [actions=[page.save,window.close]]', '                - [1] generic "" [actions=[]]', '                       - [2] text box "one" value="one" [actions=[clipboard.cut]]',
    '          - [3] toggle button "Open" (description "Recent") [actions=[click]]', '                     - label = "Open"', '- [4] combo box "Size" [actions=[]]'].join('\n')
  assert.equal(translate(tree), ['- [0] Window "note.txt"', '    - [1] Generic ""', '        - [2] Edit "one" value="one"', '    - [3] ToggleButton "Open" (description "Recent")', '        - label = "Open"', '- [4] ComboBox "Size"'].join('\n'))
  assert.equal(translate('- [0] window "a"\n    - [1] text box "x\ny" value="x\ny"\n    - [2] button "b"'), '- [0] Window "a"\n    - [1] Edit "x\ny" value="x\ny"\n    - [2] Button "b"')
  assert.match(tidy(translate(tree)), /^ {2}- \[1\] Generic/m)
})

test('the windows of GNOME, with any title, and gone when GNOME does not answer', async () => {
  assert.equal(unquote(`('it\\'s "a\\\\b" \\u00e9',)\n`), `it's "a\\b" é`)
  assert.throws(() => unquote('nothing'))
  const list = [{ id: 7, pid: 42, title: 'He said "no", it\'s \u001b[2J', w: 300, h: 200, minimized: false, focused: true }]
  const gdbus = `('${JSON.stringify(list).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}',)\n`
  const d = createDesktop({ call: async () => gdbus, program: (pid) => (pid === 42 ? 'gedit' : null) })
  await d.refresh()
  assert.deepEqual(d.look(7), { open: true, pid: 42, exe: 'gedit', title: 'He said "no", it\'s  [2J', minimized: false, width: 300, height: 200, focused: true })
  assert.equal(d.look(8).open, false)
  d.lost()
  assert.equal(d.look(7).open, false)
})

test('terminals are not offered', () => {
  for (const p of ['ptyxis', 'gnome-terminal-server', 'kgx', 'kitty', 'xfce4-terminal']) assert.equal(isTerminal(p), true, p)
  for (const p of ['gnome-text-editor', 'firefox', 'soffice.bin']) assert.equal(isTerminal(p), false, p)
})

test('keys and the mouse wait for the permission of the person', async () => {
  const calls = []
  let may = false, stopped = 0, answer = { content: [] }
  const d = createAllowed({ allowed: () => may, driver: { call: async (...a) => { calls.push(a); return answer }, stop: () => { stopped += 1 } } })
  await assert.rejects(d.call('press_key', { delivery_mode: 'foreground' }), Refused)
  assert.equal(calls.length, 0)
  await d.call('click', { element_token: 'a:1' })
  may = true
  await d.call('press_key', { delivery_mode: 'foreground' })
  assert.equal(calls.length, 2)
  answer = { isError: true, content: [{ type: 'text', text: 'foreground_timeout: did not complete' }] }
  await assert.rejects(d.call('press_key', { delivery_mode: 'foreground' }), Refused)
  assert.equal(stopped, 1)
})

test('a picture gets smaller, keeps its colours, and is JPEG', () => {
  const png = new PNG({ width: 400, height: 200 })
  for (let i = 0; i < png.data.length; i += 4) png.data.set([200, 30, 30, i < 400 * 100 * 4 ? 255 : 0], i)
  const p = toPicture(PNG.sync.write(png), 100)
  assert.deepEqual([p.width, p.height, p.from], [100, 50, { width: 400, height: 200 }])
  const { data } = jpeg.decode(Buffer.from(p.data, 'base64'))
  const at = (x, y) => [...data.subarray((y * 100 + x) * 4, (y * 100 + x) * 4 + 3)]
  assert.ok(Math.abs(at(50, 5)[0] - 200) < 12 && at(50, 5)[1] < 50)
  assert.ok(at(50, 45).every((c) => c > 240), 'what is see-through becomes white')
  const part = toPicture(PNG.sync.write(png), 100, { x: 380, y: 90, width: 20, height: 20 })
  assert.deepEqual([part.width, part.height], [60, 60], 'a small part comes three times as large')
})

test('keys of the desktop are refused, and a window that opens is told without its title', async () => {
  let open = []
  const png = PNG.sync.write(new PNG({ width: 10, height: 10 })).toString('base64')
  const acting = createActing({
    driver: { call: async (name) => { if (name === 'press_key') open = [{ id: 'other-9', title: 'My bank', shared: false }]; return { content: [{ type: 'image', data: png }], structuredContent: {} } }, stop() {} },
    target: () => ({ handle: 1, pid: 2, title: 't', app: 'a', minimized: false, width: 10, height: 10 }), toPicture, mayFront: () => true, mayPaste: () => false, clipboard: () => undefined,
    dialogs: () => open, leaves: (key, m) => m.includes('alt') && key === 'f2', onAct() {}, wait: async () => {},
  })
  await assert.rejects(acting.act('w', { do: 'key', key: 'alt+F2' }), /leaves the window/)
  await assert.rejects(acting.act('w', { do: 'key', key: 'ctrl+shift+v' }), /Pasting is off/)
  const { note } = await acting.act('w', { do: 'key', key: 'Return' })
  assert.match(note, /not shared/)
  assert.doesNotMatch(note, /bank/)
})

test('the stop key is added beside the shortcuts of the person, and taken out alone', async () => {
  const kept = new Map([['custom-keybindings', "['/a/custom0/']"]])
  const gsettings = async (what, schema, key, value) => {
    const name = schema.includes(':') ? `ours ${key}` : key
    if (what === 'get') return `${kept.get(name)}\n`
    if (what === 'set') kept.set(name, value.startsWith('[') ? value : `'${value}'`)
    return ''
  }
  const key = createStopKey({ gsettings })
  assert.equal(await key.state(), '')
  await key.add()
  await key.add()
  assert.equal(await key.state(), STOP_KEY)
  assert.equal(kept.get('custom-keybindings').match(/agentry-stop/g).length, 1)
  await key.remove()
  assert.equal(kept.get('custom-keybindings'), "['/a/custom0/']")
  assert.equal(await createStopKey({ gsettings: async () => { throw new Error('No such schema') } }).state(), undefined)
})

test('the command of the stop key reaches every program that watches, once for each press', { skip: process.platform !== 'linux' }, async () => {
  const runtime = mkdtempSync(join(tmpdir(), 'agentry-stop-'))
  let command
  await createStopKey({ gsettings: async (what, _schema, key, value) => { if (key === 'command') command = value; return what === 'get' ? '@as []' : '' } }).add()
  const press = () => execFileSync('sh', ['-c', command], { env: { ...process.env, XDG_RUNTIME_DIR: runtime }, stdio: 'ignore' })
  assert.throws(press)
  const heard = [0, 0]
  const ends = heard.map((_, i) => onStopKey(() => { heard[i] += 1 }, runtime))
  press()
  await new Promise((r) => setTimeout(r, 400))
  press()
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(heard, [2, 2])
  for (const end of ends) end()
  rmSync(runtime, { recursive: true })
})

test('the menu gives programs with their windows, and no terminals or hidden entries', () => {
  const of = (body, name = 'x.desktop') => entry(`/a/${name}`, `[Desktop Entry]\nType=Application\n${body}\n[Desktop Action new]\nName=Other\nExec=other\n`, { find: () => undefined })
  assert.deepEqual(of('Name=Calc\nExec=env A=1 libreoffice --calc %U'), { name: 'Calc', exe: 'libreoffice', dir: '', from: '/a/x.desktop' })
  const zen = of('Name=Zen\nExec=/usr/bin/flatpak run --branch=stable --command=zen app.zen_browser.zen @@u %u @@')
  assert.deepEqual([zen.exe, zen.flatpak], ['zen', 'app.zen_browser.zen'])
  for (const body of ['Name=T\nExec=ptyxis', 'Name=H\nExec=h\nNoDisplay=true', 'Name=V\nExec=vim\nTerminal=true', 'Exec=x']) assert.equal(of(body), undefined, body)
  const from = (path) => ({ '/proc/5/environ': 'A=1\0GIO_LAUNCHED_DESKTOP_FILE=/usr/share/applications/x.desktop\0', '/proc/6/cgroup': '0::/app.slice/app-flatpak-app.zen_browser.zen-99.scope' })[path] ?? ''
  const calc = of('Name=Calc\nExec=libreoffice --calc')
  assert.deepEqual([belongs(calc, 5, 'soffice.bin', from), belongs(calc, 7, 'soffice.bin', from), belongs(zen, 6, 'zen-bin', from)], [true, false, true])
})
