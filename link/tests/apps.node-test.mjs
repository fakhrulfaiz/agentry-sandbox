import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerWish, createApps, eachChat, nameOf, never } from '../apps.mjs'
import { createShares } from '../shares.mjs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appOf, installed } from '../start-menu.mjs'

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

test('a program that a launcher opens is a question of its own, and is known the next time', async () => {
  const LAUNCHER = { name: 'ArtCraft Launcher', exe: 'artcraft-launcher.exe', dir: 'C:\\ArtCraft', from: 'a.lnk' }
  const GRID = { exe: 'gridcraft.exe', dir: 'C:\\ArtCraft\\apps', title: 'GridCraft 0.20.0 - Untitled' }
  const windows = new Map([[31, LAUNCHER.exe]])
  let kept = []
  const start = () => {
    const shares = createShares({ look: (h) => ({ open: windows.has(h), pid: h, exe: windows.get(h) ?? null, title: 'x', minimized: false, width: 1, height: 1 }), onChange() {} })
    const apps = createApps({
      shares, on: () => true, stopped: () => false, wait: async () => {}, programs: { read: () => kept, write(list) { kept = list } },
      side: { installed: async () => [LAUNCHER], windowsOf: (app) => [...windows].filter(([, exe]) => exe === app.exe).map(([h]) => h), open: async () => {}, opened: (app) => (app.exe === LAUNCHER.exe && windows.has(32) ? [GRID, { exe: 'cmd.exe', dir: 'C:\\x', title: 'cmd' }] : []) },
    })
    return { apps, shares }
  }
  const { apps, shares } = start()
  const [launcher] = await apps.use(LAUNCHER)
  windows.set(32, GRID.exe)
  await apps.tend()
  assert.deepEqual(apps.openedIn(launcher), ['GridCraft'])
  assert.deepEqual(shares.list().map((w) => w.app), [LAUNCHER.exe])
  const asked = []
  const wish = (from, app) => answerWish({ app }, { apps: from, paused: () => false, ask: async (name) => Boolean(asked.push(name)), onUse() {} })
  assert.equal((await wish(apps, 'grid craft')).windows, undefined)
  assert.equal((await wish(apps, 'gridcraft')).windows.length, 1)
  assert.deepEqual(asked, ['GridCraft (opened by ArtCraft Launcher)'])
  assert.deepEqual(apps.openedIn(launcher), [])
  // Another day: it is known, but not open, so nobody is asked yet.
  windows.delete(32)
  const later = start().apps
  assert.deepEqual(await later.list(), [{ name: 'ArtCraft Launcher', app: LAUNCHER.exe, each: false }, { name: 'GridCraft', app: GRID.exe, each: false, by: 'ArtCraft Launcher', open: false }])
  assert.match((await wish(later, 'GridCraft')).problem, /opened from ArtCraft Launcher/)
  assert.equal(asked.length, 1)
})

test('a program in no menu has the name of its file, as its window writes it', () => {
  assert.equal(nameOf('GridCraft-Win64-Shipping.exe', 'Loading'), 'GridCraft')
  assert.equal(nameOf('game.exe', 'Level 1 - Big Hills 1.2'), 'Big Hills')
})

test('a shortcut that Windows Installer made gives its program, not its icon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'menu-'))
  try {
    for (const name of ['Grid.lnk', 'Excel.lnk']) writeFileSync(join(dir, name), '')
    const shell = { readShortcutLink: (path) => ({ target: path.endsWith('Grid.lnk') ? 'C:\\WINDOWS\\Installer\\{1-2}\\Grid.ico' : 'C:\\Office\\EXCEL.EXE' }) }
    const apps = await installed(shell, (path) => (path.endsWith('Grid.lnk') ? 'C:\\Craft\\grid.exe' : ''), [dir])
    assert.deepEqual(apps.map((a) => `${a.name} ${a.dir} ${a.exe}`).sort(), ['Excel C:\\Office EXCEL.EXE', 'Grid C:\\Craft grid.exe'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
