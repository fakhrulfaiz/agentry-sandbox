// desktop-mcp: a dependency-free stdio MCP server (JSON-RPC 2.0, one message per line) that lets an agent use the
// desktop on display :99 like a person: see it (screenshot) and act (click, move, drag, scroll, type, key, open_app).
// Every action returns a fresh screenshot and says what it did. Actions refuse while the person holds control (GET /control
// on 6081), and when the place they mean has changed since the last picture (looks.mjs). Apps can be read and used by the
// names of their parts (apps.mjs).
import { createInterface } from 'node:readline'
import { execFile, spawn } from 'node:child_process'
import { recordStep, openedText } from './recording.mjs'
import { typeSecret, xdotoolTypeStdin } from './secret-typing.mjs'
import { APP_ENV, clean, createApps, Refused } from './apps.mjs'
import { elsewhere, NOTHING, outdated, recall, remember, squares, told } from './looks.mjs'

const WIDTH = 1280
const HEIGHT = 800
/** The bar at the bottom, with its clock, is not compared. */
const ROWS = 760
const env = { ...process.env, ...APP_ENV, DISPLAY: ':99' }
const apps = createApps({ env })
const KEY = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+){0,3}$/
const BUSY = 'The person has control of the screen right now. Wait, or ask them to hand it back.'
const APPS = {
  browser: ['sh', '-c', 'exec chromium-agentry'],
  terminal: ['xfce4-terminal'],
  files: ['pcmanfm'],
  editor: ['mousepad'],
  firefox: ['firefox-agentry'],
}

const xdo = (args) => new Promise((resolve, reject) => {
  execFile('xdotool', args, { env, timeout: 5000 }, (err) => (err ? reject(err) : resolve()))
})
/** Runs a program and gives what it writes. */
const output = (cmd, args, input) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { env, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 }, (err, out) => (err ? reject(err) : resolve(out)))
  child.stdin.on('error', () => {})
  child.stdin.end(input)
})
const jpeg = async (rgb) => (await output('convert', ['-size', `${WIDTH}x${HEIGHT}`, '-depth', '8', 'rgb:-', '-quality', '70', 'jpeg:-'], rgb)).toString('base64')
/** The screen and its windows now. An image without the driver, or a driver that fails, gives no windows. */
async function look() {
  const [rgb, windows] = await Promise.all([output('import', ['-window', 'root', '-depth', '8', 'rgb:-']), apps.has() ? apps.windows().catch(() => []) : []])
  return { rgb, windows, seen: squares(rgb, WIDTH, HEIGHT) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function personHasControl() {
  try {
    const r = await fetch('http://127.0.0.1:6081/control', { signal: AbortSignal.timeout(2000) })
    return (await r.json()).holder === 'person'
  } catch { return false }
}

const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi
const xy = (a, kx = 'x', ky = 'y') => int(a[kx], 0, WIDTH - 1) && int(a[ky], 0, HEIGHT - 1)
const pt = (a, kx = 'x', ky = 'y') => [String(a[kx]), String(a[ky])]
const num = (d) => ({ type: 'integer', description: d })
const str = (d) => ({ type: 'string', description: d })
const BY_NAME = { part: str('A part of an app, from read, such as "w1000003-4f2a91bc". Better than a position.'), name: str('Or the words on it, such as "Save". It must be the only one in the window in front.') }
const tools = [
  { name: 'screenshot', description: 'Take a screenshot of the whole screen (1280x800). Coordinates for the other tools are pixels in this image.', inputSchema: { type: 'object', properties: {} } },
  { name: 'zoom', description: 'Look closer at a part of the screen, such as small text. The picture is for reading only: positions for the other tools stay those of the whole screen.', inputSchema: { type: 'object', properties: { x: num('left edge'), y: num('top edge'), width: num('at least 40'), height: num('at least 25') }, required: ['x', 'y', 'width', 'height'] } },
  { name: 'read', description: 'Read the window in front: its parts as text, each with a mark in brackets, such as [w1000003-4f2a91bc] push button "Save". Give that mark as part to click or type. For every app but the browser, which has tools of its own. Faster and surer than a screenshot.', inputSchema: { type: 'object', properties: { window: str('Another window, by its id from read, such as "w1000003".'), find: str('Give only the parts with these words.') } } },
  { name: 'click', description: 'Click a part of an app (part or name), or a position in the last picture.', inputSchema: { type: 'object', properties: { ...BY_NAME, x: num('x pixel'), y: num('y pixel'), button: { type: 'integer', enum: [1, 2, 3], description: '1 left (default), 2 middle, 3 right' }, double: { type: 'boolean' } } },
    run: async (a) => { const b = a.button ?? 1; if (!xy(a) || ![1, 2, 3].includes(b)) return false; await xdo(['mousemove', ...pt(a), 'click', ...(a.double === true ? ['--repeat', '2'] : []), String(b)]); recordStep({ kind: 'click', text: `Clicked at (${a.x}, ${a.y})`, x: a.x, y: a.y }); return true } },
  { name: 'move', description: 'Move the mouse pointer (hover).', inputSchema: { type: 'object', properties: { x: num('x pixel'), y: num('y pixel') }, required: ['x', 'y'] },
    run: async (a) => { if (!xy(a)) return false; await xdo(['mousemove', ...pt(a)]); return true } },
  { name: 'drag', description: 'Press at one position, drag, and release at another.', inputSchema: { type: 'object', properties: { from_x: num('start x'), from_y: num('start y'), to_x: num('end x'), to_y: num('end y') }, required: ['from_x', 'from_y', 'to_x', 'to_y'] },
    run: async (a) => {
      if (!xy(a, 'from_x', 'from_y') || !xy(a, 'to_x', 'to_y')) return false
      await xdo(['mousemove', ...pt(a, 'from_x', 'from_y'), 'mousedown', '1'])
      await sleep(100)
      await xdo(['mousemove', ...pt(a, 'to_x', 'to_y')])
      await sleep(100)
      await xdo(['mouseup', '1']); return true
    } },
  { name: 'scroll', description: 'Scroll at a position. dy > 0 scrolls down, dy < 0 up (1-20 notches). To get to a file in the file manager, do not scroll: type the start of its name, then Escape, and it is selected.', inputSchema: { type: 'object', properties: { x: num('x pixel'), y: num('y pixel'), dy: num('notches, negative is up') }, required: ['x', 'y', 'dy'] },
    run: async (a) => { if (!xy(a) || !int(a.dy, -20, 20) || a.dy === 0) return false; await xdo(['mousemove', ...pt(a), 'click', '--repeat', String(Math.abs(a.dy)), a.dy > 0 ? '5' : '4']); recordStep({ kind: 'scroll', text: a.dy > 0 ? 'Scrolled down' : 'Scrolled up', x: a.x, y: a.y }); return true } },
  { name: 'type', description: 'Type text into a field of an app (part or name), or without them where the focus is. Never use this for a password; use type_secret.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, ...BY_NAME, replace: { type: 'boolean', description: 'Clear the field first.' } }, required: ['text'] },
    run: async (a) => { if (typeof a.text !== 'string' || a.text.length === 0 || a.text.length > 1000) return false; await xdo(['type', '--delay', '5', '--', a.text]); recordStep({ kind: 'type', text: `Typed ${a.text.length} characters` }); return true } },
  { name: 'type_secret', description: 'Type the value of a Vault secret granted to you (for example a password) into the focused field, without ever seeing it. Click the field first, then call this. For a Vault login: click the username field and call with field "username", then click the password field and call again (password is the default); it refuses when the page is not the login\'s site. Use request_sign_in when no secret fits or a code or captcha is needed. If a site needs a login and none is listed, ask with secret_request kind login. You get only the name and length back.', inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'The secret name, such as SITE_PASSWORD or HN_LOGIN.' }, field: { type: 'string', enum: ['password', 'username'], description: 'Default password. username is only for a login.' } }, required: ['name'] },
    secret: true },
  { name: 'key', description: 'Press a key or chord, with xdotool names, such as Return, Tab, ctrl+l, ctrl+shift+Tab.', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    run: async (a) => { if (typeof a.key !== 'string' || !KEY.test(a.key)) return false; await xdo(['key', '--', a.key]); recordStep({ kind: 'key', text: `Pressed ${a.key}` }); return true } },
  { name: 'open_app', description: 'Open an app on the desktop: browser, terminal, files, editor or firefox (only on a desktop that has it).', inputSchema: { type: 'object', properties: { app: { type: 'string', enum: Object.keys(APPS) } }, required: ['app'] },
    run: async (a) => {
      if (typeof a.app !== 'string' || !Object.hasOwn(APPS, a.app)) return false
      const [cmd, ...args] = APPS[a.app]
      spawn('setsid', [cmd, ...args], { env, detached: true, stdio: 'ignore' }).unref()
      recordStep({ kind: 'open', text: `Opened ${a.app}` })
      await sleep(1500); return true
    } },
]

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
/** An answer with the picture, which is then the one that positions are read from. */
async function shown(now, words, { isError = false, refused } = {}) {
  remember({ ...now, refused })
  return { content: [...(words ? [{ type: 'text', text: words }] : []), { type: 'image', data: await jpeg(now.rgb), mimeType: 'image/jpeg' }], ...(isError ? { isError: true } : {}) }
}
/** What an action did. One that seems to have done nothing gets a little more time to show it. */
async function after(before, name, words) {
  await sleep(300)
  let now = await look()
  const did = () => told(before, now, { width: WIDTH, rows: ROWS })
  for (let i = 0; i < 3 && name !== 'move' && did() === NOTHING; i++) {
    await sleep(200)
    now = await look()
  }
  return shown(now, [words, did()].filter(Boolean).join(' '))
}
/** Where an action happens, for those that name a place. */
const placeOf = { click: ['x', 'y'], scroll: ['x', 'y'], drag: ['from_x', 'from_y'] }
const named = (a) => a.part !== undefined || a.name !== undefined

async function call(name, given) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) return text(`Unknown tool: ${name}`, true)
  let args = given && typeof given === 'object' ? given : {}
  try {
    if (name === 'screenshot') return await shown(await look())
    if (name === 'zoom') {
      const { x, y, width: w, height: h } = args
      if (!int(x, 0, WIDTH - 40) || !int(y, 0, HEIGHT - 25) || !int(w, 40, WIDTH - x) || !int(h, 25, HEIGHT - y)) return text(`Invalid arguments for zoom. The screen is ${WIDTH}x${HEIGHT}.`, true)
      const { rgb } = await look()
      const data = await output('convert', ['-size', `${WIDTH}x${HEIGHT}`, '-depth', '8', 'rgb:-', '-crop', `${w}x${h}+${x}+${y}`, '+repage', '-resize', `${WIDTH}x${HEIGHT}`, '-quality', '80', 'jpeg:-'], rgb)
      return { content: [{ type: 'image', data: data.toString('base64'), mimeType: 'image/jpeg' }] }
    }
    if (name === 'read') {
      if (!apps.has()) return text('This desktop cannot read apps. Use a screenshot and positions.', true)
      const { text: words, browser } = await apps.read(args)
      return { ...text(words), _meta: { browser } }
    }
    if (await personHasControl()) return text(BUSY, true)
    let called
    if (named(args) && (name === 'click' || name === 'type')) {
      if (!apps.has()) return text('This desktop cannot find parts by name. Use a position.', true)
      const { part, name: words, ...rest } = args
      const { x, y, called: found } = await apps.place({ part, name: words })
      if (name === 'type') {
        await tools.find((t) => t.name === 'click').run({ x, y })
        await sleep(150)
        if (args.replace === true) await xdo(['key', '--', 'ctrl+a'])
        args = rest
      } else args = { ...rest, x, y }
      called = found
    } else if (args.replace === true) return text('replace needs part or name.', true)
    const before = await look()
    if (!called) {
      const last = recall()
      const [kx, ky] = placeOf[name] ?? []
      const at = kx && xy(args, kx, ky) ? { x: args[kx], y: args[ky] } : undefined
      const why = at ? outdated(last, before, at, { width: WIDTH, height: HEIGHT }) : ['type', 'key', 'type_secret'].includes(name) ? elsewhere(last, before.windows) : undefined
      if (why) return await shown(before, `Not done: ${why}. This is the screen now. Do it again only when it is still right.`, { isError: true, refused: at })
    }
    if (tool.secret) {
      const r = await typeSecret(args, { dir: process.env.DSH_SECRETS_DIR, type: (value) => xdotoolTypeStdin(value, env) })
      if (!r.ok) return text(r.text, true)
      return await after(before, name, r.text)
    }
    const ok = await tool.run(args)
    if (!ok) return text(`Invalid arguments for ${name}. The screen is ${WIDTH}x${HEIGHT}.`, true)
    return await after(before, name, called ? `Done: ${name} on ${clean(called)}.` : `Done: ${name}.`)
  } catch (e) {
    if (e instanceof Refused) return { ...text(e.message, true), _meta: { browser: e.browser } }
    return text(`${name} failed: ${e instanceof Error ? e.message : String(e)}`, true)
  }
}

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
const quit = () => { apps.stop(); process.exit(0) }
let pending = 0
let closed = false
const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  pending += 1
  try { await handle(line) } finally { pending -= 1; if (closed && pending === 0) quit() }
})
async function handle(line) {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m === null || typeof m !== 'object' || m.id === undefined) return // notifications need no answer
  if (m.method === 'initialize') {
    send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'desktop', version: '1.0.0' } } })
  } else if (m.method === 'tools/list') {
    send({ id: m.id, result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } })
  } else if (m.method === 'tools/call') {
    send({ id: m.id, result: await call(m.params?.name, m.params?.arguments) })
  } else if (m.method === 'ping') {
    send({ id: m.id, result: {} })
  } else {
    send({ id: m.id, error: { code: -32601, message: 'Method not found' } })
  }
}
rl.on('close', () => { closed = true; if (pending === 0) quit() })
