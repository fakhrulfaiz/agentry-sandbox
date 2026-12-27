/**
 * What was done with a person's sandboxes and computers, and with which key: the Activity view of the page. It says
 * "Ran git" or "Typed in EXCEL.EXE", never the arguments, the text or a window's title, because those may hold secrets.
 */
import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import type { ActivityEntry, Store } from './store/types.ts'

export const ACTIVITY_DAYS = 30
/** For each key, so that one with much to say does not push out what another did. */
export const ACTIVITY_PER_KEY = 5_000

const SANDBOX: Record<string, string> = {
  'POST ': 'Made a sandbox', 'DELETE ': 'Deleted the sandbox', 'POST start': 'Started the sandbox', 'POST stop': 'Stopped the sandbox', 'POST reset': 'Reset the sandbox',
  'POST snapshots': 'Saved a snapshot', 'POST restore': 'Put a snapshot back', 'PUT network': 'Changed which sites it may use', 'PUT keep-running': 'Changed if it keeps running', 'PUT desktop-browser': 'Changed its browser',
}
const INSIDE: Record<string, string> = {
  'process.Process/Start': 'Ran a program', files: 'Wrote a file', 'filesystem.Filesystem/Remove': 'Deleted a file', 'filesystem.Filesystem/Move': 'Moved a file',
}
export const DID: Record<string, string> = { read: 'Read', click: 'Clicked', type: 'Typed', key: 'Pressed a key', scroll: 'Scrolled', steps: 'Did several things', zoom: 'Looked closer' }

/** One request to `/v1` in words, or undefined for what only looks, or is too small to list. */
export function described(method: string, path: string): { did: string; on?: string } | undefined {
  const [, a, id, action = '', ...rest] = path.split('/').filter(Boolean)
  if (a === 'sandboxes') {
    const on = id ? { on: decodeURIComponent(id) } : {}
    if (action === 'envd') {
      const did = method === 'POST' ? INSIDE[rest.join('/')] : undefined
      return did ? { did, ...on } : undefined
    }
    if (action === 'ports') return method === 'POST' && rest.join('/') === '6081/control' ? { did: 'Took or gave back control of the screen', ...on } : undefined
    const did = SANDBOX[`${method} ${action}`]
    return did ? { did, ...on } : undefined
  }
  if (a === 'snapshots' && id === 'import' && method === 'POST') return { did: 'Brought in a snapshot' }
  if (a === 'snapshots' && id && method === 'DELETE') return { did: 'Deleted a snapshot' }
  if (a === 'computers' && id === 'codes') return { did: 'Made a code to connect a computer' }
  if (a === 'computers' && id && method === 'DELETE') return { did: 'Removed a computer' }
  if (a === 'computers' && action === 'apps' && method === 'POST') return { did: 'Asked for a program on a computer' }
  if (a === 'computers' && action === 'stop') return { did: 'Stopped sharing of a computer' }
  return undefined
}

/** The name of the program a command starts, and nothing after it. */
export function programOf(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined
  const words = command.trim().split(/\s+/)
  // `KEY=value git pull`: the value may be a secret, and with a quote it may go on in the next word.
  const at = words.findIndex((w) => !/^\w+=/.test(w))
  const first = words[at] ?? ''
  if (words.slice(0, Math.max(at, 0)).some((w) => /[^\w=.,:/@%+-]/.test(w))) return undefined
  const name = posix.basename(first)
  return /^[\w.+-]{1,40}$/.test(name) ? name : undefined
}

const TOOLS: Record<string, string> = {
  sandbox_create: 'Made a sandbox', sandbox_start: 'Started the sandbox', sandbox_stop: 'Stopped the sandbox', sandbox_delete: 'Deleted the sandbox', sandbox_read_file: 'Read a file', sandbox_write_file: 'Wrote a file',
  sandbox_snapshot: 'Saved a snapshot', sandbox_restore: 'Put a snapshot back', sandbox_delete_snapshot: 'Deleted a snapshot', desktop_start: 'Started a desktop', desktop_open: 'Opened something on the desktop',
  desktop_read: 'Read the browser', desktop_screenshot: 'Looked at the screen', desktop_drag: 'Dragged', desktop_move: 'Moved the pointer',
}
/** One call of a tool of `/mcp` in words; undefined for lists. Computers say it themselves, with the program. */
export function describedTool(name: string, args: Record<string, unknown>): { did: string; on?: string } | undefined {
  const on = typeof args.id === 'string' && args.id ? { on: args.id.slice(0, 80) } : {}
  if (name === 'sandbox_exec') {
    const program = programOf(args.command)
    return { did: program ? `Ran ${program}` : 'Ran a command', ...on }
  }
  const did = TOOLS[name] ?? (name.startsWith('desktop_') ? DID[name.slice('desktop_'.length)] : undefined)
  if (name === 'computer_app') return args.app ? { did: 'Asked for a program on a computer' } : undefined
  return did ? { did, ...on } : undefined
}

export function createActivity(store: Store, now: () => number = Date.now) {
  let last = 0
  return {
    /** Never holds up or breaks the request it is about. */
    add(entry: Omit<ActivityEntry, 'id' | 'at'>): void {
      // Two in the same millisecond keep their order.
      const at = now()
      last = Math.max(last + 1, at * 1000)
      const id = `act_${last.toString(36).padStart(11, '0')}${randomBytes(4).toString('hex')}`
      void store.activity.add({ id, at, ...entry }).catch((e: unknown) => console.error('activity was not saved:', e instanceof Error ? e.message : e))
    },
    list: (owner: string, opts: { limit: number; before?: string }) => store.activity.list(owner, opts),
  }
}
