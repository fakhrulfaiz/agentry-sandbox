#!/usr/bin/env node
// Agentry Link for Linux: the same as the Windows app (../main.mjs), in a terminal. The person picks windows by number; the
// list of shared windows, the rules for agents, the driver and the connection are the same files.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { createActing, Refused } from '../acting.mjs'
import { serviceAddress } from '../address.mjs'
import { answerWish, createApps } from '../apps.mjs'
import { createConnection, link } from '../connection.mjs'
import { createDriver } from '../driver.mjs'
import { createQuiet } from '../quiet.mjs'
import { createKeep } from '../keep.mjs'
import { createShares } from '../shares.mjs'
import { createAllowed } from './allowed.mjs'
import { createDesktop, idleFor, isTerminal } from './desktop.mjs'
import { createPartsOnly } from './limited.mjs'
import { createLive } from './live.mjs'
import { toPicture } from './picture.mjs'
import { programs } from './programs.mjs'
import { createScreen } from './screen.mjs'
import { createStopKey, onStopKey, STOP_KEY } from './stop-key.mjs'
import { ALLOWED, CONFIG, DRIVER_ARGS, findDesktop, leaves, NEWEST_GNOME, otherWindows } from './side.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DRIVER = join(HERE, '..', 'driver', 'cua-driver')
const HELPER = join(HERE, '..', 'driver', 'wayland-helper', 'install.sh')
const RUNNING = join(process.env.XDG_RUNTIME_DIR || '/tmp', 'agentry-link.pid')
const UUID = 'winrects@cua'
const LOOK_MS = 1_000
/** Parts of the desktop itself, such as GNOME's question which window to show: neither agents nor viewers get these. */
const NOT_SHARED = /^(?:gnome-shell|xdg-desktop-portal)/
const stopKey = createStopKey()

const plain = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const say = (...lines) => console.log(lines.join('\n'))
const stop = (text) => { console.error(text); process.exit(1) }
/** The file holds the key as it is, so it is for this user only, like a key of SSH. */
const keep = createKeep({ dir: join(CONFIG, 'agentry-link'), safeStorage: { encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() } })
let desktop = createDesktop()
/** GNOME is too new for the helper: agents read and press parts, and nothing else (limited.mjs). */
let limited = false
const HOME = join(CONFIG, 'agentry-link', 'driver')
const newDriver = (onEnd) => {
  mkdirSync(HOME, { recursive: true })
  return createDriver({ path: DRIVER, home: HOME, args: DRIVER_ARGS, onEnd })
}

function running() {
  try {
    const pid = Number(readFileSync(RUNNING, 'utf8'))
    return pid > 1 && /agentry-link|linux\/main\.mjs/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8')) ? pid : undefined
  } catch { return undefined }
}

/** Ends with words for the person when this desktop cannot be used. */
async function ready({ settingUp = false } = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22) stop('Agentry Link needs Node 22 or newer.')
  if (process.platform !== 'linux') stop('This is Agentry Link for Linux.')
  if (!existsSync(DRIVER)) stop('The CUA driver is missing. Install Agentry Link again.')
  const found = await findDesktop(newDriver)
  if (found.problem === 'no-desktop') stop('Start this in a terminal on the desktop, not over SSH.')
  if (found.problem === 'not-gnome') stop('Agentry Link for Linux needs the GNOME desktop.')
  if (found.problem === 'no-helper') return settingUp || stop('GNOME does not run the helper of Agentry Link yet. Type: agentry-link setup')
  desktop = found.desktop
  limited = found.limited
  if (limited) say(`This computer has GNOME ${found.gnome}. Agents can read a window, press its buttons and fill its fields. Pictures, keys and the mouse work only up to GNOME ${NEWEST_GNOME}.`,
    // The driver turns the accessibility of GNOME on; a browser looks at that only when it starts.
    'A program is in the list only while it has one window open. Is a browser missing? Close it fully, then open it again.')
}

/** Takes the helper out of one of the two lists of GNOME. */
function dropFrom(key) {
  const now = spawnSync('gsettings', ['get', 'org.gnome.shell', key], { encoding: 'utf8' }).stdout ?? ''
  if (!now.includes(`'${UUID}'`)) return
  const rest = [...now.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((id) => id !== UUID)
  spawnSync('gsettings', ['set', 'org.gnome.shell', key, `[${rest.map((id) => `'${id}'`).join(', ')}]`], { stdio: 'ignore' })
}

async function setup() {
  await ready({ settingUp: true })
  if (await stopKey.state() === '') {
    say(`A shortcut of GNOME can stop agents at once, in any program: ${STOP_KEY}. You can change it in GNOME's settings.`)
    if (yes(await ask('Add it? (y/n) '))) await stopKey.add()
  }
  if (limited) return say('Type: agentry-link')
  if (await desktop.helper()) return say('The helper runs already. Type: agentry-link')
  say('This adds the GNOME extension "WinRects" (winrects@cua) of the CUA driver for you. It tells the names and places of your windows,',
    'and takes the picture of one. Any program you run can ask it, so remove it when you stop using Agentry Link: agentry-link remove')
  if (!yes(await ask('Add it? (y/n) '))) return
  // GNOME remembers one that was turned off, and that wins.
  dropFrom('disabled-extensions')
  if (spawnSync('bash', [HELPER], { stdio: ['ignore', 'ignore', 'inherit'] }).status !== 0) stop('It could not be added.')
  say('Added. Log out and in once, then type: agentry-link')
}

async function remove() {
  // Agentry's desktop app uses the same helper and permission for its screen.
  say('If the Agentry app on this computer uses your screen, it needs the helper, the shortcut and the permission too.')
  await stopKey.remove().catch(() => {})
  dropFrom('enabled-extensions')
  rmSync(join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'gnome-shell', 'extensions', UUID), { recursive: true, force: true })
  rmSync(ALLOWED, { force: true })
  keep.forget()
  say('Removed: the GNOME extension, the shortcut, the permission for keys and the mouse, and the connection.')
}

const yes = (answer) => /^y(es)?$/i.test(answer.trim())
function ask(question) {
  const lines = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((done) => {
    lines.on('close', () => done(''))
    lines.question(question, (answer) => { done(answer); lines.close() })
  })
}

async function connect(address, code) {
  const where = serviceAddress(address ?? await ask('Address of your Agentry Sandbox: '))
  if (where.problem) stop(where.problem)
  const made = await link({ fetch, origin: where.origin, code: code ?? await ask('Code from the page (Computers, Connect a computer): '), name: hostname() })
  if (made.problem) stop(made.problem)
  keep.write({ origin: where.origin, name: made.name, key: made.key })
  say(`Connected to ${where.origin} as ${plain(made.name)}. Now type: agentry-link`)
}

async function run() {
  Object.assign(process.env, { CUA_DRIVER_RS_ENABLE_WAYLAND: '1' })
  await ready()
  const connected = keep.read()
  if (!connected) stop('Not connected yet. On the page of Agentry Sandbox, open Computers and press Connect a computer. Then type: agentry-link connect')
  if (running()) stop('Agentry Link runs already, in another terminal. To stop it: agentry-link stop')
  writeFileSync(RUNNING, String(process.pid), { mode: 0o600 })
  process.on('exit', () => rmSync(RUNNING, { force: true }))

  let stops = 0
  let state = ''
  /** The numbers the person sees now. */
  let shown = []
  let connection
  const shares = createShares({ look: desktop.look, onChange: () => { if (paused && shares.list().length === 0) pause(false); sayWindows(); live.update(shares.list()) } })
  const mayApps = () => keep.settings().apps
  const apps = createApps({ side: programs(() => desktop), shares, on: mayApps, stopped: () => paused, refresh: look })
  /** One question at a time, which the person answers here with y or n. */
  let wished
  const question = (text, signal) => new Promise((done) => {
    if (wished) return done(false)
    const late = () => { note('Not answered, so refused.'); wished?.(false) }
    wished = (yes) => { signal.removeEventListener('abort', late); wished = undefined; done(yes) }
    signal.addEventListener('abort', late)
    note(text)
  })
  /** Asked here when an agent comes without Agentry. */
  const askApp = (name) => question(`An agent wants to use ${plain(name)}: it opens, and the agent can read, click and type in all its windows. Allow it? (y/n)`, AbortSignal.timeout(50_000))
  const plainDriver = newDriver(() => acting.forget())
  const allowed = () => existsSync(ALLOWED)
  const acting = createActing({
    driver: limited ? createPartsOnly({ driver: createAllowed({ driver: plainDriver, allowed }) }) : createAllowed({ driver: plainDriver, allowed }),
    target: shares.target,
    toPicture,
    pictures: !limited,
    mayFront: () => !limited,
    inFront: createQuiet({ idle: idleFor }).run,
    mayPaste: () => keep.settings().paste,
    // Linux does not say when the clipboard changes, so what an agent copied cannot be told from what the person did.
    clipboard: () => undefined,
    leaves,
    dialogs: (id) => otherWindows(desktop, shares.list(), id),
    onAct(_window, what) { if (what) note(`Agent, in ${plain(what.app)}: ${plain(what.did)}`) },
  })

  /** How many actions of agents run right now. */
  let active = 0
  const live = createLive({
    window(id) {
      const w = shares.target(id)
      return w && { title: w.title, width: w.width, height: w.height, minimized: w.minimized, alone: desktop.list().filter((x) => x.app === w.app && x.title).length === 1 }
    },
    say: (m) => connection?.say(m),
    picture: (data) => connection?.picture(data),
    note: (text) => note(plain(text)),
    // Keys of an agent must never reach a question of GNOME, so there is one only between actions.
    busy: () => gnomeAsks() || active > 0,
  })

  const screen = createScreen({
    say: (m) => connection?.say(m),
    picture: (data) => connection?.picture(data),
    note, onChange: () => sayWindows(),
    ask: ({ number, signal }) => question(`A browser wants to see your whole screen. Its page shows a number. Allow it only if that is ${number}. (y/n)`, signal),
    hold: (on) => acting.hold(on, shares.list().map((w) => w.id)),
  })

  /** The stop key was pressed: the windows stay shared, but no agent uses them. */
  let paused = false
  function pause(on) {
    if (on === paused || (on && shares.list().length === 0)) return
    paused = on
    acting.pause(on, shares.list().map((w) => w.id))
    live.pause(on)
    if (on || shares.list().length > 0) note(on ? 'Agents are stopped, and nothing is shown live. The windows are still shared. Type g to go on.' : 'Agents may go on.')
  }
  const deaf = onStopKey(() => {
    pause(true)
    if (screen.stop()) note('Your screen is not shared any more.')
  })
  /** In words; '' when it is not added, undefined where there is none. */
  let keys = await stopKey.state()

  let lost = false
  let asking = false
  /** A question of GNOME is open, which a key of an agent could answer. */
  const gnomeAsks = () => asking || screen.asking()
  async function look() {
    try {
      await desktop.refresh()
      if (lost) note('GNOME answers again.')
      lost = false
    } catch {
      desktop.lost()
      if (!lost) note('GNOME does not answer. Nothing is shared now.')
      lost = true
    }
    shares.refresh()
  }
  async function act({ ask: id, window, action }) {
    const to = connection
    // The driver takes nothing else while GNOME's question is open.
    if (gnomeAsks()) return to?.say({ type: 'done', ask: id, problem: 'The person is answering a question of GNOME right now. Try again in 10 seconds.' })
    if (live.asking()) return to?.say({ type: 'done', ask: id, problem: 'The person is being asked which window to show right now. Try again in 10 seconds.' })
    let answer
    active += 1
    // What an action opens or closes is seen sooner.
    const often = setInterval(() => void look(), 250)
    try {
      await look()
      apps.used(window)
      answer = await acting.act(window, action ?? {})
    } catch (error) {
      answer = { problem: error instanceof Refused ? error.message : 'It was broken off: the window did not answer, or the person stopped sharing. Read the window again before you repeat anything.' }
    } finally {
      clearInterval(often)
      active -= 1
    }
    to?.say({ type: 'done', ask: id, ...answer })
  }

  function sayWindows() {
    connection?.say({ type: 'windows', stops, acts: true, steps: true, zoom: !limited, apps: mayApps(), ...(screen.hands() === undefined ? {} : { control: screen.hands() }), screens: screen.list(), windows: shares.list().map(({ id, title, app, minimized, of }) => ({ id, title, app, minimized, ...(of ? { asked: apps.nameOf(of) } : {}) })) })
  }
  function stopAll(why) {
    acting.stop()
    acting.pause(false)
    paused = false
    apps.stop()
    shares.stop()
    screen.stop()
    live.pause(false)
    note(why)
  }
  function heard(m) {
    if (m.type === 'hello') {
      stops = 0
      sayWindows()
    } else if (m.type === 'act') void act(m)
    else if (m.type === 'app') {
      const to = connection
      void answerWish(m, { apps, paused: () => paused, ask: askApp, onUse: (app) => note(`An agent asked for ${plain(app.name)}. Its windows are shared.`) }).then((answer) => to?.say({ type: 'answer', ask: m.ask, ...answer }))
    }
    // At once, not after a new look at the windows: an `unwatch` that follows must not come first.
    else if (m.type === 'control') void screen.heard(m.view, m.window, m.data)
    else if (m.type === 'control-gone') screen.gone(m.view)
    else if (screen.has(m.window) && ['watch', 'whole', 'unwatch'].includes(m.type)) screen[m.type](m.window)
    else if (m.type === 'watch') { if (shares.list().some((w) => w.id === m.window)) live.watch(m.window) }
    else if (m.type === 'whole') live.whole(m.window)
    else if (m.type === 'unwatch') live.unwatch(m.window)
    else if (m.type === 'stop') {
      stops = Number(m.stops) || 0
      stopAll('Stopped from the page. Nothing is shared.')
      sayWindows()
    }
  }

  // ---- the terminal ---------------------------------------------------------
  const lines = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' })
  function note(text) {
    process.stdout.write('\r\x1b[K')
    say(text)
    lines.prompt(true)
  }
  function list() {
    const shared = new Set(shares.list().map((w) => w.handle))
    shown = desktop.list().filter((w) => w.title && !isTerminal(w.app) && !NOT_SHARED.test(w.app))
    const several = desktop.several?.() ?? []
    say('', ...(shown.length > 0 ? shown.map((w, i) => `${shared.has(w.handle) ? ' [shared]' : '         '} ${String(i + 1).padStart(2)}  ${w.title.slice(0, 80)}  (${w.app})`) : ['No window to share. Terminals are never in this list.']),
      ...(several.length > 0 ? [`Not in the list, because more than one window is open: ${several.join(', ')}. Close all but one.`] : []), '',
      `number: share it, or stop sharing it   s: stop sharing all${limited ? '' : `   k: ${allowed() ? 'keys and mouse are allowed' : 'allow keys and the mouse'}`}`,
      `a: agents asking for programs is ${mayApps() ? 'on' : 'off'}`,
      `w: your whole screen, for you alone, is ${screen.hands() === undefined ? 'off' : screen.hands() ? 'shared, with mouse and keys' : 'shared, only to look at'}`,
      `p: pasting what you copied is ${keep.settings().paste ? 'on' : 'off'}   Enter: this list again   q: quit`,
      ...(paused ? ['g: let agents go on (they are stopped now)'] : []),
      ...(live.refused() ? ['v: let GNOME ask again which window to show live'] : []),
      ...(keys ? [`${keys} stops agents at once, in any program.`] : keys === '' ? [`e: add the shortcut ${STOP_KEY}, which stops agents at once`] : []))
    lines.prompt()
  }
  /** Makes GNOME ask now, while the person is here, and not in the middle of an agent's work. */
  async function allowKeys() {
    if (asking) return
    if (allowed()) return note('Keys and the mouse are allowed already.')
    if (live.asking()) return note('Answer the question about the window first, then type k.')
    await look()
    const mine = desktop.list().find((w) => w.focused)
    if (!mine) return note('Click this terminal first, then type k again.')
    note('GNOME asks you now. Turn on "Allow Remote Interaction", then press Share. You have 10 seconds.')
    const at = { pid: mine.pid, window_id: mine.handle }
    asking = true
    await plainDriver.call('press_key', { ...at, key: 'shift', delivery_mode: 'foreground' }).catch(() => {})
    asking = false
    if (!allowed()) plainDriver.stop()
    note(allowed() ? 'Allowed. GNOME will not ask again.' : 'Not allowed yet. Type k to be asked again.')
  }
  /** Shares the whole screen, or stops it. GNOME asks while the person is here. */
  async function wholeScreen() {
    if (screen.stop()) return note('Your screen is not shared any more.')
    if (gnomeAsks() || live.asking() || active > 0) return note('Something else is going on. Type w again in a moment.')
    note('GNOME asks you now which screen. To use it from the browser too, turn on "Allow Remote Interaction". Then press Share.')
    const why = await screen.share()
    if (screen.hands() === undefined) return note(`Your screen is not shared. ${why}`)
    note(`Shared, for you alone: agents never see it. Open this computer in Agentry, under Sandboxes. You are asked here before a browser sees it.${screen.hands() ? '' : ' Mouse and keys are not allowed: type w twice to be asked again.'}`)
  }
  lines.on('line', async (line) => {
    const typed = line.trim().toLowerCase()
    if (typed === 'q') return end()
    if (wished && /^(y|yes|n|no)$/.test(typed)) return wished(yes(typed))
    if (typed === 'a') {
      keep.set({ apps: !mayApps() })
      if (!mayApps()) apps.stop()
      sayWindows()
      return note(mayApps() ? 'Agents may ask for programs. You are asked about each one. Known terminals and password programs are refused.' : 'Agents cannot ask for programs.')
    }
    if (typed === 's') return stopAll('Stopped. Nothing is shared.')
    if (typed === 'w') return wholeScreen()
    if (typed === 'g') return pause(false)
    if (typed === 'v') return live.retry()
    if (typed === 'k' && !limited) return allowKeys()
    if (typed === 'e' && keys === '') {
      await stopKey.add().catch(() => {})
      keys = await stopKey.state()
      return note(keys ? `Added. ${keys} stops agents at once, in any program.` : 'GNOME did not take the shortcut.')
    }
    if (typed === 'p') {
      keep.set({ paste: !keep.settings().paste })
      return note(keep.settings().paste ? 'Agents may paste what you copied. It could be a password.' : 'Agents cannot paste.')
    }
    await look()
    if (typed !== '') {
      const w = /^\d+$/.test(typed) ? shown[Number(typed) - 1] : undefined
      if (!w) return note('Type a number from the list, or one of the letters below it.')
      const s = shares.list().find((x) => x.handle === w.handle)
      if (s) { if (!apps.letGo(s.id)) shares.untick(s.id) }
      else if (!shares.tick(w.handle, '')) return note('That window is closed now.')
      if (!s && !limited && !allowed()) say('Shared. Agents can read it, press its buttons and fill its fields. Type k to allow keys and the mouse too.')
    }
    list()
  })
  let over = false
  function end() {
    if (over) return
    over = true
    deaf()
    live.clear()
    screen.stop()
    acting.stop()
    connection?.close()
    lines.close()
    say('Agentry Link has ended. Nothing is shared.')
    setTimeout(() => process.exit(0), 200)
  }
  lines.on('close', end)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, end)
  process.on('SIGUSR1', () => stopAll('Stopped. Nothing is shared.'))

  await look()
  connection = createConnection({
    WebSocket, origin: connected.origin, key: connected.key, onMessage: heard,
    onState(next) {
      if (next === 'connected' || (next === 'connecting' && state === 'connected')) note(next === 'connected' ? `Connected to ${connected.origin}.` : 'The connection is lost. Trying again.')
      state = next
      // Whoever watched has to ask again.
      if (next !== 'connected') {
        live.clear()
        screen.clear()
      }
      if (next !== 'removed') return
      keep.forget()
      say('This computer was removed on the page. Connect it again with a new code: agentry-link connect')
      end()
    },
  })
  setInterval(() => void look().then(() => { apps.tend(); screen.tend() }), LOOK_MS)
  list()
}

const [command, ...rest] = process.argv.slice(2)
if (command === undefined) await run()
else if (command === 'setup') await setup()
else if (command === 'connect') await connect(...rest)
else if (command === 'stop') {
  const pid = running()
  if (pid) process.kill(pid, 'SIGUSR1')
  say(pid ? 'Stopped. Nothing is shared.' : 'Agentry Link does not run.')
} else if (command === 'remove') await remove()
else say('agentry-link            choose windows and start',
  'agentry-link setup      once: adds the helper and the shortcut to GNOME',
  'agentry-link connect    connects this computer to your Agentry Sandbox',
  'agentry-link stop       stops sharing, from another terminal or a keyboard shortcut',
  'agentry-link remove     removes the helper, the shortcut, the permission and the connection')
