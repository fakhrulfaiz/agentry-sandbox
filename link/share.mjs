// Sharing windows a person ticks, for the two programs that do it: Agentry Link (main.mjs) and Agentry's desktop app, which
// brings its own connection. The parts: what is shared (shares.mjs), who watches (watching.mjs), what an agent may do
// (acting.mjs, driver.mjs), what a person may do from the page (control.mjs, hands.mjs, sealed.mjs), the connection
// (connection.mjs), the capture (capture/) and the window with the list (ui/). What differs by system is in windows-side.mjs
// and linux/side.mjs.
import { appendFile } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createActing, Refused } from './acting.mjs'
import { answerWish, createApps } from './apps.mjs'
import { createConnection } from './connection.mjs'
import { createControl } from './control.mjs'
import { createDisplays } from './displays.mjs'
import { createDriver } from './driver.mjs'
import { onEscapeTwice } from './person.mjs'
import { createQuiet } from './quiet.mjs'
import { makeKey } from './sealed.mjs'
import { createShares } from './shares.mjs'
import { createWatching } from './watching.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const STOP_KEYS = 'Control+Alt+S'
const LOOK_MS = 1_000
/** Displays rarely change, and asking for them costs more. */
const DISPLAYS_MS = 5_000
const MOST_LOGGED = 200
/** A file for how long the parts of each action took, one line of JSON for each (`scripts/link-times.mjs`). Only times. */
const TIMES = process.env.AGENTRY_LINK_TIMES
/** Where a person cannot control a window from the page. */
const NO_CONTROL = { heard() {}, gone() {}, stop() {}, clear() {}, pause() {}, close() {}, sees: () => false }

/** Why this computer cannot share windows; the message is for its person. */
export class CannotShare extends Error {}

/**
 * @param {{
 *   electron: typeof import('electron'), WebSocket: any, brand?: string, removedNote: string,
 *   driver: { path: string, home: string },
 *   keep: { settings(): { front: boolean, paste: boolean, apps: boolean }, set(change: object): void, programs?: { read(): object[], write(list: object[]): void } },
 *   ownConnection?: boolean,
 *   connect?(address: string, code: string): Promise<string | undefined>,
 *   onLeave?(): void, onRemoved?(): void,
 *   onChange?(now: { shared: number, watched: boolean, busy: boolean, controlled: boolean, paused: boolean, state: string, note: string }): void,
 *   update?(): string | undefined, install?(): void,
 *   side?: object,
 * }} o `ownConnection`: the program connects by itself, so the window has no address and code. `side`: for tests.
 * @throws {CannotShare}
 */
export async function createSharing({
  electron, WebSocket, brand = 'Agentry Link', removedNote, driver: { path, home }, keep, ownConnection = false,
  connect = async () => 'Not here.', onLeave = () => {}, onRemoved = () => {}, onChange = () => {}, update = () => undefined, install = () => {}, side: given,
}) {
  const { BrowserWindow, globalShortcut, ipcMain, nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, screen, session } = electron
  const newDriver = (options) => createDriver({ path, home, ...options })
  const side = given ?? (process.platform === 'win32'
    ? await (await import('./windows-side.mjs')).windowsSide({ electron, newDriver })
    : process.platform === 'linux' ? await (await import('./linux/side.mjs')).linuxSide({ newDriver, home }) : undefined)
  if (!side) throw new CannotShare('Windows can be shared on Windows and Linux only.')
  if (side.problem) throw new CannotShare(side.problem)
  let connected
  let state = 'off'
  let note = ''
  /** Why there is no connection, in the server's words. */
  let problem = ''
  let connection
  /** How often the page said Stop on this connection; lists made before that do not count there. */
  let stops = 0
  let over = false
  /** The window an agent is using right now. */
  let busyWith
  /** The person pressed Escape twice, or the stop key on Linux. The windows stay ticked, but no agent uses them. */
  let paused = false
  /** Ends listening for that. */
  let deaf
  /** The stop key of Linux in words, '' when the person has not added it, undefined where there is none. */
  let stopKey
  const readStopKey = async () => { stopKey = await side.stopKey?.state(); tell() }
  /** What agents did, newest first. Kept only while the app runs, and never the text they typed. */
  let did = []

  const shares = createShares({ look: side.look, dialogsOf: side.dialogsOf, onChange: changed })
  /** Whole displays, which only the person sees. */
  const displays = createDisplays({ onChange: changed })
  let there = []
  let lookedAt = 0
  const capture = side.video ? hidden() : undefined
  const mayApps = () => side.apps !== undefined && keep.settings().apps
  const apps = side.apps && createApps({ side: side.apps, shares, on: mayApps, stopped: () => paused, refresh: look, programs: keep.programs })
  const watching = createWatching({
    source: (id) => (displays.has(id) ? (control.sees(id) ? displays.source(id) : undefined) : shares.source(id)),
    start: (id, source) => capture.webContents.send('start', id, source, powerMonitor.isOnBatteryPower() ? 15 : 30),
    end: (id) => capture.webContents.send('end', id),
    whole: (id) => capture.webContents.send('whole', id),
    gone: (window) => connection?.say({ type: 'gone', window }),
    onChange: () => { stayAwake(); mark(); tell() },
  })
  /** Nobody touches the mouse of a computer that is watched from elsewhere, so Windows would turn its screen off, and lock. */
  let awake
  function stayAwake() {
    const watched = watching.ids().length > 0
    if (watched && awake === undefined) awake = powerSaveBlocker.start('prevent-display-sleep')
    else if (!watched && awake !== undefined) { powerSaveBlocker.stop(awake); awake = undefined }
  }

  // ---- what an agent does ---------------------------------------------------
  const driver = side.driver(() => acting.forget())
  const acting = createActing({
    driver,
    target: shares.target,
    toPicture(png, largest, part) {
      const whole = nativeImage.createFromBuffer(png)
      const image = part ? whole.crop(part) : whole
      const from = image.getSize()
      const shrink = Math.min(part ? 3 : 1, largest / Math.max(from.width, from.height, 1))
      const small = shrink !== 1 ? image.resize({ width: Math.max(1, Math.round(from.width * shrink)), quality: 'best' }) : image
      return { data: small.toJPEG(80).toString('base64'), ...small.getSize(), from }
    },
    pictures: side.pictures,
    mayFront: () => side.mayFront ?? keep.settings().front,
    inFront: createQuiet({ idle: side.idleFor }).run,
    ...(side.hands ? { keys: side.hands.write.bind(side.hands) } : {}),
    mayPaste: () => keep.settings().paste,
    clipboard: side.clipboard,
    ...(side.leaves ? { leaves: side.leaves } : {}),
    dialogs(id) {
      if (side.dialogs) return side.dialogs(shares.list(), id)
      shares.refresh()
      const root = shares.list().find((w) => w.id === id)
      return shares.list().filter((w) => w.parent && w.parent === (root?.parent ?? id) && w.id !== id)
    },
    onAct(window, what) {
      busyWith = window
      if (what) did = [{ at: Date.now(), ...what }, ...did].slice(0, MOST_LOGGED)
      tell()
    },
    ...(TIMES ? { onTook: (took) => appendFile(TIMES, `${JSON.stringify({ at: Date.now(), ...took })}\n`, () => {}) } : {}),
  })
  function pause(on) {
    if (on === paused || (on && shares.list().length === 0)) return
    paused = on
    acting.pause(on, shares.list().map((w) => w.id))
    tell()
  }
  async function act({ ask, window, action }) {
    const to = connection
    let answer
    // What an action opens or closes is seen sooner, where the list is not asked for directly.
    const often = side.refresh && setInterval(() => void look(), 250)
    try {
      await look()
      apps?.used(window)
      answer = await acting.act(window, action ?? {})
      await apps?.tend()
      const opened = apps?.openedIn(window) ?? []
      if (opened.length > 0) answer.note = `${answer.note ?? ''} It opened ${opened.join(' and ')}, a program of its own that you do not see yet. Ask for it with computer_app.`.trim()
    } catch (error) {
      if (!(error instanceof Refused)) console.error('an action failed:', error?.message)
      answer = { problem: error instanceof Refused ? error.message : 'It was broken off: the window did not answer, or the person stopped sharing. Read the window again before you repeat anything.' }
    } finally {
      clearInterval(often)
    }
    to?.say({ type: 'done', ask, ...answer })
  }

  // ---- a program an agent asks for ------------------------------------------
  async function wish(m) {
    const to = connection
    to?.say({ type: 'answer', ask: m.ask, ...await answerWish(m, {
      apps, paused: () => paused, ask: askApp,
      onUse(app) {
        did = [{ at: Date.now(), title: app.name, app: app.exe, did: 'was asked for, and is shared' }, ...did].slice(0, MOST_LOGGED)
        tell()
      },
    }) })
  }

  // ---- control by hand from the page ----------------------------------------
  /** Off at each start, so it is not kept. */
  let mayControl = false
  let controlled
  const hands = side.hands
  const control = !hands ? NO_CONTROL : createControl({
    key: makeKey(), on: () => mayControl, target: (id) => displays.target(id) ?? shares.target(id), ask: (q) => ask(q), hands, keyOf: displays.keyOf,
    // The picture begins when a browser is allowed, and ends with it.
    onSee(id) { if (control.sees(id)) watching.watch(id); else watching.unwatch(id) },
    hold: (on) => acting.hold(on, shares.list().map((w) => w.id)),
    say: (view, data) => connection?.say({ type: 'control', view, data: JSON.stringify(data) }),
    end: (view) => connection?.say({ type: 'control-end', view }),
    onChange(next) {
      const w = next ?? controlled
      controlled = next
      did = [{ at: Date.now(), title: w.title, app: w.app, did: next ? 'a person took control from the page' : 'control from the page ended' }, ...did].slice(0, MOST_LOGGED)
      mark()
      tell()
    },
  })
  const small = (file, options) => {
    const w = new BrowserWindow({ show: false, frame: false, resizable: false, minimizable: false, maximizable: false, skipTaskbar: true, alwaysOnTop: true, ...options, webPreferences: { preload: join(HERE, 'ui', 'small.cjs'), sandbox: true, contextIsolation: true } })
    w.removeMenu()
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (event) => event.preventDefault())
    void w.loadFile(join(HERE, 'ui', file), options.query ? { query: options.query } : {})
    return w
  }
  const ask = ({ screen: isScreen, number, title, app: program, signal }) => question(isScreen ? 'ask-screen.html' : 'ask.html', { number, what: title || program }, signal)
  /** One question at a time: a second agent has to wait, not cover the first question. */
  let asking = Promise.resolve()
  const askApp = (what) => (asking = asking.then(() => question('ask-app.html', { what }, AbortSignal.timeout(50_000))))
  /** Asks the person at this computer. Its window can be shared with nobody, so neither an agent nor the page can answer. */
  function question(file, query, signal) {
    return new Promise((done) => {
      // It is in no picture of the whole screen either.
      const w = small(file, { width: 440, height: file === 'ask-screen.html' ? 360 : 300, frame: true, title: brand, backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161c' : '#ffffff', query })
      w.setContentProtection(true)
      const end = (yes) => {
        done(yes)
        if (!w.isDestroyed()) w.destroy()
      }
      w.webContents.ipc.on('answer', (_event, yes) => end(yes === true))
      w.on('closed', () => done(false))
      signal.addEventListener('abort', () => end(false))
      // It comes up without the keyboard, so that a key pressed at that moment answers nothing.
      w.once('ready-to-show', () => { w.showInactive(); w.flashFrame(true) })
    })
  }
  let border, bar, follow
  let frames = []
  /** The border and the bar with Stop, on the window that is controlled. */
  function mark() {
    clearInterval(follow)
    for (const w of [border, bar]) if (w && !w.isDestroyed()) w.destroy()
    border = bar = undefined
    for (const w of frames) if (!w.isDestroyed()) w.destroy()
    // A display that is watched has a border, also while nobody controls it.
    frames = watching.ids().flatMap((id) => {
      const at = displays.target(id)?.screen
      if (!at || controlled?.window === id) return []
      const w = small('frame.html', { transparent: true, focusable: false, hasShadow: false, query: { watched: '1' } })
      w.setIgnoreMouseEvents(true)
      w.setBounds(screen.screenToDipRect(null, at))
      w.showInactive()
      return [w]
    })
    if (!controlled) return
    border = small('frame.html', { transparent: true, focusable: false, hasShadow: false })
    border.setIgnoreMouseEvents(true)
    bar = small('bar.html', { width: 290, height: 38, focusable: false })
    bar.webContents.ipc.on('answer', () => control.stop())
    const { handle, window: id } = controlled
    const isScreen = displays.has(id)
    let last = ''
    const place = () => {
      const f = displays.target(id)?.screen ?? hands.frame(handle)
      if (JSON.stringify(f) === last || f.width < 1) return
      last = JSON.stringify(f)
      const at = screen.screenToDipRect(null, f)
      border.setBounds(isScreen ? at : { x: at.x - 4, y: at.y - 4, width: at.width + 8, height: at.height + 8 })
      bar.setPosition(Math.round(at.x + at.width / 2 - 145), Math.max(at.y - (isScreen ? 0 : 40), screen.getDisplayMatching(at).workArea.y))
    }
    place()
    border.showInactive()
    bar.showInactive()
    follow = setInterval(place, 100)
  }
  const away = () => { control.pause('locked'); displays.stop() }
  powerMonitor.on('lock-screen', away)
  powerMonitor.on('suspend', away)

  // ---- the service ----------------------------------------------------------
  function sayWindows() {
    connection?.say({ type: 'windows', stops, acts: true, steps: true, zoom: true, ...(hands ? { control: mayControl } : {}), ...(apps ? { apps: mayApps() } : {}), screens: displays.list().map(({ id, title }) => ({ id, title })), windows: shares.list().map(({ id, title, app: program, minimized, parent, of }) => ({ ...(of ? { asked: apps.nameOf(of) } : {}), id, title, app: program, minimized, ...(parent ? { parent } : {}) })) })
  }
  function heard(m) {
    if (m.type === 'hello') {
      stops = 0
      sayWindows()
    } else if (!side.video && m.type === 'watch') connection.say({ type: 'gone', window: m.window })
    else if (m.type === 'watch' && (displays.has(m.window) || shares.list().some((w) => w.id === m.window))) watching.watch(m.window)
    else if (m.type === 'act') void act(m)
    else if (m.type === 'app') void wish(m)
    else if (m.type === 'control') void control.heard(m.view, m.window, m.data)
    else if (m.type === 'control-gone') control.gone(m.view)
    else if (m.type === 'whole') watching.whole(m.window)
    else if (m.type === 'unwatch') watching.unwatch(m.window)
    else if (m.type === 'stop') {
      stops = Number(m.stops) || 0
      control.stop()
      acting.stop()
      apps?.stop()
      shares.stop()
      displays.stop()
      note = 'Stopped from the page.'
      sayWindows()
      tell()
    }
  }
  /** Connects to `to`: an address, a key, and what else the connection needs (`path`, `headers`). */
  function open(to) {
    connection?.close()
    connected = to
    connection = createConnection({
      WebSocket, ...to, onMessage: heard,
      onState(next, why) {
        state = next
        problem = why ?? ''
        // Whoever watched has to ask again.
        if (next !== 'connected') {
          watching.clear()
          control.clear()
        }
        if (next === 'removed') {
          connected = undefined
          connection = undefined
          acting.stop()
          apps?.stop()
          shares.stop()
          displays.stop()
          note = removedNote
          onRemoved()
        }
        tell()
      },
    })
  }
  function leave() {
    control.stop()
    connection?.close()
    connection = undefined
    connected = undefined
    state = 'off'
    note = problem = ''
    watching.clear()
    acting.stop()
    apps?.stop()
    shares.stop()
    displays.stop()
    tell()
  }

  /** The displays that were shared at the last change. */
  let screens = []
  // ---- what is shared -------------------------------------------------------
  function changed() {
    const seen = displays.list()
    for (const id of screens) if (!displays.has(id)) control.close(id)
    screens = seen.map((d) => d.id)
    watching.update([...shares.list(), ...seen])
    sayWindows()
    // Other programs use these keys too, so they are taken only while something is shared.
    const on = shares.list().length > 0
    if ((on || seen.length > 0) && !globalShortcut.isRegistered(STOP_KEYS)) globalShortcut.register(STOP_KEYS, stop)
    if (!on && seen.length === 0) globalShortcut.unregister(STOP_KEYS)
    if (on && side.escape) deaf ??= onEscapeTwice({ electron, run: () => pause(true) })
    if (on && side.stopKey) deaf ??= side.stopKey.heard(() => pause(true))
    if (!on) {
      deaf?.()
      deaf = undefined
      pause(false)
    }
    tell()
  }
  function stop() {
    control.stop()
    acting.stop()
    apps?.stop()
    shares.stop()
    displays.stop()
    note = 'Stopped. Nothing is shared.'
    tell()
  }
  /** A new look at the windows; when the system does not answer, none is known and nothing is shared. */
  async function look() {
    if (side.refresh) await side.refresh()
    shares.refresh()
    if (displays.list().length > 0 && Date.now() - lookedAt > DISPLAYS_MS) {
      lookedAt = Date.now()
      displays.refresh(watching.ids(), there = await side.displays())
    }
  }
  const looking = setInterval(() => void look().then(() => apps?.tend()), LOOK_MS)

  // ---- the capture ----------------------------------------------------------
  function hidden() {
    const own = session.fromPartition('capture')
    own.setPermissionRequestHandler((contents, permission, answer) => answer(permission === 'media' && contents === capture.webContents))
    const w = new BrowserWindow({ show: false, webPreferences: { session: own, preload: join(HERE, 'capture', 'preload.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false } })
    void w.loadFile(join(HERE, 'capture', 'index.html'))
    w.webContents.on('render-process-gone', () => {
      const ids = watching.ids()
      w.webContents.once('did-finish-load', () => { for (const id of ids) watching.ended(id) })
      void w.loadFile(join(HERE, 'capture', 'index.html'))
    })
    return w
  }
  const heardOf = []
  const fromCapture = (channel, handle) => {
    const run = (event, ...args) => { if (event.sender === capture?.webContents) handle(...args) }
    heardOf.push([channel, run])
    ipcMain.on(channel, run)
  }
  fromCapture('video', (window, video) => connection?.say({ type: 'video', window, ...video }))
  fromCapture('picture', (window, whole, at, plain) => {
    const data = displays.has(window) ? displays.seal(window, plain) : plain
    const head = Buffer.alloc(21)
    head.write(window, 'latin1')
    head[12] = whole ? 1 : 0
    head.writeDoubleBE(at, 13)
    // A picture that is left out breaks the ones after it, until the next whole one.
    if (connection && !connection.picture(Buffer.concat([head, data]))) watching.whole(window)
  })
  fromCapture('ended', (window) => watching.ended(window))

  // ---- the window -----------------------------------------------------------
  let ui
  function show() {
    void readStopKey()
    if (ui) {
      if (ui.isMinimized()) ui.restore()
      ui.show()
      return ui.focus()
    }
    ui = new BrowserWindow({
      width: 520, height: 640, minWidth: 380, minHeight: 420, show: false, title: brand, icon: join(HERE, 'assets', 'icon.png'), autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161c' : '#ffffff',
      webPreferences: { preload: join(HERE, 'ui', 'preload.cjs'), sandbox: true, contextIsolation: true },
    })
    ui.removeMenu()
    ui.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    ui.webContents.on('will-navigate', (event) => event.preventDefault())
    ui.once('ready-to-show', () => ui.show())
    ui.on('close', (event) => {
      if (over) return
      event.preventDefault()
      ui.hide()
    })
    void ui.loadFile(join(HERE, 'ui', 'index.html'))
  }
  const view = () => ({
    displays: side.displays && there.map(({ display, title, detail }) => ({ display, title, detail, id: displays.list().find((d) => d.display === display)?.id })),
    paused, escape: side.escape === true, stopKey, stopKeys: side.stopKey?.keys,
    state, note: note || problem, brand, own: ownConnection, update: update(), address: connected?.label ?? connected?.origin, watched: watching.ids(), busyWith, did, controlled: controlled?.window, ...keep.settings(),
    ...(hands ? { control: mayControl } : {}), front: side.mayFront === undefined ? keep.settings().front : undefined, keys: side.keys?.(), limited: side.limited === true, apps: apps ? mayApps() : undefined,
    shared: shares.list().map(({ id, handle, title, app: program, minimized, parent, of }) => ({ id, handle, title, app: program, minimized, parent, asked: of !== undefined })),
  })
  function tell() {
    if (ui && !ui.isDestroyed()) ui.webContents.send('state', view())
    onChange({ shared: shares.list().length + displays.list().length, watched: watching.ids().length > 0, busy: Boolean(busyWith), controlled: Boolean(controlled), paused, state, note: note || problem })
  }
  /** Every window that can be shown now, but never this app's own. */
  async function windows() {
    return (await side.windows()).filter((w) => w.pid !== process.pid).map(({ pid: _pid, ...w }) => w)
  }
  const channels = []
  const answers = (channel, handle) => { channels.push(`link:${channel}`); ipcMain.handle(`link:${channel}`, (event, ...args) => {
    if (event.sender !== ui?.webContents) throw new Error('not from here')
    return handle(...args)
  }) }
  answers('view', view)
  answers('windows', windows)
  answers('connect', async (address, code) => {
    const said = await connect(address, code)
    if (said) return said
    note = ''
    tell()
  })
  answers('leave', () => { if (ownConnection) return; onLeave(); leave() })
  answers('displays', async () => { if (side.displays) there = await side.displays(); tell() })
  answers('display', async (display, on) => {
    there = await side.displays?.() ?? []
    const d = there.find((x) => x.display === display)
    if (on === true && d) displays.tick(d)
    else displays.untick(displays.list().find((x) => x.display === display)?.id)
    note = ''
    tell()
  })
  answers('tick', async (handle) => {
    // Only a window that is in the list at this moment.
    const w = (await windows()).find((x) => x.handle === handle)
    note = w && shares.tick(handle, w.source) ? '' : 'That window cannot be shared.'
    tell()
  })
  answers('untick', (id) => { if (!apps?.letGo(id)) shares.untick(id) })
  answers('stop', stop)
  answers('resume', () => pause(false))
  answers('stop-key', async () => {
    note = await side.stopKey?.add().then(() => '', () => 'GNOME did not take the shortcut.') ?? ''
    await readStopKey()
  })
  answers('update', () => install())
  answers('keys', async () => { note = (await side.allowKeys?.()) ?? ''; tell() })
  answers('front', (on) => { keep.set({ front: on === true }); tell() })
  answers('control', (on) => {
    mayControl = on === true
    if (!mayControl) control.stop()
    sayWindows()
    tell()
  })
  answers('apps', (on) => {
    keep.set({ apps: on === true })
    if (on !== true) apps?.stop()
    sayWindows()
    tell()
  })
  answers('paste', (on) => { keep.set({ paste: on === true }); tell() })


  return {
    show, stop, pause, open, leave, view, tell,
    /** Ends everything; nothing is shared any more. */
    close() {
      over = true
      clearInterval(looking)
      clearInterval(follow)
      deaf?.()
      control.stop()
      acting.stop()
      connection?.close()
      connection = undefined
      apps?.stop()
      shares.stop()
      displays.stop()
      globalShortcut.unregister(STOP_KEYS)
      for (const channel of channels) ipcMain.removeHandler(channel)
      for (const [channel, run] of heardOf) ipcMain.off(channel, run)
      for (const event of ['lock-screen', 'suspend']) powerMonitor.off(event, away)
      for (const w of [ui, capture, border, bar, ...frames]) if (w && !w.isDestroyed()) w.destroy()
    },
  }
}
