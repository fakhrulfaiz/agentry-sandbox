/**
 * A Model Context Protocol endpoint (`POST /mcp`, stateless streamable HTTP with JSON responses) that gives any
 * MCP client (Claude Code, Cursor, other harnesses) the same sandboxes as the Agentry API, as tools. It is a client of
 * this service's own public API: the caller's owner-bound key is forwarded, so ownership, limits and the egress
 * guard apply exactly as they do for any other caller.
 */
import type http from 'node:http'
import { posix } from 'node:path'
import { createSandboxApi, runInEnvd, SandboxApiError, type WireSandbox, type WireSnapshot, type WireTemplate } from '../client/index.ts'
import type { KeyLimits } from '../http/owner-keys.ts'
import { COMPUTER_TOOLS } from './computer.ts'
import { DESKTOP_TOOLS, pageUrl } from './desktop.ts'
import { ID, schema, Shown, str, strs, type Args, type Tool } from './tool.ts'

const PROTOCOL = '2025-03-26'
const OUT_MAX = 20_000
const FILE_MAX = 256 * 1024

const tail = (text: string, max: number) => (text.length > max ? `[output cut: last ${String(max)} characters]\n${text.slice(-max)}` : text)
const summary = (s: WireSandbox) => ({ id: s.id, name: s.name, state: s.state, image: s.image, place: s.place, workspace: s.workspace_path, ...(s.error ? { error: s.error } : {}) })
const inWorkspace = (s: WireSandbox, path: string) => (path.startsWith('/') ? path : posix.join(s.workspace_path, path))

export const TOOLS: Tool[] = [
  { name: 'sandbox_list', description: 'List your isolated sandboxes (Linux containers) with their state.', inputSchema: schema({}), run: async (api) => ({ sandboxes: (await api.list()).map(summary) }) },
  {
    name: 'sandbox_create',
    description: 'Create an isolated Linux sandbox (you are `agent` with sudo; internet access, no private networks). Put software in the package lists, not in setup_commands; keep setup_commands trivial. Counts against your limits; delete it when done.',
    inputSchema: schema({
      name: { type: 'string', description: 'Short name, such as "Scraper test".' },
      image: { type: 'string', description: 'Container image. Omit for the standard image (Debian, Python 3, Node 24, git).' },
      packages: { type: 'array', items: { type: 'string' }, description: 'System (apt) packages.' },
      setup_commands: { type: 'array', items: { type: 'string' } },
      internet: { type: 'boolean', description: 'false blocks all outbound traffic. Default true.' },
    }, ['name']),
    run: async (api, a) => {
      const template: WireTemplate = {}
      if (str(a.image)) template.image = str(a.image)!
      if (strs(a.packages).length > 0) template.packages = strs(a.packages)
      if (strs(a.setup_commands).length > 0) template.setup_commands = strs(a.setup_commands)
      if (a.internet === false) template.network = false
      return summary(await api.create({ name: str(a.name) ?? 'Sandbox', ...(Object.keys(template).length > 0 ? { template } : {}) }))
    },
  },
  { name: 'sandbox_start', description: 'Start a stopped sandbox. Files and installed software are kept.', inputSchema: schema(ID, ['id']), run: async (api, a) => summary(await api.start(String(a.id))) },
  { name: 'sandbox_stop', description: 'Stop a running sandbox to free resources. Files and installed software are kept.', inputSchema: schema(ID, ['id']), run: async (api, a) => summary(await api.stop(String(a.id))) },
  { name: 'sandbox_delete', description: 'Delete a sandbox and every file in it. This cannot be undone.', inputSchema: schema(ID, ['id']), run: async (api, a) => { await api.remove(String(a.id)); return { id: String(a.id), deleted: true } } },
  {
    name: 'sandbox_exec',
    description: 'Run a shell command in a sandbox as `agent`, starting in its workspace (a stopped sandbox starts first). Returns the exit code and the end of stdout and stderr.',
    inputSchema: schema({ ...ID, command: { type: 'string' }, timeout_seconds: { type: 'integer', minimum: 1, maximum: 600, description: 'Default 120.' } }, ['id', 'command']),
    run: async (api, a) => {
      const s = await api.get(String(a.id))
      const command = str(a.command)
      if (!command) throw new Error('command is empty')
      const seconds = typeof a.timeout_seconds === 'number' ? Math.min(600, Math.max(1, Math.floor(a.timeout_seconds))) : 120
      const r = await runInEnvd(api.envd(s.id), 'agent', command, { cwd: s.workspace_path, timeoutMs: seconds * 1000 })
      return { exit_code: r.code, stdout: tail(r.stdout, OUT_MAX), stderr: tail(r.stderr, 8_000) }
    },
  },
  {
    name: 'sandbox_read_file',
    description: 'Read a text file (up to 256 KB) from a sandbox. A relative path is inside its workspace.',
    inputSchema: schema({ ...ID, path: { type: 'string' } }, ['id', 'path']),
    run: async (api, a) => {
      const s = await api.get(String(a.id))
      const bytes = await api.envd(s.id).readFile(inWorkspace(s, String(a.path)), 'agent')
      if (bytes.byteLength > FILE_MAX) throw new Error(`the file is ${String(bytes.byteLength)} bytes; the limit is ${String(FILE_MAX)}`)
      return { path: inWorkspace(s, String(a.path)), content: new TextDecoder().decode(bytes) }
    },
  },
  {
    name: 'sandbox_write_file',
    description: 'Write a text file (up to 256 KB) into a sandbox. A relative path is inside its workspace.',
    inputSchema: schema({ ...ID, path: { type: 'string' }, content: { type: 'string' } }, ['id', 'path', 'content']),
    run: async (api, a) => {
      const s = await api.get(String(a.id))
      const bytes = new TextEncoder().encode(String(a.content ?? ''))
      if (bytes.byteLength > FILE_MAX) throw new Error(`the content is ${String(bytes.byteLength)} bytes; the limit is ${String(FILE_MAX)}`)
      await api.envd(s.id).writeFile(inWorkspace(s, String(a.path)), bytes, 'agent')
      return { path: inWorkspace(s, String(a.path)), bytes: bytes.byteLength }
    },
  },
  {
    name: 'sandbox_snapshot',
    description: 'Save a snapshot of a sandbox and wait (up to 10 minutes) until it is ready. level: "workspace" (default) keeps the files in the workspace; "disk" also keeps installed software, where the place supports it. Snapshots count against your limit; delete old ones with sandbox_delete_snapshot.',
    inputSchema: schema({ ...ID, name: { type: 'string', description: 'A short name for the snapshot.' }, level: { type: 'string', enum: ['workspace', 'disk', 'memory'], description: 'Default workspace.' } }, ['id']),
    run: async (api, a) => {
      const level = str(a.level)
      if (level !== undefined && level !== 'workspace' && level !== 'disk' && level !== 'memory') throw new Error('level must be workspace, disk or memory')
      let snap = await api.snapshot(String(a.id), { ...(str(a.name) ? { name: str(a.name)! } : {}), ...(level ? { level } : {}) })
      const until = Date.now() + SNAPSHOT_WAIT_MS
      while (snap.state === 'saving' && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 200))
        snap = await api.getSnapshot(snap.id)
      }
      if (snap.state === 'failed') throw new Error(`the snapshot failed: ${snap.error ?? 'unknown reason'}`)
      return snapSummary(snap)
    },
  },
  {
    name: 'sandbox_restore',
    description: 'Put a ready snapshot back into a sandbox of yours. A workspace snapshot replaces every file in the workspace; a disk or memory snapshot rebuilds the sandbox (only on the place it was taken). Files changed since the snapshot are lost.',
    inputSchema: schema({ ...ID, snapshot: { type: 'string', description: 'The snapshot id (snap_...), from sandbox_list_snapshots.' } }, ['id', 'snapshot']),
    run: async (api, a) => summary(await api.restore(String(a.id), String(a.snapshot))),
  },
  { name: 'sandbox_list_snapshots', description: 'List your snapshots (optionally of one sandbox) with their state and size. A snapshot outlives its sandbox.', inputSchema: schema({ id: { type: 'string', description: "Only this sandbox's snapshots." } }), run: async (api, a) => ({ snapshots: (await api.listSnapshots(str(a.id) ? { sandbox: str(a.id)! } : {})).map(snapSummary) }) },
  { name: 'sandbox_delete_snapshot', description: 'Delete a snapshot and its saved data. This cannot be undone.', inputSchema: schema({ snapshot: { type: 'string' } }, ['snapshot']), run: async (api, a) => { await api.deleteSnapshot(String(a.snapshot)); return { snapshot: String(a.snapshot), deleted: true } } },
  ...DESKTOP_TOOLS,
  ...COMPUTER_TOOLS,
]

const snapSummary = (s: WireSnapshot) => ({ id: s.id, sandbox: s.sandbox_id, name: s.name, level: s.level, state: s.state, size_bytes: s.size_bytes, ...(s.error ? { error: s.error } : {}), created_at: s.created_at })
const SNAPSHOT_WAIT_MS = 10 * 60_000

/** A tool the key can do nothing with is not even listed. */
const mayTool = (may: KeyLimits | undefined, tool: string) => !may || (tool.startsWith('computer_') ? may.computers === 'use' || (may.computers === 'look' && (tool === 'computer_list' || tool === 'computer_read')) : may.sandboxes)

const reply = (res: http.ServerResponse, status: number, body?: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
const text = (value: unknown) => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) })
const content = (answer: unknown) => (answer instanceof Shown ? [text(answer.value), { type: 'image', ...answer.image }] : [text(answer)])

/** The loopback base URL this request arrived on (never taken from the Host header). */
function selfUrl(req: http.IncomingMessage): string {
  const address = (req.socket.localAddress ?? '127.0.0.1').replace(/^::ffff:/, '')
  return `http://${address.includes(':') ? `[${address}]` : address}:${String(req.socket.localPort ?? 80)}`
}

/** Handles one `/mcp` request; `who` is the caller's key and whose sandboxes it opens (already verified by the caller of this function); `publicUrl` is where people open the page. */
export async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse, who: { key: string; owner: string; inner: string; may?: KeyLimits }, readBody: () => Promise<Record<string, unknown>>, publicUrl: string | null, note: (tool: string, args: Args, problem?: string) => void): Promise<void> {
  if (req.method !== 'POST') return reply(res, 405, rpcError(null, -32000, 'use POST'))
  const message = (await readBody()) as { jsonrpc?: string; id?: unknown; method?: string; params?: Args }
  const { id, method, params = {} } = message
  if (id === undefined) return reply(res, 202) // a notification (notifications/initialized, ...)
  if (method === 'initialize') {
    return reply(res, 200, { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'agentry-sandbox', version: '1' }, instructions: 'Two different machines. (1) A sandbox: a separate Linux machine with nothing of the person on it. sandbox_* runs commands and files; desktop_* is a sandbox with a screen that the person can watch. Delete one when done. (2) computer_*: windows of the person\'s own real computer. When they say "my computer", "my laptop", "my desktop", "my PC", "my screen" or "my window", they mean their own: call computer_list, also when they call this service "agentry sandbox" in the same sentence. "A desktop" or no such words: a sandbox. Never use one in place of the other: when the window they need is not shared, ask for its program with computer_app, or say so. Unclear? Ask. Before the first action, say in a few words which of the two you use.' } })
  }
  if (method === 'ping') return reply(res, 200, { jsonrpc: '2.0', id, result: {} })
  if (method === 'tools/list') return reply(res, 200, { jsonrpc: '2.0', id, result: { tools: TOOLS.filter((t) => mayTool(who.may, t.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } })
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params.name && mayTool(who.may, t.name))
    if (!tool) return reply(res, 200, rpcError(id, -32602, `unknown tool "${String(params.name)}"`))
    const api = createSandboxApi({ url: selfUrl(req), key: who.key, owner: who.owner, timeoutMs: 660_000, headers: { 'x-agentry-inner': who.inner, ...(req.headers['x-agentry-asked'] === 'yes' ? { 'x-agentry-asked': 'yes' } : {}) } })
    const args = (params.arguments ?? {}) as Args
    try {
      const answer = content(await tool.run(api, args, { page: pageUrl(publicUrl, req.headers.host, selfUrl(req)) }))
      note(tool.name, args)
      return reply(res, 200, { jsonrpc: '2.0', id, result: { content: answer } })
    } catch (error) {
      const message = error instanceof SandboxApiError || error instanceof Error ? error.message : String(error)
      note(tool.name, args, 'It did not work.')
      return reply(res, 200, { jsonrpc: '2.0', id, result: { content: content({ error: message }), isError: true } })
    }
  }
  return reply(res, 200, rpcError(id, -32601, `method not found: ${String(method)}`))
}
