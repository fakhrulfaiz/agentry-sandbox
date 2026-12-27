/**
 * Computers of people, connected by the app Agentry Link (`link/`). The app calls the service, never the other way
 * round: it opens one WebSocket, tells which windows its person has ticked, and sends the video of one while somebody
 * watches it, and does what an agent asks for in a window. The service only passes that on. It decides nothing about
 * windows (the app does), and keeps no title, no text and no picture. What is stored is a computer's name, its owner and the hash of its key.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto'
import type http from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Store } from './store/types.ts'

export const LINK_KEY_PREFIX = 'lnk_'
const SETTING = 'computers'
/** Without characters that look alike. */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_MS = 10 * 60_000
const WRONG_TRIES = 5
const WRONG_MS = 60_000
const MAX_PER_OWNER = 10
const MAX_WINDOWS = 50
const MAX_APPS = 300
const MAX_SCREENS = 16
const ALIVE_MS = 20_000
/** The longest an action may take: the app gives up before. */
const ACT_MS = 60_000
const MAX_ASKS = 20
const MAX_TEXT = 60_000
/** The most one message of the app may hold: a whole picture of a large window. */
const MAX_MESSAGE = 8 * 1024 * 1024
/** A viewer with this much waiting is slow: it gets nothing until the next whole picture. */
const SLOW_BYTES = 2 * 1024 * 1024
/** Before the picture: the id of the window, 1 for a whole picture, the time. */
const WINDOW_ID = /^win_[a-z0-9]{8}$/
const ID_BYTES = 12
const HEAD_BYTES = ID_BYTES + 1 + 8

export interface ComputerRecord { id: string; owner: string; name: string; hash: string; createdAt: number }
/** `parent` is the window this one belongs to: a dialog comes with the window that opened it. */
export interface SharedWindow { id: string; title: string; app: string; minimized: boolean; parent?: string; /** The program it came with, when an agent asked for that and the person said yes. */ asked?: string }
/** A program an agent may ask for. `each`: the person is asked in each chat. */
export interface ComputerApp { name: string; app: string; each: boolean; /** The program that opens it, for one that is in no menu, and whether it is open now. */ by?: string; open?: boolean }
/** What an agent can do in a window. The app checks all of it again, and is the one that decides. */
export const ACTIONS = ['read', 'click', 'type', 'key', 'scroll', 'steps', 'zoom'] as const
export type Action = (typeof ACTIONS)[number]
/** Those that only look, for a key that may do no more. */
export const ONLY_LOOKS: ReadonlySet<unknown> = new Set(['read', 'zoom'])
/** `text` is what the window says (only for `read`), `note` what the agent should know, such as a dialog that opened. Without `picture` the window is gone. */
export interface Acted { title: string; app: string; text?: string; note?: string; picture?: { data: string; mime_type: string; width: number; height: number } }
interface Ask { done(answer: unknown): void; fail(error: Error): void }
interface Viewer { socket: WebSocket; whole: boolean }
interface Video { codec: string; width: number; height: number }
/** `dark`: windows the app said it has no live picture of. */
interface Live { socket: WebSocket; windows: SharedWindow[]; screens: { id: string; title: string }[]; viewers: Map<string, Set<Viewer>>; video: Map<string, Video>; dark: Set<string>; stops: number; acts: boolean; steps: boolean; zoom: boolean; asks: Map<string, Ask>
  /** Only an app that knows control by hand says if it is on. */
  control?: boolean
  /** Whether agents may ask for programs; an older app does not say. */
  apps?: boolean; controllers: Map<string, WebSocket> }

export class ComputerNotFound extends Error {}
export class CodeRefused extends Error {
  constructor(readonly wait: boolean) {
    super(wait ? 'Too many wrong codes. Wait a minute and try again.' : 'This code is wrong, used or too old. Make a new one on the page.')
  }
}
export class TooManyComputers extends Error {}
/** The app said no, or could not. The message is for the agent. */
export class NotDone extends Error {}

const STOPPED = 'The person stopped sharing. Do not go on unless they share the window again.'
const MAX_CONTROL = 4_096
/** Far more than a mouse and a keyboard say; and how much may wait for a slow computer. */
const MOST_CONTROL_A_SECOND = 1_000
const MOST_CONTROL_WAITING = 1024 * 1024
const MAX_CONTROLLERS = 8
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const words = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '')
/** Ends a connection also when the other side does not answer. */
const over = (ws: WebSocket): void => {
  ws.close(1000)
  setTimeout(() => ws.terminate(), 2_000).unref()
}
const say = (socket: WebSocket, message: unknown) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)) }

export function createComputers(store: Store, now: () => number = Date.now) {
  const codes = new Map<string, { owner: string; until: number }>()
  let wrong: number[] = []
  const live = new Map<string, Live>()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false })
  const controlSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_CONTROL, perMessageDeflate: false })
  const viewerSockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false })

  let cache: ComputerRecord[] | undefined
  const load = async () => (cache ??= ((await store.settings.get(SETTING)) as ComputerRecord[] | undefined) ?? [])
  // One change after the other: two at once would each write a list without the other's.
  let last: Promise<unknown> = Promise.resolve()
  const change = <T>(next: (all: ComputerRecord[]) => { all: ComputerRecord[]; result: T }): Promise<T> => {
    const run = last.then(async () => {
      const { all, result } = next(await load())
      await store.settings.set(SETTING, all.length > 0 ? all : undefined)
      cache = all
      return result
    })
    last = run.catch(() => {})
    return run
  }
  const mine = async (owner: string, id: string) => {
    const found = (await load()).find((c) => c.id === id && c.owner === owner)
    if (!found) throw new ComputerNotFound('computer not found')
    return found
  }

  const alive = (socket: WebSocket) => {
    let heard = true
    socket.on('pong', () => { heard = true })
    const timer = setInterval(() => {
      if (!heard) return socket.terminate()
      heard = false
      socket.ping()
    }, ALIVE_MS)
    timer.unref()
    socket.on('close', () => clearInterval(timer))
    socket.on('error', () => {})
  }

  /** Whole screens are in a list of their own, so that nothing for agents finds them. `personal`: a person at a page asks. */
  const shared = (l: Live | undefined, window: string, personal: boolean): l is Live => l !== undefined && (l.windows.some((w) => w.id === window) || (personal && l.screens.some((s) => s.id === window)))

  const state = (l: Live | undefined, window: string) => {
    const w = l?.windows.find((x) => x.id === window)
    if (l?.screens.some((s) => s.id === window)) return l.dark.has(window) ? 'none' : 'waiting'
    return !w ? 'closed' : w.minimized ? 'minimized' : l?.dark.has(window) ? 'none' : 'waiting'
  }

  /** Viewers of windows that are not ticked any more are told, and let go. */
  function letGo(l: Live, keep: (window: string) => boolean) {
    for (const [window, viewers] of l.viewers) {
      if (keep(window)) continue
      l.viewers.delete(window)
      l.video.delete(window)
      for (const v of viewers) {
        say(v.socket, { type: 'state', state: 'closed' })
        v.socket.close(1000)
      }
    }
  }

  const giveUp = (l: Live, why: string) => { for (const ask of [...l.asks.values()]) ask.fail(new NotDone(why)) }

  function heard(l: Live, m: Record<string, unknown>) {
    if (m.type === 'windows') {
      if (!Array.isArray(m.windows) || m.windows.length > MAX_WINDOWS) throw new Error('windows')
      // It was on its way when somebody pressed Stop.
      if (m.stops !== l.stops) return
      l.windows = m.windows.map((w: Record<string, unknown>) => {
        if (typeof w?.id !== 'string' || !WINDOW_ID.test(w.id)) throw new Error('window id')
        return { id: w.id, title: words(w.title, 300), app: words(w.app, 100), minimized: w.minimized === true, ...(typeof w.parent === 'string' && WINDOW_ID.test(w.parent) ? { parent: w.parent } : {}), ...(words(w.asked, 100) ? { asked: words(w.asked, 100) } : {}) }
      })
      const screens = m.screens ?? []
      if (!Array.isArray(screens) || screens.length > MAX_SCREENS || screens.some((s) => !WINDOW_ID.test(String(s?.id)))) throw new Error('screens')
      l.screens = screens.map((s: Record<string, unknown>) => ({ id: String(s.id), title: words(s.title, 100) || 'Whole screen' }))
      l.acts = m.acts === true
      l.steps = m.steps === true
      l.zoom = m.zoom === true
      if (typeof m.control === 'boolean') l.control = m.control
      if (typeof m.apps === 'boolean') l.apps = m.apps
      letGo(l, (window) => shared(l, window, true))
      for (const [window, viewers] of l.viewers) if (state(l, window) === 'minimized') for (const v of viewers) say(v.socket, { type: 'state', state: 'minimized' })
      return
    }
    if (m.type === 'done') {
      const ask = l.asks.get(String(m.ask))
      // It took too long, and nobody waits for it any more.
      if (!ask) return
      if (typeof m.problem === 'string') return ask.fail(new NotDone(words(m.problem, 500) || 'It did not work.'))
      const p = (m.picture ?? {}) as Record<string, unknown>
      const size = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 8192
      if (m.picture !== undefined && (typeof p.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(p.data) || !size(p.width) || !size(p.height))) throw new Error('done')
      return ask.done({ title: words(m.title, 300), app: words(m.app, 100), ...(typeof m.text === 'string' ? { text: m.text.slice(0, MAX_TEXT) } : {}), ...(typeof m.note === 'string' ? { note: words(m.note, 1000) } : {}), ...(m.picture !== undefined ? { picture: { data: p.data as string, mime_type: 'image/jpeg', width: p.width as number, height: p.height as number } } : {}) })
    }
    if (m.type === 'answer') {
      const ask = l.asks.get(String(m.ask))
      if (!ask) return
      if (typeof m.problem === 'string') return ask.fail(new NotDone(words(m.problem, 500) || 'It did not work.'))
      if (Array.isArray(m.apps)) return ask.done(m.apps.slice(0, MAX_APPS).flatMap((a: Record<string, unknown>) => (words(a?.name, 100) && words(a?.app, 100) ? [{ name: words(a.name, 100), app: words(a.app, 100), each: a.each === true, ...(words(a.by, 100) ? { by: words(a.by, 100), open: a.open === true } : {}) }] : [])))
      if (!Array.isArray(m.windows)) throw new Error('answer')
      return ask.done(m.windows)
    }
    // Sealed between the page and the app: it is passed on, and cannot be read here.
    if (m.type === 'control' || m.type === 'control-end') {
      const to = l.controllers.get(String(m.view))
      if (m.type === 'control-end') {
        l.controllers.delete(String(m.view))
        if (to) over(to)
      }
      else if (typeof m.data !== 'string' || m.data.length > MAX_CONTROL) throw new Error('control')
      else if (to?.readyState === to?.OPEN) to?.send(m.data)
      return
    }
    const window = typeof m.window === 'string' ? m.window : ''
    if (m.type === 'video') {
      const size = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 8192
      if (typeof m.codec !== 'string' || !/^[\w.]{1,40}$/.test(m.codec) || !size(m.width) || !size(m.height)) throw new Error('video')
      const video = { codec: m.codec, width: m.width as number, height: m.height as number }
      if (!l.viewers.has(window)) return
      l.video.set(window, video)
      l.dark.delete(window)
      for (const v of l.viewers.get(window)!) {
        v.whole = false
        say(v.socket, { type: 'video', ...video })
      }
      return
    }
    if (m.type === 'gone') {
      l.video.delete(window)
      l.dark.add(window)
      for (const v of l.viewers.get(window) ?? []) say(v.socket, { type: 'state', state: state(l, window) })
      return
    }
    throw new Error('type')
  }

  function picture(l: Live, data: Buffer) {
    if (data.length <= HEAD_BYTES) throw new Error('picture')
    const window = data.toString('latin1', 0, ID_BYTES)
    const viewers = l.viewers.get(window)
    if (!viewers || !l.video.has(window)) return
    const whole = data[ID_BYTES] === 1
    const rest = data.subarray(ID_BYTES)
    let ask = false
    for (const v of viewers) {
      if (whole) v.whole = true
      if (!v.whole) continue
      if (v.socket.bufferedAmount > SLOW_BYTES) {
        v.whole = false
        ask = true
        continue
      }
      v.socket.send(rest)
    }
    if (ask) say(l.socket, { type: 'whole', window })
  }

  /** Asks the app for something, and waits for its answer. */
  function request<T>(l: Live, message: Record<string, unknown>): Promise<T> {
    if (l.asks.size >= MAX_ASKS) throw new NotDone('Too much at once for this computer. Do one thing after the other.')
    const ask = randomBytes(8).toString('hex')
    return new Promise<T>((resolve, reject) => {
      const end = () => {
        clearTimeout(timer)
        l.asks.delete(ask)
      }
      const timer = setTimeout(() => l.asks.get(ask)?.fail(new NotDone('That computer did not answer in time. Read the window again before you repeat anything.')), ACT_MS)
      l.asks.set(ask, { done: (answer) => { end(); resolve(answer as T) }, fail: (error) => { end(); reject(error) } })
      say(l.socket, { ...message, ask })
    })
  }
  const withApps = async (owner: string, id: string): Promise<Live> => {
    const { name } = await mine(owner, id)
    const l = live.get(id)
    if (!l) throw new NotDone(`${name} is not connected.`)
    if (l.apps === undefined) throw new NotDone('Agentry Link on that computer is too old for this. Ask the person to install the new one.')
    if (!l.apps) throw new NotDone(`Programs may not be asked for on ${name}. The person can turn it on there ("Agents may ask for programs"), or tick a window.`)
    return l
  }

  return {
    /** A code that connects one computer to `owner`, for 10 minutes. */
    newCode(owner: string): { code: string; expiresAt: number } {
      for (const [code, c] of codes) if (c.until <= now() || c.owner === owner) codes.delete(code)
      const code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('')
      codes.set(code, { owner, until: now() + CODE_MS })
      return { code, expiresAt: now() + CODE_MS }
    },
    /** Trades a code for the key of one computer. The key is returned here and nowhere else. */
    async redeem(given: unknown, name: unknown): Promise<{ record: ComputerRecord; key: string }> {
      wrong = wrong.filter((t) => t > now() - WRONG_MS)
      if (wrong.length >= WRONG_TRIES) throw new CodeRefused(true)
      const code = typeof given === 'string' ? given.toUpperCase().replace(/[\s-]/g, '') : ''
      const found = codes.get(code)
      if (!found || found.until <= now()) {
        wrong.push(now())
        throw new CodeRefused(false)
      }
      codes.delete(code)
      const key = `${LINK_KEY_PREFIX}${randomBytes(24).toString('hex')}`
      const record: ComputerRecord = { id: `cmp_${randomBytes(8).toString('hex')}`, owner: found.owner, name: words(name, 100) || 'Computer', hash: sha(key), createdAt: Math.floor(now() / 1000) }
      await change((all) => {
        if (all.filter((c) => c.owner === found.owner).length >= MAX_PER_OWNER) throw new TooManyComputers(`You have ${String(MAX_PER_OWNER)} computers. Remove one first.`)
        return { all: [...all, record], result: undefined }
      })
      return { record, key }
    },
    async list(owner: string) {
      return (await load()).filter((c) => c.owner === owner).map((c) => {
        const l = live.get(c.id)
        return { id: c.id, object: 'computer', name: c.name, connected: l !== undefined, windows: l?.windows ?? [], ...(l?.screens.length ? { screens: l.screens } : {}), ...(l?.control === undefined ? {} : { control: l.control }), ...(l?.apps === undefined ? {} : { apps: l.apps }), created_at: c.createdAt }
      })
    },
    /** The program of a shared window; of a dialog, that of the window it came from. */
    programOf(id: string, window: string): string | undefined {
      const windows = live.get(id)?.windows ?? []
      const w = windows.find((x) => x.id === window)
      return (windows.find((x) => x.id === w?.parent) ?? w)?.app
    },
    /** For the activity: the program and the computer, without the title. */
    nameOf(owner: string, id: string, window: string): string | undefined {
      const app = this.programOf(id, window)
      const c = cache?.find((x) => x.id === id && x.owner === owner)
      return app && c ? `${app} on ${c.name}` : undefined
    },
    async remove(owner: string, id: string) {
      await mine(owner, id)
      await change((all) => ({ all: all.filter((c) => c.id !== id), result: undefined }))
      live.get(id)?.socket.close(4001, 'removed')
    },
    /** Takes every window away at once; the app then unticks them. Only the person at that computer ticks them again. */
    async stop(owner: string, id: string) {
      await mine(owner, id)
      const l = live.get(id)
      if (!l) return
      l.stops += 1
      l.windows = []
      l.screens = []
      letGo(l, () => false)
      giveUp(l, STOPPED)
      say(l.socket, { type: 'stop', stops: l.stops })
    },
    /** Asks the app to do one thing in one window, for an agent. */
    async act(owner: string, id: string, window: string, action: Record<string, unknown>): Promise<Acted> {
      await mine(owner, id)
      const l = live.get(id)
      if (!l?.windows.some((w) => w.id === window)) throw new ComputerNotFound('window not found')
      if (!l.acts) throw new NotDone('Agentry Link on that computer is too old for this. Ask the person to install the new one.')
      if (action.do === 'steps' && !l.steps) throw new NotDone('Agentry Link on that computer is too old for several steps at once. Do them one by one with the other computer_ tools.')
      if (action.do === 'zoom' && !l.zoom) throw new NotDone('Agentry Link on that computer is too old to look closer. Ask the person to install the new one.')
      return request<Acted>(l, { type: 'act', window, action })
    },
    /** The programs an agent may ask for there. */
    apps: async (owner: string, id: string): Promise<ComputerApp[]> => request(await withApps(owner, id), { type: 'app' }),
    /** Opens a program and shares its windows. `asked`: the caller asked the person; without it the app does, on that computer. */
    async openApp(owner: string, id: string, app: string, asked: boolean): Promise<SharedWindow[]> {
      const l = await withApps(owner, id)
      const windows = await request<unknown[]>(l, { type: 'app', app, ...(asked ? { asked: true } : {}) })
      return l.windows.filter((w) => windows.includes(w.id))
    },
    /** The app's connection. False when the key is not that of a computer. */
    async accept(key: string | undefined, req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
      const hash = key?.startsWith(LINK_KEY_PREFIX) ? sha(key) : undefined
      const record = hash === undefined ? undefined : (await load()).find((c) => c.hash === hash)
      if (!record) return false
      sockets.handleUpgrade(req, socket, head, (ws) => {
        live.get(record.id)?.socket.close(4002, 'connected again')
        const l: Live = { socket: ws, windows: [], screens: [], viewers: new Map(), video: new Map(), dark: new Set(), stops: 0, acts: false, steps: false, zoom: false, asks: new Map(), controllers: new Map() }
        live.set(record.id, l)
        alive(ws)
        ws.on('close', () => {
          letGo(l, () => false)
          giveUp(l, 'That computer is not connected any more.')
          for (const c of l.controllers.values()) over(c)
          l.controllers.clear()
          if (live.get(record.id) === l) live.delete(record.id)
        })
        ws.on('message', (data, binary) => {
          try {
            if (binary) picture(l, data as Buffer)
            else heard(l, JSON.parse((data as Buffer).toString('utf8')) as Record<string, unknown>)
          } catch {
            ws.close(1008, 'not understood')
          }
        })
        say(ws, { type: 'hello', name: record.name })
      })
      return true
    },
    /** One window, live. A whole screen only for a person (`personal`); its picture is sealed for a browser they allowed there. */
    async watch(owner: string, id: string, window: string, personal: boolean, req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
      await mine(owner, id)
      const l = live.get(id)
      if (!shared(l, window, personal)) throw new ComputerNotFound('window not found')
      viewerSockets.handleUpgrade(req, socket, head, (ws) => {
        alive(ws)
        const viewer: Viewer = { socket: ws, whole: false }
        const viewers = l.viewers.get(window) ?? new Set<Viewer>()
        l.viewers.set(window, viewers.add(viewer))
        const video = l.video.get(window)
        say(ws, video ? { type: 'video', ...video } : { type: 'state', state: state(l, window) })
        say(l.socket, { type: viewers.size === 1 ? 'watch' : 'whole', window })
        ws.on('close', () => {
          viewers.delete(viewer)
          if (viewers.size > 0 || l.viewers.get(window) !== viewers) return
          l.viewers.delete(window)
          l.video.delete(window)
          l.dark.delete(window)
          say(l.socket, { type: 'unwatch', window })
        })
      })
    },
    /** Control of one window by hand. The app asks the person there, and decides; nothing here says who may. */
    async control(owner: string, id: string, window: string, req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
      await mine(owner, id)
      const l = live.get(id)
      if (!shared(l, window, true)) throw new ComputerNotFound('window not found')
      if (l.control === undefined) throw new NotDone('Agentry Link on that computer is too old for this. Install the new one.')
      if (l.controllers.size >= MAX_CONTROLLERS) throw new NotDone('Too many pages want to control this computer.')
      controlSockets.handleUpgrade(req, socket, head, (ws) => {
        const view = randomBytes(8).toString('hex')
        let [second, count] = [0, 0]
        l.controllers.set(view, ws)
        alive(ws)
        ws.on('message', (data, binary) => {
          if (l.controllers.get(view) !== ws) return
          const now = Math.floor(Date.now() / 1000)
          if (second !== now) [second, count] = [now, 0]
          if (binary || ++count > MOST_CONTROL_A_SECOND || l.socket.bufferedAmount > MOST_CONTROL_WAITING) ws.terminate()
          else say(l.socket, { type: 'control', view, window, data: (data as Buffer).toString('utf8') })
        })
        ws.on('close', () => {
          if (l.controllers.delete(view)) say(l.socket, { type: 'control-gone', view })
        })
      })
    },
    close() {
      for (const ws of controlSockets.clients) ws.terminate()
      for (const l of live.values()) l.socket.terminate()
      for (const ws of viewerSockets.clients) ws.terminate()
    },
  }
}
