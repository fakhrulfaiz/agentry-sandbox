// What an agent may do in a shared window, and nothing more: read, click, type, press keys, scroll. Each request is
// checked here against the list of shared windows, whatever the service has checked before.
import { createHash } from 'node:crypto'

const LARGEST = 1280
/** Enough for a full screen of cells in Excel; the menu above them alone has 130 parts. */
const PARTS = 2_000
const MAX_READ = 30_000
/** Fields that take a value as a whole. A cell of Excel says it does too, but then the value goes to another cell. */
const FIELDS = new Set(['Edit', 'ComboBox', 'Document', 'Spinner'])
const READ_MS = 3_000
/** Web pages tell their parts only after somebody has asked once. */
const AGAIN_MS = 1_000
/** Said by the driver for a window that is busy with a dialog, or has no parts to tell. */
const SILENT = /did not answer/
/** Time for a window to show what an action did, when nothing in it changes. */
const SETTLE_MS = 500
/** A window that has changed and looks the same twice, this long apart, has settled. */
const SAME_MS = 80
/** One that never keeps still, such as a video, is not waited for longer. */
const MOVING_MS = 1_500
const MOST_STEPS = 10
/** Between two steps: time for a menu or a dialog to open. */
const STEP_MS = 150
const MOST_WAIT = 3_000
/** The service waits a minute at most, and the last step may take a while itself. */
const STEPS_MS = 25_000
const MAX_TEXT = 2_000
/** Time for a program to put what it copied on the clipboard. */
const COPY_MS = 300
const MODIFIERS = new Map([['ctrl', 'ctrl'], ['control', 'ctrl'], ['shift', 'shift'], ['alt', 'alt'], ['option', 'alt']])
const NAMES = new Map([['enter', 'return'], ['return', 'return'], ['esc', 'escape'], ['escape', 'escape'], ['tab', 'tab'], ['space', 'space'], ['backspace', 'backspace'], ['delete', 'delete'], ['del', 'delete'],
  ['up', 'up'], ['down', 'down'], ['left', 'left'], ['right', 'right'], ['home', 'home'], ['end', 'end'], ['pageup', 'pageup'], ['page_up', 'pageup'], ['prior', 'pageup'], ['pagedown', 'pagedown'], ['page_down', 'pagedown'], ['next', 'pagedown']])

/** What runs when the person takes control may end. */
const GRACE_MS = 1_000

/** Time for Excel to take a cell in. Without it, it lost about one cell in ten that came right after, and typing that again takes longer. */
const CELL_MS = 120
/** A cell takes about 0.3 s, and a second try 1 s. */
const MOST_CELLS = 120

/** What each number in the driver's list stands for. */
const partsOf = (tree) => new Map([...tree.matchAll(/^\s*- \[(\d+)\] (\w+)(?: "([^"]*)")?(.*)$/gm)].map(([, n, kind, name = '', rest]) => [Number(n), {
  kind: kind === 'DataItem' && /^[A-Z]{1,3}\d{1,7}$/.test(name) ? 'Cell' : kind, name, value: /^ \[value="(.*?)"(?= id=| selected=| actions=|\])/.exec(rest)?.[1] ?? '', selected: / selected=true\b/.test(rest),
}]))
const column = (letters) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
const letters = (n) => (n > 0 ? letters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)) : '')
/** Which text goes to which cell, when a table is typed from `start`. */
function plan(start, text) {
  const [, c, r] = /^([A-Z]+)(\d+)$/.exec(start)
  return text.replace(/\n$/, '').split('\n').flatMap((row, i) => row.split('\t').map((t, j) => [`${letters(column(c) + j)}${Number(r) + i}`, t])).filter(([, t]) => t)
}

/** The driver's list, without what an agent does not need, and with empty cells together on one line. */
export function tidy(tree) {
  const lines = []
  for (const raw of tree.split('\n')) {
    const line = raw.replace(/ ?actions=\[[a-z_,]*\]\]$/, ']').replace(/ selected=false(?=[ \]])/, '').replace(/\[selected=false\]$/, '').replace(/^(\s*- \[\d+\] \w+ "[^"]+".*?) ?\bid=\S+?(?=\]$| selected=)/, '$1').replace(/ ?\[\]$/, '')
    const [, space, number, name] = /^(\s*)- (\[\d+\]) DataItem "([^"]*)"$/.exec(line) ?? []
    if (number && lines.at(-1)?.startsWith(`${space}- empty: `)) lines[lines.length - 1] += ` ${number}${name}`
    else lines.push(number ? `${space}- empty: ${number}${name}` : line)
  }
  return lines.map((l) => l.replace(/^ +/, (s) => s.slice(0, s.length / 2))).join('\n')
}

export class Refused extends Error {}
const LEAVES = 'This key leaves the window, so it is not allowed.'
const PAUSED = 'The person stopped agents: no agent may use this computer until they allow it again. Stop here, and tell them what was done.'
const HELD = 'The person has control of this computer right now. Wait, and read the window again after.'
const whole = (n, from, to) => Number.isInteger(n) && n >= from && n <= to

/** `ctrl+shift+Tab` as the driver wants it. Keys that leave the window, or belong to Windows, are refused. */
export function parseKey(text) {
  const words = typeof text === 'string' ? text.toLowerCase().split('+').map((w) => w.trim()) : []
  const last = words.pop()
  const key = NAMES.get(last) ?? (/^([a-z0-9]|f([1-9]|1[0-2]))$/.test(last ?? '') ? last : undefined)
  const modifiers = [...new Set(words.map((w) => MODIFIERS.get(w)))]
  if (!key || modifiers.includes(undefined)) throw new Refused('This key is not known or not allowed. Use names such as Return, Tab, Escape, Down, F5, ctrl+s or ctrl+shift+Tab.')
  const has = (m) => modifiers.includes(m)
  if ((has('alt') && (key === 'tab' || key === 'escape')) || (has('ctrl') && (key === 'escape' || has('alt')))) throw new Refused(LEAVES)
  return { key, modifiers }
}

/**
 * @param {{
 *   driver: { call(name: string, args: object): Promise<any>, stop(): void },
 *   target(id: string): { handle: number, pid: number, title: string, app: string, minimized: boolean, width: number, height: number } | undefined,
 *   toPicture(png: Buffer, largest: number, part?: { x: number, y: number, width: number, height: number }): { data: string, width: number, height: number, from: { width: number, height: number } },
 *   mayFront(): boolean, mayPaste(): boolean, clipboard(): number | undefined, dialogs(id: string): { id: string, title: string, shared?: boolean }[], keys?(w: object, text: string, check: () => void): Promise<boolean>, leaves?(key: string, modifiers: string[]): boolean, inFront?<T>(act: () => Promise<T>): Promise<T>, onAct(busy: string | undefined, did?: object): void, wait?: (ms: number) => Promise<void>, clock?: () => number,
 * }} o `clipboard` is undefined where the system does not say when it changes. `dialogs` are the windows an action opened; one with `shared: false` cannot be used, and its title is not told. `leaves`: keys
 * that leave the window on this system, besides those `parseKey` knows. `keys` writes with real keys in the window in front (hands.mjs), and says false when it is not in front any more. `inFront` runs what brings a window to the front (quiet.mjs).
 * `pictures`: whether this system can take them. `onTook` gets how long each part of an action took.
 */
export function createActing({ driver: plain, target, toPicture, mayFront, mayPaste, clipboard, dialogs, keys, leaves = () => false, inFront = (act) => act(), pictures = true, onAct, onTook = () => {}, wait: sleep = (ms) => new Promise((r) => setTimeout(r, ms)), clock = Date.now }) {
  /** How often and how long each kind of work was done in this action. Never what was read or typed. */
  let took = {}
  async function timed(what, run) {
    const from = clock()
    try { return await run() } finally {
      const [times, ms] = took[what] ?? [0, 0]
      took[what] = [times + 1, ms + clock() - from]
    }
  }
  /** The window whose picture the driver took with its last look. It takes a position only in that one. */
  let pictured
  const driver = {
    async call(name, args) {
      if (name === 'get_window_state') pictured = args.include_screenshot === false ? undefined : args.window_id
      return timed(name !== 'get_window_state' ? 'act' : args.include_accessibility_tree === false ? 'picture' : 'read', () => plain.call(name, args))
    },
    stop: () => plain.stop(),
  }
  const wait = (ms) => timed('wait', () => sleep(ms))
  const noPicture = (a) => !pictures || a.picture === false
  /** What the agent saw last of each window: `read` names the numbers of its parts, `shown` the picture. */
  let seen = new Map()
  let last = Promise.resolve()
  /** The number Windows gave the clipboard when an agent copied something. It changes with each copy, also the person's. */
  let copied
  let round = 0
  /** The person controls a window by hand. Windows they may have changed have to be read again after. */
  let held = false
  let unread = new Set()
  /** The window was read after the last thing that was done in it, so it has settled. */
  let looked = false
  /** The person said stop; the windows stay shared. */
  let paused = false
  /** The service waits a minute at most for one request. */
  let until = 0

  function find(id) {
    if (paused) throw new Refused(PAUSED)
    if (held) throw new Refused(HELD)
    const w = target(id)
    if (!w) throw new Refused('There is no such shared window. Call computer_list.')
    if (w.minimized) throw new Refused('This window is minimized. Ask the person to open it.')
    return { ...w, at: { pid: w.pid, window_id: w.handle } }
  }
  const failed = (r, w) => {
    const code = r.structuredContent?.code ?? r.structuredContent?.refusal?.code
    if (code === 'stale_element_token') return new Refused('This number is not good any more. Call computer_read again.')
    if (code === 'element_disabled') return new Refused('This is disabled at the moment, so nothing was done. A dialog of the window may be open: call computer_list.')
    if (code === 'background_unavailable') return new Refused(mayFront() ? 'This window does not take that.' : 'This window takes that only when it is in front, and the person does not allow that.')
    return new Refused(`${w.app} did not take that${typeof code === 'string' ? ` (${code.slice(0, 60)})` : ''}. Read the window again, or try another way.`)
  }
  /** First without bringing the window to the front; then with, where the window needs that and the person allows it. */
  async function send(w, name, args) {
    looked = false
    if (pictures && args.x !== undefined && pictured !== w.handle) await driver.call('get_window_state', { ...w.at, include_accessibility_tree: false, max_image_dimension: 0 })
    const r = await driver.call(name, args)
    if (r.isError && r.structuredContent?.code === 'background_unavailable' && mayFront()) await sendInFront(w, name, args)
    else if (r.isError) throw failed(r, w)
  }
  async function sendInFront(w, name, args) {
    looked = false
    const r = await inFront(() => {
      find(w.id)
      return driver.call(name, { ...args, delivery_mode: 'foreground' })
    })
    if (r.isError) throw failed(r, w)
  }
  /** Windows whose program drops letters that come without a key press (winit does), and tells nobody. */
  const deaf = new Set()
  /** Types where the cursor is. The first word shows whether the program takes letters in the background. */
  async function write(w, text) {
    const args = { ...w.at, text }
    const first = /^[^\t\n]+/.exec(text)?.[0]
    if (!pictures || first === undefined) return send(w, 'type_text', args)
    if (!deaf.has(w.id)) {
      const look = async () => mark(pngOf(await driver.call('get_window_state', { ...w.at, include_accessibility_tree: false, max_image_dimension: 0 })))
      const before = await look()
      await send(w, 'type_text', { ...args, text: first })
      const from = clock()
      let isSame = true
      while (before && isSame && clock() - from < SETTLE_MS) {
        await wait(SAME_MS)
        find(w.id)
        isSame = (await look()) === before
      }
      if (!before || !isSame) return first === text ? undefined : send(w, 'type_text', { ...args, text: text.slice(first.length) })
      deaf.add(w.id)
    }
    if (!mayFront()) throw new Refused('Nothing was typed: this program takes letters only when its window is in front, and the person does not allow that. They can: Agentry Link, "May bring a window to the front".')
    if (!keys) return sendInFront(w, 'type_text', args)
    looked = false
    const isIn = await inFront(() => keys(w, text, () => {
      find(w.id)
      if (clock() > until) throw new Refused('This is too long for one go, and only a part was typed. Read the window, and go on from there.')
    }))
    if (!isIn) throw new Refused('Another window came in front, and only a part was typed. Read the window, and go on from there.')
  }
  const pngOf = (r) => r.content?.find((c) => c.type === 'image')?.data
  const mark = (png) => png && createHash('sha1').update(png).digest('base64')
  function picture(w, r) {
    const png = pngOf(r)
    if (!png) throw new Refused('There is no picture of this window at the moment. Try again, or ask the person to look at it.')
    const { from, ...shown } = toPicture(Buffer.from(png, 'base64'), LARGEST)
    seen.set(w.id, { ...seen.get(w.id), look: mark(png), shown: { width: shown.width, height: shown.height, scale: from.width / shown.width, window: `${w.width}x${w.height}` } })
    return shown
  }
  /** A part of the window at its full size, or larger when it is small. The positions stay those of the last picture. */
  async function zoom(w, a) {
    if (!pictures) throw new Refused('There are no pictures of this computer. Use computer_read.')
    const from = position(w, a)
    const { shown } = seen.get(w.id)
    if (!whole(a.width, 20, shown.width - a.x) || !whole(a.height, 20, shown.height - a.y)) throw new Refused(`width and height must be 20 or more, and end inside the last picture, ${shown.width}x${shown.height}.`)
    const r = await driver.call('get_window_state', { ...w.at, include_accessibility_tree: false, max_image_dimension: 0 })
    const png = r.isError ? undefined : pngOf(r)
    if (!png) throw new Refused('There is no picture of this window at the moment. Try again, or ask the person to look at it.')
    const { from: _whole, ...picture } = toPicture(Buffer.from(png, 'base64'), LARGEST, { ...from, width: Math.round(a.width * shown.scale), height: Math.round(a.height * shown.scale) })
    return { picture, note: 'This picture is for reading only. Positions for the other tools stay those of the picture before.' }
  }
  /** A position in the last picture, as a position in the window. */
  function position(w, a) {
    const shown = seen.get(w.id)?.shown
    if (!shown) throw new Refused('Look at the window first, with computer_read.')
    if (!whole(a.x, 0, shown.width - 1) || !whole(a.y, 0, shown.height - 1)) throw new Refused(`x and y must be inside the last picture, ${shown.width}x${shown.height}.`)
    if (shown.window !== `${w.width}x${w.height}`) throw new Refused('The window has another size now. Call computer_read again.')
    return { x: Math.round(a.x * shown.scale), y: Math.round(a.y * shown.scale) }
  }
  const known = (w, a) => seen.get(w.id)?.parts?.get(a.part)
  const sheet = (w) => [...(seen.get(w.id)?.parts?.values() ?? [])].some((p) => p.kind === 'Cell')
  async function reread(w) {
    const r = await driver.call('get_window_state', { ...w.at, include_screenshot: false, max_elements: PARTS, timeout_ms: READ_MS })
    if (r.isError) throw failed(r, w)
    return { now: partsOf(r.structuredContent?.tree_markdown ?? ''), read: r.structuredContent?.snapshot_id }
  }
  function cell(now, fresh, name) {
    const n = [...now].find(([, p]) => p.kind === 'Cell' && p.name === name)?.[0]
    if (n === undefined) throw new Refused(`Cell ${name} is not in view now. Scroll to it and call computer_read.`)
    return { element_token: `${fresh}:${n}` }
  }
  const cells = (now) => new Map([...now.values()].filter((p) => p.kind === 'Cell').map((p) => [p.name, p]))
  async function part(w, a) {
    const read = seen.get(w.id)?.read
    if (!read) throw new Refused('Read the window first, with computer_read.')
    if (!whole(a.part, 0, 100_000) || !known(w, a)) throw new Refused('part must be a number from the last computer_read of this window.')
    if (!sheet(w)) return { element_token: `${read}:${a.part}` }
    // The numbers of cells go by their place on the screen, so after scrolling the same number is another cell.
    const { kind, name } = known(w, a)
    const { now, read: fresh } = await reread(w)
    if (kind === 'Cell') return cell(now, fresh, name)
    const n = now.get(a.part)
    if (n?.kind !== kind || n.name !== name) throw new Refused('The window has changed. Call computer_read again.')
    return { element_token: `${fresh}:${a.part}` }
  }

  async function read(w, a) {
    const find = typeof a.find === 'string' && a.find.trim() ? { query: a.find.trim().slice(0, 200) } : {}
    const look = () => driver.call('get_window_state', { ...w.at, ...(noPicture(a) ? { include_screenshot: false } : { max_image_dimension: 0 }), max_elements: PARTS, timeout_ms: READ_MS, ...find })
    const silent = () => SILENT.test(r.structuredContent?.tree_markdown ?? r.content?.find((c) => c.type === 'text')?.text ?? '')
    let r = await look()
    const asked = seen.has(w.id) || [...partsOf(r.structuredContent?.tree_markdown ?? '').values()].some((p) => p.kind === 'Cell')
    if (!r.isError && !asked && !silent()) {
      await wait(AGAIN_MS)
      r = await look()
    }
    if (r.isError) throw failed(r, w)
    const s = r.structuredContent ?? {}
    const tree = s.tree_markdown ?? ''
    seen.set(w.id, { ...seen.get(w.id), read: s.snapshot_id, parts: partsOf(tree) })
    let text = tidy(tree)
    const cut = text.length > MAX_READ
    if (cut) text = text.slice(0, text.lastIndexOf('\n', MAX_READ))
    text = silent() ? `(This window does not tell its parts.${pictures ? ' Use positions in the picture.' : ' There are no pictures of this computer either.'})` : `${text}${cut || s.truncated ? '\n(There are more parts. Use find.)' : ''}`
    return noPicture(a) ? { text } : { text, picture: picture(w, r) }
  }
  /**
   * A click opens a cell for editing, and Escape closes it again: it stays selected. A cell that is cut off at the edge, or
   * has something over it, does not get the click, and what is typed then would replace another cell: so this looks.
   */
  async function select(w, name, { now, read: fresh }) {
    await send(w, 'click', { ...w.at, ...cell(now, fresh, name) })
    await send(w, 'press_key', { ...w.at, key: 'escape' })
    for (let i = 0; ; i++) {
      const after = await reread(w)
      if (cells(after.now).get(name)?.selected) return after
      if (i === 1) throw new Refused(`Cell ${name} could not be selected, so nothing was typed there. It may be cut off at the edge of the window, or have something over it. Click a cell beside it, go there with the arrow keys, and type without part.`)
      await wait(STEP_MS)
    }
  }
  /**
   * Types a table from the cell `start`, or from the selected one. One cell after the other, because Excel loses letters
   * that come while it enters a cell. It still misses a cell now and then, so what did not change is typed again.
   */
  async function fill(w, start, text) {
    let at = await reread(w)
    const from = start ?? [...cells(at.now).values()].find((c) => c.selected)?.name
    if (!from) throw new Refused('No cell is selected in view. Give the number of a cell as part.')
    const table = plan(from, text)
    if (table.length > MOST_CELLS) throw new Refused(`Fill at most ${MOST_CELLS} cells at once.`)
    if (start) at = await select(w, from, at)
    else await send(w, 'press_key', { ...w.at, key: 'escape' })
    const before = cells(at.now)
    await enter(w, text)
    const missed = (after) => table.filter(([name, t]) => after.has(name) && t !== after.get(name).value && ['', before.get(name)?.value].includes(after.get(name).value))
    for (let i = 0; ; i++) {
      at = await reread(w)
      if (missed(cells(at.now)).length > 0) {
        // It may only be late.
        await wait(SETTLE_MS)
        at = await reread(w)
      }
      const lost = missed(cells(at.now))
      if (lost.length === 0 || i === 2 || clock() > until) break
      for (const [name, t] of lost.slice(0, 15)) {
        if (clock() > until) break
        at = await select(w, name, at)
        await enter(w, t)
      }
    }
    const after = cells(at.now)
    looked = true
    const list = (names) => `${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}`
    const same = missed(after).map(([name]) => name)
    const hidden = table.map(([name]) => name).filter((name) => !after.has(name))
    return [same.length && `These cells did not change, check them: ${list(same)}.`, hidden.length && `Not checked, because not in view: ${list(hidden)}.`].filter(Boolean).join(' ')
  }
  async function enter(w, text) {
    for (const piece of text.replace(/[^\t\n]$/, '$&\n').split(/([\t\n])/)) {
      // This takes a while: the window may be unticked by now.
      find(w.id)
      if (piece === '\t' || piece === '\n') {
        await send(w, 'press_key', { ...w.at, key: piece === '\t' ? 'tab' : 'return' })
        await wait(CELL_MS)
      } else if (piece) {
        await send(w, 'type_text', { ...w.at, text: piece })
        // Excel completes "Room 1" to "Room 10" of a cell above. Delete takes that away again.
        if (/^[^=+\-\d]/.test(piece)) await send(w, 'press_key', { ...w.at, key: 'delete' })
      }
    }
  }
  /** What the person copied may be a password, and what is pasted into a window an agent can read. */
  function refusePaste() {
    if (!mayPaste() && (copied === undefined || clipboard() !== copied)) throw new Refused(`Pasting is off, because the clipboard ${clipboard() === undefined ? 'may have' : 'has'} something the person copied. Use computer_type for text${clipboard() === undefined ? '' : ', or copy it yourself first'}. The person can allow it in Agentry Link.`)
  }
  const actions = {
    async click(w, a) {
      if (a.button !== undefined && a.button !== 'left' && a.button !== 'right') throw new Refused('button must be left or right.')
      const where = a.part === undefined ? position(w, a) : undefined
      if (!where && known(w, a)?.kind !== 'Cell' && /^paste\b/i.test(known(w, a)?.name ?? '')) refusePaste()
      if (!where && known(w, a)?.kind === 'Cell' && a.button !== 'right' && a.double !== true) await select(w, known(w, a).name, await reread(w))
      else await send(w, 'click', { ...w.at, ...(where ?? (await part(w, a))), ...(a.button === 'right' ? { button: 'right' } : {}), ...(a.double === true ? { count: 2 } : {}) })
      return `${a.double === true ? 'double-clicked' : a.button === 'right' ? 'right-clicked' : 'clicked'}`
    },
    async type(w, a) {
      if (typeof a.text !== 'string' || a.text === '' || a.text.length > MAX_TEXT) throw new Refused(`text must have 1 to ${MAX_TEXT} characters.`)
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(a.text)) throw new Refused('text has characters that are not text. For keys use computer_key.')
      if (a.part === undefined) {
        if (a.replace === true) throw new Refused('replace needs a part: the number of the field.')
        const told = /[\t\n]/.test(a.text) && sheet(w) ? await fill(w, undefined, a.text) : await write(w, a.text)
        return [`typed ${a.text.length} characters`, told]
      }
      const kind = known(w, a)?.kind
      if (kind === 'Cell') return [`typed ${a.text.length} characters`, await fill(w, known(w, a).name, a.text)]
      const field = { ...w.at, ...(await part(w, a)) }
      if (FIELDS.has(kind) && a.replace !== true) await send(w, 'type_text', { ...field, text: a.text })
      else {
        // The click puts the cursor there, so that a key such as Return comes to this field after.
        await send(w, 'click', field)
        // Some fields take only typing.
        if (!FIELDS.has(kind) || (await driver.call('set_value', { ...field, value: a.text })).isError) {
          if (a.replace === true) await send(w, 'hotkey', { ...w.at, keys: ['ctrl', 'a'] })
          await write(w, a.text)
        }
      }
      return `typed ${a.text.length} characters`
    },
    async key(w, a) {
      const { key, modifiers } = parseKey(a.key)
      if (leaves(key, modifiers)) throw new Refused(LEAVES)
      const ctrl = modifiers.includes('ctrl')
      if (ctrl && key === 'v') refusePaste()
      const before = clipboard()
      await (modifiers.length > 0 ? send(w, 'hotkey', { ...w.at, keys: [...modifiers, key] }) : send(w, 'press_key', { ...w.at, key }))
      if (ctrl && (key === 'c' || key === 'x')) {
        await wait(COPY_MS)
        if (clipboard() !== before) copied = clipboard()
      }
      return `pressed ${[...modifiers, key].join('+')}`
    },
    async scroll(w, a) {
      if (!whole(a.dy, -20, 20) || a.dy === 0) throw new Refused('dy must be a whole number from -20 to 20, and not 0.')
      const where = a.x === undefined && a.y === undefined ? { x: Math.round(w.width / 2), y: Math.round(w.height / 2) } : position(w, a)
      await send(w, 'scroll', { ...w.at, ...where, direction: a.dy > 0 ? 'down' : 'up', amount: Math.abs(a.dy) })
      return 'scrolled'
    },
  }

  /** The window once it shows what was done: when it has changed and keeps still, or after a while. */
  async function settled(w) {
    const before = seen.get(w.id)?.look
    const from = clock()
    let last
    for (;;) {
      await wait(SAME_MS)
      if (paused) throw new Refused(PAUSED)
      const now = target(w.id)
      if (!now || now.minimized) return { now }
      const r = await driver.call('get_window_state', { ...w.at, include_accessibility_tree: false, max_image_dimension: 0 })
      const look = mark(pngOf(r))
      const took = clock() - from
      if (r.isError || took >= MOVING_MS || (look === last && (look !== before || took >= SETTLE_MS))) return { now, r }
      last = look
    }
  }
  /** Several things one after the other, which ends at the first that does not work or opens something. */
  async function several(id, a, before, did) {
    const steps = a.steps
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > MOST_STEPS) throw new Refused(`steps must be a list of 1 to ${MOST_STEPS}.`)
    steps.forEach((s, i) => {
      const known = s && typeof s === 'object' && (Object.hasOwn(actions, s.do) || (s.do === 'wait' && whole(s.ms, 1, MOST_WAIT)) || (s.do === 'read' && i === steps.length - 1 && i > 0))
      if (!known) throw new Refused(`Step ${i + 1} is not one of click, type, key, scroll, wait (ms, at most ${MOST_WAIT}), or read as the last.`)
    })
    const told = []
    const from = clock()
    const rest = (i, why) => ({ told: [...told, `Only the first ${i} of ${steps.length} steps were done. ${why}`] })
    for (const [i, s] of steps.entries()) {
      if (i > 0) {
        await wait(STEP_MS)
        if (paused) throw new Refused(PAUSED)
        if (!target(id)) return rest(i, 'The window is closed now, or not shared any more.')
        if (unread.has(id)) return rest(i, 'The person used this computer by hand. Read the window again.')
        if (dialogs(id).some((d) => !before.has(d.id))) return rest(i, 'Look at what opened first.')
        if (clock() - from > STEPS_MS) return rest(i, 'They took long. Go on from there.')
      }
      if (s.do === 'read') return { told, read: s }
      if (s.do === 'wait') {
        await wait(s.ms)
        continue
      }
      try {
        const [what, more] = [await actions[s.do]({ ...find(id), id }, s)].flat()
        did.push(what)
        if (more) told.push(more)
      } catch (e) {
        if (i === 0 || paused || !(e instanceof Refused)) throw e
        return rest(i, `Step ${i + 1}: ${e.message}`)
      }
    }
    return { told }
  }

  async function one(id, a) {
    const w = { ...find(id), id }
    if (a.do !== 'read' && unread.has(id)) throw new Refused('The person used this computer by hand. Call computer_read first.')
    onAct(id)
    until = clock() + 40_000
    const from = clock()
    took = {}
    const did = []
    const log = () => { if (did.length > 0) onAct(id, { title: w.title, app: w.app, did: did.splice(0).join(', ') }) }
    try {
      if (a.do === 'read') {
        const answer = await read(w, a)
        unread.delete(id)
        did.push('read')
        return { title: w.title, app: w.app, ...answer }
      }
      if (a.do === 'zoom') {
        const answer = await zoom(w, a)
        did.push('looked closer')
        return { title: w.title, app: w.app, ...answer }
      }
      if (a.do !== 'steps' && !Object.hasOwn(actions, a.do)) throw new Refused('Not a known action.')
      const before = new Set(dialogs(id).map((d) => d.id))
      let told, again
      if (a.do === 'steps') ({ told, read: again } = await several(id, a, before, did))
      else {
        const [what, more] = [await actions[a.do](w, a)].flat()
        did.push(what)
        told = [more]
      }
      log()
      const { now, r } = looked && noPicture(a) ? { now: target(id), r: {} } : await settled(w)
      const opened = dialogs(id).filter((d) => !before.has(d.id))
      const note = [...told, ...opened.map((d) => (d.shared === false ? 'This opened another window, which is not shared. If you need it, ask the person to share it.' : `This opened another window, which you can use too: ${d.id} "${d.title}".`))].filter(Boolean).join(' ')
      const without = (why) => ({ title: w.title, app: w.app, note: `${why} ${note}`.trim() })
      if (!now) return without('Done. The window is closed now, or not shared any more.')
      if (now.minimized) return without('Done. The window is minimized now.')
      if (again && opened.length === 0) return { title: now.title, app: now.app, ...(note ? { note } : {}), ...(await read({ ...find(id), id }, again)) }
      if (noPicture(a)) return without(pictures ? 'Done.' : 'Done. There are no pictures of this computer: use computer_read to see what changed.')
      if (r.isError) return without('Done, but there is no new picture. Call computer_read.')
      return { title: now.title, app: now.app, ...(note ? { note } : {}), picture: picture({ ...now, id }, r) }
    } finally {
      log()
      onAct(undefined)
      onTook({ do: String(a.do), ms: clock() - from, ...took })
    }
  }
  return {
    /** Does one thing after the other. Throws `Refused` with words for the agent. */
    act(id, action) {
      const mine = round
      const run = last.then(async () => {
        if (mine !== round) throw new Refused(paused ? PAUSED : 'The person stopped this.')
        try {
          return await one(id, action)
        } catch (error) {
          throw paused ? new Refused(PAUSED) : error
        }
      })
      last = run.catch(() => {})
      return run
    },
    /** Agents wait while the person has control. Resolves when nothing of theirs runs any more. */
    async hold(on, windows = []) {
      held = on
      if (!on) return
      unread = new Set(windows)
      seen = new Map()
      const mine = round
      let over = false
      await Promise.race([last.then(() => { over = true }), wait(GRACE_MS)])
      if (!over && mine === round) driver.stop()
    },
    /** Stops agents at once, until `pause(false)`. The windows stay shared, and have to be read again after. */
    pause(on, windows = []) {
      if (on === paused) return
      paused = on
      if (!on) return
      round += 1
      unread = new Set([...unread, ...windows])
      seen = new Map()
      plain.stop()
    },
    /** Breaks off what runs, and drops what waits. */
    stop() {
      round += 1
      seen = new Map()
      copied = undefined
      driver.stop()
    },
    /** The driver is a new one: the numbers it gave are worth nothing now. */
    forget() { seen = new Map(); pictured = undefined },
  }
}
