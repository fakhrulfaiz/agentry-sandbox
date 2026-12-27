/**
 * The screen of a desktop, for agents that come in through `/mcp`. The desktop image has its own MCP server
 * (`images/sandbox-desktop/desktop-mcp.mjs`), which Agentry's agents use directly. Here each call starts that program
 * once through envd, hands it one message, and passes its picture on, so nothing keeps running between calls.
 *
 * `type_secret` of the image is left out on purpose, and the program is not told where a chat's secrets are.
 */
import { readFileSync } from 'node:fs'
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

const READY = [
  `[ -f ${SERVER} ] || exit ${String(NOT_A_DESKTOP)}`,
  `end=$(($(date +%s) + ${String(SCREEN_SECONDS)}))`,
  `until size=$(curl -sf -m 2 http://127.0.0.1:6081/screen.json); do [ "$(date +%s)" -lt "$end" ] || exit ${String(NO_SCREEN)}; sleep 0.3; done`,
]
async function inside(api: SandboxApi, id: string, script: string) {
  const r = await runInEnvd(api.envd(id), 'agent', script, { timeoutMs: (SCREEN_SECONDS + 60) * 1000 })
  if (r.code === NOT_A_DESKTOP) throw new Error('This sandbox has no screen. Make a desktop with desktop_start (without an id).')
  if (r.code === NO_SCREEN) throw new NoScreen('The screen does not answer yet. Try again in a few seconds.')
  if (r.code === PERSON) throw new Error('The person has control of the screen right now. Wait, or ask them to hand it back.')
  return r
}

interface Screen { width: number; height: number; image: { data: string; mimeType: string }; said: string }

/**
 * Runs one action of the image's server in the sandbox (a stopped one starts first) and gives the screen after it.
 * `before` is a piece of script that runs once the screen is there.
 */
async function act(api: SandboxApi, id: string, name: string, args: Args = {}, before = ''): Promise<Screen> {
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const script = [
    ...READY,
    before,
    `printf '%s\\n' "$size"`,
    // Through a file: the program leaves when its input ends, and a pipe would then lose all but the first 64 KB.
    'out=$(mktemp)',
    `printf '%s\\n' ${sq(line)} | env -u DSH_SECRETS_DIR DISPLAY=:99 node ${SERVER} >"$out"`,
    'cat "$out"; rm -f "$out"',
  ].filter(Boolean).join('\n')
  const r = await inside(api, id, script)
  const [size = '', answer = ''] = r.stdout.split('\n')
  let result: { isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] }
  let screen: { width: number; height: number }
  try {
    screen = JSON.parse(size) as typeof screen
    result = (JSON.parse(answer) as { result: typeof result }).result
  } catch {
    throw new Error(`The screen could not be used: ${r.stderr.trim().slice(-500) || `exit code ${String(r.code)}`}`)
  }
  const said = result.content.find((c) => c.type === 'text')?.text ?? ''
  const image = result.content.find((c) => c.type === 'image')
  // A place that has changed is not used. The picture of now comes with it, to go on from.
  if (result.isError && !image?.data) throw new Error(said || `${name} failed`)
  if (!image?.data) throw new Error('There is no picture of the screen.')
  return { width: screen.width, height: screen.height, image: { data: image.data, mimeType: image.mimeType ?? 'image/jpeg' }, said }
}

const RUN = Buffer.from(readFileSync(new URL('./desktop-run.mjs', import.meta.url))).toString('base64')
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const MOST_STEPS = 10
const DO = ['click', 'type', 'key', 'scroll', 'drag', 'move', 'wait', 'read']

/** Does steps one after the other, and finds parts of the page in the browser (`desktop-run.mjs`). */
async function steps(api: SandboxApi, id: string, list: Args[], picture: boolean): Promise<Shown | string> {
  const job = b64({ steps: list, picture, server: SERVER, devtools: 'http://127.0.0.1:9222', control: 'http://127.0.0.1:6081/control' })
  const { stdout, stderr, code } = await inside(api, id, [
    ...READY,
    // In base64 there is nothing a shell would read as its own.
    `script=$(printf %s '${RUN}' | base64 -d)`,
    `env -u DSH_SECRETS_DIR DISPLAY=:99 AGENTRY_JOB='${job}' node --input-type=module -e "$script"`,
  ].join('\n'))
  let out: { problem?: string; note?: string; text?: string; image?: { data: string; mimeType: string } }
  try {
    out = JSON.parse(stdout) as typeof out
  } catch {
    throw new Error(`The screen could not be used: ${stderr.trim().slice(-500) || `exit code ${String(code)}`}`)
  }
  if (out.problem && !out.image) throw new Error(out.problem)
  const words = [out.problem ?? out.note ?? (out.text ? undefined : 'Done.'), out.text].filter(Boolean).join('\n\n')
  return out.image ? new Shown(words, out.image) : words
}
function checked(list: unknown): Args[] {
  if (!Array.isArray(list) || list.length === 0 || list.length > MOST_STEPS) throw new Error(`steps must be a list of 1 to ${String(MOST_STEPS)}`)
  return list.map((s: unknown, i) => {
    const step = (s ?? {}) as Args
    const good = DO.includes(String(step.do)) && (step.do !== 'wait' || (Number.isInteger(step.ms) && Number(step.ms) > 0 && Number(step.ms) <= 5_000)) && (step.do !== 'read' || i === list.length - 1)
    if (!good) throw new Error(`Step ${String(i + 1)} is not one of ${DO.join(', ')} (wait with ms, at most 5000; read only as the last)`)
    return step
  })
}

const px = (description: string) => ({ type: 'integer', minimum: 0, description })
const DESK = { id: { type: 'string', description: 'The id of the desktop (sbx_...), from desktop_start or sandbox_list.' } }

const PART = { type: 'string', maxLength: 40, description: 'A part of an app or of the page in the browser, from desktop_read, such as "w1000003-4f2a91bc" or "57-3fa2". Better than a position.' }
const NAME = { type: 'string', maxLength: 200, description: 'Or the words on it, such as "Save". It must be in the window in front, and the only one with these words.' }
const WIN = { type: 'string', maxLength: 20, description: 'For read: another window, by its id from desktop_read, such as "w1000003".' }
const CLICK = { part: PART, name: NAME, x: px('x pixel'), y: px('y pixel'), button: { type: 'integer', enum: [1, 2, 3], description: '1 left (default), 2 middle, 3 right' }, double: { type: 'boolean' } }
const TYPE = { text: { type: 'string', maxLength: 1000 }, part: PART, name: NAME, replace: { type: 'boolean', description: 'Clear the field first.' } }
const PICTURE = { type: 'boolean', description: 'false: no picture, only words. Faster.' }

/** A tool that is one action of the image's server under another name; for a part, the script finds it first. */
const action = (name: string, description: string, properties: Record<string, unknown>, required: string[]): Tool => ({
  name: `desktop_${name}`,
  description,
  inputSchema: schema({ ...DESK, ...properties }, ['id', ...required]),
  run: async (api, { id, ...args }) => args.part !== undefined || args.name !== undefined || args.replace !== undefined ? steps(api, String(id), [{ ...args, do: name }], true) : await act(api, String(id), name, args).then((r) => new Shown(r.said || 'Done.', r.image)),
})

/** `http` and `https` only: anything else could open files of the sandbox or be read as a flag of the browser. */
function webAddress(url: string): string {
  let parsed: URL | undefined
  try { parsed = new URL(url) } catch { /* said below */ }
  if (parsed?.protocol !== 'http:' && parsed?.protocol !== 'https:') throw new Error('url must be a whole http or https address, such as https://example.com')
  return parsed.href
}

/** Said with a new desktop while the person shares windows of their own computer: the two are easily mixed up. */
async function ownComputers(api: SandboxApi): Promise<string | undefined> {
  try {
    const shared = (await api.computers()).filter((c) => c.windows.length > 0).map((c) => c.name)
    return shared.length > 0 ? `This is a sandbox, not the person's own computer. They also share windows of their own (${shared.join(', ')}). If they meant that one, use computer_list and the computer_* tools instead.` : undefined
  } catch { return undefined } // a key that may not see computers
}

export const DESKTOP_TOOLS: Tool[] = [
  {
    name: 'desktop_start',
    description: 'Start a sandbox desktop: a separate Linux machine with its own screen, browser, terminal and files, which a person can watch live. It has none of the person\'s own files, apps or sign-ins. When they mean their own machine ("my computer", "my laptop", "my desktop", "my PC", "my window"), call computer_list instead. With id it starts that desktop again; without, it makes a new one, which counts against your limits. Returns a picture of the screen and screen_url. Open screen_url for the person once, in their own browser, so that they can watch and take control.',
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
      const note = await ownComputers(api)
      const about = { id: s.id, name: s.name, state: s.state, screen_url: `${page}/#/screen/${s.id}`, ...(note ? { note } : {}) }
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
  action('screenshot', 'Look at the screen of a sandbox desktop. Positions for the other tools are pixels in this picture.', {}, []),
  action('zoom', 'Look closer at a part of the screen, such as small text. Positions for the other tools stay those of the whole screen.', { x: px('left edge'), y: px('top edge'), width: px('at least 40'), height: px('at least 25') }, ['x', 'y', 'width', 'height']),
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
  {
    name: 'desktop_read',
    description: 'Read the window in front on a sandbox desktop, an app or the page in the browser: its words and its parts, each part you can use with a mark in brackets, such as [w1000003-4f2a91bc] or [57-3fa2]. Give that mark as part to desktop_click or desktop_type, which then find the place themselves. Faster and surer than a picture. It also lists the other windows. An app that does not tell its parts needs desktop_screenshot and positions.',
    inputSchema: schema({ ...DESK, window: WIN, find: { type: 'string', maxLength: 200, description: 'Give only the parts with these words.' } }, ['id']),
    run: (api, a) => steps(api, String(a.id), [{ do: 'read', window: str(a.window), find: str(a.find) }], false),
  },
  action('click', 'Click on a sandbox desktop: a part of an app or of the page in the browser, by its mark or by its words, or a position in the last picture. A position is refused when the screen has changed there since.', CLICK, []),
  action('type', 'Type text into a field of an app or of the page in the browser (part or name), or without them where the focus is. At most 1000 characters. Never type passwords: ask the person to take control and sign in.', TYPE, ['text']),
  action('key', 'Press a key or a combination, with xdotool names, such as Return, Tab, ctrl+l or ctrl+shift+Tab.', { key: { type: 'string' } }, ['key']),
  action('scroll', 'Scroll at a position. dy above 0 scrolls down, below 0 up. To get to a file in the file manager, do not scroll: type the start of its name, then Escape, and it is selected.', { x: px('x pixel'), y: px('y pixel'), dy: { type: 'integer', minimum: -20, maximum: 20, description: 'Turns of the wheel, not 0' } }, ['x', 'y', 'dy']),
  action('drag', 'Press at one position, move, and release at another.', { from_x: px('start x'), from_y: px('start y'), to_x: px('end x'), to_y: px('end y') }, ['from_x', 'from_y', 'to_x', 'to_y']),
  action('move', 'Move the pointer without clicking, to see what appears.', { x: px('x pixel'), y: px('y pixel') }, ['x', 'y']),
  {
    name: 'desktop_steps',
    description: 'Do up to 10 things on a desktop with one call, one after the other: much faster than a call for each. Use it whenever you know the next things already, such as type into a field, Tab, type, Return. Each step takes the same values as the tool of its name. It ends early, and says so, when a step does not work. End with read to get the window as words.',
    inputSchema: schema({
      ...DESK,
      steps: {
        type: 'array', minItems: 1, maxItems: MOST_STEPS,
        items: schema({
          do: { type: 'string', enum: DO, description: 'read only as the last' }, ...CLICK, ...TYPE, key: { type: 'string' }, dy: { type: 'integer', minimum: -20, maximum: 20 },
          from_x: px('For drag'), from_y: px('For drag'), to_x: px('For drag'), to_y: px('For drag'), ms: { type: 'integer', minimum: 1, maximum: 5000, description: 'For wait' }, window: WIN, find: { type: 'string', maxLength: 200 },
        }, ['do']),
      },
      picture: PICTURE,
    }, ['id', 'steps']),
    run: (api, a) => steps(api, String(a.id), checked(a.steps), a.picture !== false),
  },
]

/**
 * Where people open the page: the setting, else the address the caller itself used (only a plain host and port, as the
 * header is the caller's own word), else `self`.
 */
export const pageUrl = (publicUrl: string | null, host: string | undefined, self: string): string =>
  publicUrl ?? (host && /^(?:[\w.-]+|\[[\da-fA-F:]+\])(?::\d{1,5})?$/.test(host) ? `http://${host}` : self)
