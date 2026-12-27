import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApps, eachChat, never } from '../apps.mjs'
import { createShares } from '../shares.mjs'
import { appOf } from '../start-menu.mjs'

const EXCEL = { name: 'Excel', exe: 'EXCEL.EXE', dir: 'C:\\Office' }
function desk({ opens = true } = {}) {
  const windows = new Map([[11, 'NOTES.EXE']])
  const s = { on: true, stopped: false, time: 0, opened: 0, windows }
  const shares = createShares({ look: (h) => ({ open: windows.has(h), pid: 1, exe: windows.get(h) ?? null, title: 'x', minimized: false, width: 1, height: 1 }), onChange() {} })
  const side = {
    installed: async () => [EXCEL, { name: 'Terminal', exe: 'WindowsTerminal.exe', dir: 'C:\\T' }],
    windowsOf: (app) => [...windows].filter(([, exe]) => exe === app.exe).map(([h]) => h),
    async open() { s.opened++; if (opens) windows.set(21, 'EXCEL.EXE') },
  }
  const apps = createApps({ side, shares, on: () => s.on, stopped: () => s.stopped, now: () => s.time, wait: async (ms) => { s.time += ms; s.waited?.() } })
  return { s, shares, apps, windows }
}

test('it opens, and only its windows are shared, also those that come later', async () => {
  const { s, shares, apps, windows } = desk()
  assert.equal((await apps.use(await apps.find(' excel'))).length, 1)
  assert.deepEqual(shares.list().map((w) => w.app), ['EXCEL.EXE'])
  windows.set(22, 'EXCEL.EXE')
  await apps.tend()
  assert.equal(shares.list().length, 2)
  await apps.use(EXCEL)
  assert.equal(s.opened, 1)
})

test('without the switch nothing is known, and a terminal is never offered', async () => {
  const { s, apps } = desk()
  assert.deepEqual((await apps.list()).map((a) => a.name), ['Excel'])
  await assert.rejects(apps.find('Terminal'), /no program/)
  s.on = false
  await assert.rejects(apps.list(), /not allowed/)
  await assert.rejects(apps.use(EXCEL), /stopped/)
  for (const exe of ['cmd.exe', 'powershell.exe', 'Code.exe', 'explorer.exe', 'KeePassXC.exe', 'AnyDesk.exe', 'git-bash.exe', 'Agentry Link.exe', 'python3.exe']) assert.equal(never(exe), true, exe)
  for (const name of ['Rtools43 Bash', 'Windows Terminal', 'TreeSize Free (Administrator)', 'Antigravity IDE']) assert.equal(never('x.exe', name), true, name)
  assert.equal(never('EXCEL.EXE', 'Excel'), false)
  assert.deepEqual(['chrome.exe', 'OUTLOOK.EXE', 'EXCEL.EXE'].map(eachChat), [true, true, false])
})

test('Stop while it starts shares nothing, and one untick lets the whole program go', async () => {
  const { s, shares, apps, windows } = desk({ opens: false })
  s.waited = () => { apps.stop(); windows.set(21, 'EXCEL.EXE') }
  await assert.rejects(apps.use(EXCEL), /stopped/)
  await apps.tend()
  assert.deepEqual(shares.list(), [])
  s.waited = undefined
  windows.set(22, 'EXCEL.EXE')
  await apps.use(EXCEL)
  apps.letGo(shares.list()[0].id)
  await apps.tend()
  assert.deepEqual(shares.list(), [])
})

test('one nobody used for an hour is let go, and a window the person ticked stays', async () => {
  const { s, shares, apps } = desk()
  shares.tick(11, 'window:11:0')
  const [id] = await apps.use(EXCEL)
  s.time += 50 * 60_000
  apps.used(id)
  s.time += 50 * 60_000
  await apps.tend()
  assert.equal(shares.list().length, 2)
  s.time += 11 * 60_000
  await apps.tend()
  assert.deepEqual(shares.list().map((w) => w.app), ['NOTES.EXE'])
})

test('the Start menu gives programs, not the system, web pages or uninstallers', () => {
  const of = (name, target, args) => appOf(name, 'x.lnk', { target, args }, 'C:\\Windows')
  assert.deepEqual(of('Excel', 'C:\\Office\\EXCEL.EXE'), { name: 'Excel', exe: 'EXCEL.EXE', dir: 'C:\\Office', from: 'x.lnk' })
  assert.equal(of('Slack', 'C:\\s\\Update.exe', '--processStart slack.exe').exe, 'slack.exe')
  assert.equal(of('Paint', 'C:\\Windows\\System32\\mspaint.exe').exe, 'mspaint.exe')
  for (const [name, target] of [['Services', 'C:\\WINDOWS\\System32\\mmc.exe'], ['Uninstall X', 'C:\\x\\x.exe'], ['Docs', 'C:\\x\\chrome_proxy.exe'], ['Readme', 'C:\\x\\readme.txt']]) assert.equal(of(name, target), undefined, name)
})
