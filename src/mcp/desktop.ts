/**
 * The screen of a desktop, for agents that come in through `/mcp`. The desktop image has its own MCP server
 * (`images/sandbox-desktop/desktop-mcp.mjs`), which Agentry's agents use directly. Here each call starts that program
 * once through envd, hands it one message, and passes its picture on, so nothing keeps running between calls.
 *
 * `type_secret` of the image is left out on purpose, and the program is not told where a chat's secrets are.
 */
import { runInEnvd, sq, type SandboxApi, type WireSandbox } from '../client/index.ts'
import { schema, Shown, str, strs, type Args, type Tool } from './tool.ts'

export const DESKTOP_IMAGE = 'ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1'
const SERVER = '/usr/local/lib/agentry/desktop-mcp.mjs'
/** How long a screen may take to come up after its sandbox started. */
const SCREEN_SECONDS = 30
const NOT_A_DESKTOP = 44
const NO_SCREEN = 45
const PERSON = 46

/** The screen does not answer (yet). */
class NoScreen extends Error {}

interface Screen { width: number; height: number; image: { data: string; mimeType: string } }

/**
 * Runs one action of the image's server in the sandbox (a stopped one starts first) and gives the screen after it.
 * `before` is a piece of script that runs once the screen is there.
 */
async function act(api: SandboxApi, id: string, name: string, args: Args = {}, before = ''): Promise<Screen> {
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const script = [
    `[ -f ${SERVER} ] || exit ${String(NOT_A_DESKTOP)}`,
    `end=$(($(date +%s) + ${String(SCREEN_SECONDS)}))`,
    `until size=$(curl -sf -m 2 http://127.0.0.1:6081/screen.json); do [ "$(date +%s)" -lt "$end" ] || exit ${String(NO_SCREEN)}; sleep 0.3; done`,
    before,
    `printf '%s\\n' "$size"`,
    // Through a file: the program leaves when its input ends, and a pipe would then lose all but the first 64 KB.
    'out=$(mktemp)',
    `printf '%s\\n' ${sq(line)} | env -u DSH_SECRETS_DIR DISPLAY=:99 node ${SERVER} >"$out"`,
    'cat "$out"; rm -f "$out"',
  ].filter(Boolean).join('\n')
  const r = await runInEnvd(api.envd(id), 'agent', script, { timeoutMs: (SCREEN_SECONDS + 60) * 1000 })
  if (r.code === NOT_A_DESKTOP) throw new Error('This sandbox has no screen. Make a desktop with desktop_start (without an id).')
  if (r.code === NO_SCREEN) throw new NoScreen('The screen does not answer yet. Try again in a few seconds.')
  if (r.code === PERSON) throw new Error('The person has control of the screen right now. Wait, or ask them to hand it back.')
  const [size = '', answer = ''] = r.stdout.split('\n')
  let result: { isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] }
  let screen: { width: number; height: number }
  try {
    screen = JSON.parse(size) as typeof screen
    result = (JSON.parse(answer) as { result: typeof result }).result
  } catch {
    throw new Error(`The screen could not be used: ${r.stderr.trim().slice(-500) || `exit code ${String(r.code)}`}`)
  }
  if (result.isError) throw new Error(result.content.find((c) => c.type === 'text')?.text ?? `${name} failed`)
  const image = result.content.find((c) => c.type === 'image')
  if (!image?.data) throw new Error('There is no picture of the screen.')
  return { width: screen.width, height: screen.height, image: { data: image.data, mimeType: image.mimeType ?? 'image/jpeg' } }
}

const px = (description: string) => ({ type: 'integer', minimum: 0, description })
const DESK = { id: { type: 'string', description: 'The id of the desktop (sbx_...), from desktop_start or sandbox_list.' } }

/** A tool that is one action of the image's server under another name. */
const action = (name: string, description: string, properties: Record<string, unknown>, required: string[]): Tool => ({
  name: `desktop_${name}`,
  description,
  inputSchema: schema({ ...DESK, ...properties }, ['id', ...required]),
  run: async (api, { id, ...args }) => new Shown({ done: name }, (await act(api, String(id), name, args)).image),
})

/** `http` and `https` only: anything else could open files of the sandbox or be read as a flag of the browser. */
function webAddress(url: string): string {
  let parsed: URL | undefined
  try { parsed = new URL(url) } catch { /* said below */ }
  if (parsed?.protocol !== 'http:' && parsed?.protocol !== 'https:') throw new Error('url must be a whole http or https address, such as https://example.com')
  return parsed.href
}

export const DESKTOP_TOOLS: Tool[] = [
  {
    name: 'desktop_start',
    description: 'Start a desktop: a sandbox with a screen, a browser, a terminal and files, which a person can watch live. It is not the person\'s own computer: when they say "my computer", "my laptop" or "my window", call computer_list instead. With id it starts that desktop again; without, it makes a new one, which counts against your limits. Returns a picture of the screen and screen_url. Open screen_url for the person once, in their own browser, so that they can watch and take control.',
    inputSchema: schema({
      id: { type: 'string', description: 'A desktop you already have (see sandbox_list). Omit to make a new one.' },
      name: { type: 'string', description: 'Short name for a new one, such as "Website check".' },
      allowed_sites: { type: 'array', items: { type: 'string' }, description: 'For a new one: it reaches only these hosts, such as example.com or *.example.com. Omit for the whole internet.' },
    }),
    run: async (api, a, { page }) => {
      const sites = strs(a.allowed_sites)
      const s: WireSandbox = str(a.id)
        ? await api.start(str(a.id)!)
        : await api.create({ name: str(a.name) ?? 'Desktop', template: { image: DESKTOP_IMAGE, env: { DISPLAY: ':99' }, ...(sites.length > 0 ? { network: 'sites' as const, allowed_sites: sites } : {}) } })
      const about = { id: s.id, name: s.name, state: s.state, screen_url: `${page}/#/screen/${s.id}` }
      try {
        const { image, ...size } = await act(api, s.id, 'screenshot')
        return new Shown({ ...about, ...size }, image)
      } catch (error) {
        // It is made and running, so its id must not get lost with the error.
        if (error instanceof NoScreen) return { ...about, note: error.message }
        throw error
      }
    },
  },
  action('screenshot', 'Look at the screen of a desktop. Positions for the other tools are pixels in this picture.', {}, []),
  {
    name: 'desktop_open',
    description: 'Open a web address in the browser of a desktop, or an app. Give url or app. A page may still be loading in the picture you get; look again with desktop_screenshot.',
    inputSchema: schema({ ...DESK, url: { type: 'string', description: 'A whole http or https address.' }, app: { type: 'string', enum: ['browser', 'terminal', 'files', 'editor'] } }, ['id']),
    run: async (api, a) => {
      if (a.url === undefined) return new Shown({ done: 'open' }, (await act(api, String(a.id), 'open_app', { app: a.app })).image)
      const url = webAddress(String(a.url))
      // This does not go through the image's server, which is what asks who has control.
      const open = [
        `case "$(curl -s -m 2 http://127.0.0.1:6081/control)" in *'"holder":"person"'*) exit ${String(PERSON)};; esac`,
        `DISPLAY=:99 setsid nohup chromium-agentry ${sq(url)} </dev/null >/dev/null 2>&1 &`,
        'sleep 3',
      ].join('\n')
      return new Shown({ done: 'open', url }, (await act(api, String(a.id), 'screenshot', {}, open)).image)
    },
  },
  action('click', 'Click on the screen of a desktop.', { x: px('x pixel'), y: px('y pixel'), button: { type: 'integer', enum: [1, 2, 3], description: '1 left (default), 2 middle, 3 right' }, double: { type: 'boolean' } }, ['x', 'y']),
  action('type', 'Type text into the field that has the focus; click it first. At most 1000 characters. Never type passwords: ask the person to take control and sign in.', { text: { type: 'string', maxLength: 1000 } }, ['text']),
  action('key', 'Press a key or a combination, with xdotool names, such as Return, Tab, ctrl+l or ctrl+shift+Tab.', { key: { type: 'string' } }, ['key']),
  action('scroll', 'Scroll at a position. dy above 0 scrolls down, below 0 up.', { x: px('x pixel'), y: px('y pixel'), dy: { type: 'integer', minimum: -20, maximum: 20, description: 'Turns of the wheel, not 0' } }, ['x', 'y', 'dy']),
  action('drag', 'Press at one position, move, and release at another.', { from_x: px('start x'), from_y: px('start y'), to_x: px('end x'), to_y: px('end y') }, ['from_x', 'from_y', 'to_x', 'to_y']),
  action('move', 'Move the pointer without clicking, to see what appears.', { x: px('x pixel'), y: px('y pixel') }, ['x', 'y']),
]

/**
 * Where people open the page: the setting, else the address the caller itself used (only a plain host and port, as the
 * header is the caller's own word), else `self`.
 */
export const pageUrl = (publicUrl: string | null, host: string | undefined, self: string): string =>
  publicUrl ?? (host && /^(?:[\w.-]+|\[[\da-fA-F:]+\])(?::\d{1,5})?$/.test(host) ? `http://${host}` : self)
