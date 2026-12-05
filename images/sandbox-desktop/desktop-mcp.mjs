// desktop-mcp: a dependency-free stdio MCP server (JSON-RPC 2.0, one message per line) that lets an agent use the
// desktop on display :99 like a person: see it (screenshot) and act (click, move, drag, scroll, type, key, open_app).
// Every action returns a fresh screenshot. Actions refuse while the person holds control (GET /control on 6081).
import { createInterface } from 'node:readline'
import { execFile, spawn } from 'node:child_process'
import { recordStep, openedText } from './recording.mjs'
import { typeSecret, xdotoolTypeStdin } from './secret-typing.mjs'

const WIDTH = 1280
const HEIGHT = 800
const env = { ...process.env, DISPLAY: ':99' }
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
const shot = () => new Promise((resolve, reject) => {
  execFile('import', ['-window', 'root', '-quality', '70', 'jpeg:-'], { env, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
    (err, out) => (err ? reject(err) : resolve(out.toString('base64'))))
})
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
const tools = [
  { name: 'screenshot', description: 'Take a screenshot of the whole screen (1280x800). Coordinates for the other tools are pixels in this image.', inputSchema: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click at a screen position.', inputSchema: { type: 'object', properties: { x: num('x pixel'), y: num('y pixel'), button: { type: 'integer', enum: [1, 2, 3], description: '1 left (default), 2 middle, 3 right' }, double: { type: 'boolean' } }, required: ['x', 'y'] },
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
  { name: 'scroll', description: 'Scroll at a position. dy > 0 scrolls down, dy < 0 up (1-20 notches).', inputSchema: { type: 'object', properties: { x: num('x pixel'), y: num('y pixel'), dy: num('notches, negative is up') }, required: ['x', 'y', 'dy'] },
    run: async (a) => { if (!xy(a) || !int(a.dy, -20, 20) || a.dy === 0) return false; await xdo(['mousemove', ...pt(a), 'click', '--repeat', String(Math.abs(a.dy)), a.dy > 0 ? '5' : '4']); recordStep({ kind: 'scroll', text: a.dy > 0 ? 'Scrolled down' : 'Scrolled up', x: a.x, y: a.y }); return true } },
  { name: 'type', description: 'Type text into the focused window. Never use this for a password; use type_secret.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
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
async function call(name, args) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) return text(`Unknown tool: ${name}`, true)
  try {
    if (name === 'screenshot') return { content: [{ type: 'image', data: await shot(), mimeType: 'image/jpeg' }] }
    if (await personHasControl()) return text(BUSY, true)
    if (tool.secret) {
      const r = await typeSecret(args && typeof args === 'object' ? args : {}, { dir: process.env.DSH_SECRETS_DIR, type: (value) => xdotoolTypeStdin(value, env) })
      if (!r.ok) return text(r.text, true)
      await sleep(300)
      return { content: [{ type: 'text', text: r.text }, { type: 'image', data: await shot(), mimeType: 'image/jpeg' }] }
    }
    const ok = await tool.run(args && typeof args === 'object' ? args : {})
    if (!ok) return text(`Invalid arguments for ${name}. The screen is ${WIDTH}x${HEIGHT}.`, true)
    await sleep(300)
    return { content: [{ type: 'text', text: `Done: ${name}.` }, { type: 'image', data: await shot(), mimeType: 'image/jpeg' }] }
  } catch (e) {
    return text(`${name} failed: ${e instanceof Error ? e.message : String(e)}`, true)
  }
}

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
let pending = 0
let closed = false
const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  pending += 1
  try { await handle(line) } finally { pending -= 1; if (closed && pending === 0) process.exit(0) }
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
rl.on('close', () => { closed = true; if (pending === 0) process.exit(0) })
