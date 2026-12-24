import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SandboxApi } from '../src/client/index.ts'
import { ConfigError, loadConfig } from '../src/config.ts'
import { DESKTOP_IMAGE, DESKTOP_TOOLS, pageUrl } from '../src/mcp/desktop.ts'
import { Shown } from '../src/mcp/tool.ts'
import { localEnvd } from './support/local-envd.ts'

const SERVER = '/usr/local/lib/agentry/desktop-mcp.mjs'
const box = { id: 'sbx_1', name: 'Desk', state: 'running', image: DESKTOP_IMAGE, place: 'local', workspace_path: '/workspace' }
const path = process.env.PATH
let dir: string
let holder: string

/** An api whose sandbox is this machine: the script runs in a real `sh`, with stand-ins for the programs of the image. */
function setUp(opts: { desktop?: boolean } = {}) {
  const bin = (name: string, body: string) => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, name), 0o755) }
  bin('curl', `case "$*" in */control*) printf '{"holder":%s}' '${holder}';; *) printf '{"width":1280,"height":800}';; esac`)
  bin('chromium-agentry', `printf '%s\\n' "$#" "$@" > ${dir}/browser`)
  bin('sleep', ':')
  bin('node', `cat > ${dir}/line; env > ${dir}/env; printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Done."},{"type":"image","data":"UElD","mimeType":"image/jpeg"}]}}'`)
  if (opts.desktop !== false) writeFileSync(join(dir, 'server.mjs'), '')
  process.env.PATH = `${dir}:${path ?? ''}`
  process.env.DSH_SECRETS_DIR = '/secrets'
  const envd = localEnvd()
  const inner = envd.process.start as unknown as (req: { process: { args: string[] } }, o: unknown) => unknown
  envd.process.start = ((req: { process: { args: string[] } }, o: unknown) => inner({ ...req, process: { ...req.process, args: req.process.args.map((a) => a.replaceAll(SERVER, join(dir, 'server.mjs'))) } }, o)) as never
  const made: unknown[] = []
  const api = { get: async () => box, start: async () => box, create: async (b: unknown) => { made.push(b); return box }, envd: () => envd } as unknown as SandboxApi
  return { api, made, ran: envd.started }
}
const run = (api: SandboxApi, name: string, args: Record<string, unknown> = {}) =>
  DESKTOP_TOOLS.find((t) => t.name === name)!.run(api, args, { page: 'http://here' })
const sent = () => (JSON.parse(readFileSync(join(dir, 'line'), 'utf8')) as { params: { name: string; arguments: Record<string, unknown> } }).params
const until = async (file: string) => { for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 20)) }

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'desk-')); holder = 'null' })
afterEach(() => { process.env.PATH = path; delete process.env.DSH_SECRETS_DIR; rmSync(dir, { recursive: true, force: true }) })

describe('the screen tools of /mcp', () => {
  it('pass a call on, whatever the text holds, and give the picture back', async () => {
    const { api } = setUp()
    const text = `it's "$(touch ${dir}/X)" \n \\n $HOME \`touch ${dir}/X\``
    const shown = await run(api, 'desktop_type', { id: 'sbx_1', text })
    expect(sent()).toEqual({ name: 'type', arguments: { text } })
    expect(existsSync(join(dir, 'X'))).toBe(false)
    expect(shown).toBeInstanceOf(Shown)
    expect((shown as Shown).image).toEqual({ data: 'UElD', mimeType: 'image/jpeg' })
  })

  it('give a big picture whole, though the program leaves before a pipe has taken it', async () => {
    const { api } = setUp()
    writeFileSync(join(dir, 'big.mjs'), `process.stdout.write(JSON.stringify({ result: { content: [{ type: 'image', data: 'A'.repeat(400_000), mimeType: 'image/jpeg' }] } }) + '\\n'); process.exit(0)`)
    writeFileSync(join(dir, 'node'), `#!/bin/sh\nexec ${process.execPath} ${dir}/big.mjs\n`)
    expect((await run(api, 'desktop_screenshot', { id: 'sbx_1' }) as Shown).image.data).toHaveLength(400_000)
  })

  it('never reach the secrets of a chat', async () => {
    const { api } = setUp()
    await run(api, 'desktop_screenshot', { id: 'sbx_1' })
    expect(readFileSync(join(dir, 'env'), 'utf8')).not.toContain('DSH_SECRETS_DIR')
    expect(DESKTOP_TOOLS.map((t) => t.name).join()).not.toMatch(/secret/)
  })

  it('open a web address as one argument, and nothing but http and https', async () => {
    const { api, ran } = setUp()
    for (const url of ['file:///etc/passwd', 'javascript:1', '--no-sandbox', '']) await expect(run(api, 'desktop_open', { id: 'sbx_1', url })).rejects.toThrow()
    expect(ran).toHaveLength(0)
    await run(api, 'desktop_open', { id: 'sbx_1', url: `https://a.test/?q='$(touch ${dir}/X)';touch ${dir}/X` })
    await until(join(dir, 'browser'))
    const [count, url, ...more] = readFileSync(join(dir, 'browser'), 'utf8').trim().split('\n')
    expect(count).toBe('1')
    expect(url).toMatch(/^https:\/\/a\.test\/\?q=/)
    expect(more).toEqual([])
    expect(existsSync(join(dir, 'X'))).toBe(false)
  })

  it('open no web address while a person has control', async () => {
    holder = '"person"'
    const { api } = setUp()
    await expect(run(api, 'desktop_open', { id: 'sbx_1', url: 'https://a.test/' })).rejects.toThrow(/control/)
    await new Promise((r) => setTimeout(r, 200))
    expect(existsSync(join(dir, 'browser'))).toBe(false)
  })

  it('say what to do with a sandbox that has no screen', async () => {
    const { api } = setUp({ desktop: false })
    await expect(run(api, 'desktop_click', { id: 'sbx_1', x: 1, y: 1 })).rejects.toThrow(/desktop_start/)
  })

  it('make a desktop, and say where a person can watch it', async () => {
    const { api, made } = setUp()
    const shown = await run(api, 'desktop_start', { name: 'Web test' }) as Shown
    expect(made).toEqual([{ name: 'Web test', template: { image: DESKTOP_IMAGE, env: { DISPLAY: ':99' } } }])
    expect(shown.value).toMatchObject({ id: 'sbx_1', width: 1280, height: 800, screen_url: 'http://here/#/screen/sbx_1' })
  })
})

describe('the address of the page', () => {
  it('is the setting, else the address the caller used, else the own one', () => {
    expect(pageUrl('https://box.example', 'x:1', 'http://127.0.0.1:3090')).toBe('https://box.example')
    expect(pageUrl(null, 'box.lan:3090', 'http://127.0.0.1:3090')).toBe('http://box.lan:3090')
    expect(pageUrl(null, '[::1]:3090', 'http://127.0.0.1:3090')).toBe('http://[::1]:3090')
    for (const host of [undefined, '', 'evil"><x', 'a/b', 'a b', 'user@evil']) expect(pageUrl(null, host, 'http://127.0.0.1:3090')).toBe('http://127.0.0.1:3090')
  })

  it('must be http or https', () => {
    const env = { AGENTRY_SANDBOX_DATABASE_URL: 'sqlite:x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'0'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) }
    expect(loadConfig(env).publicUrl).toBeNull()
    expect(loadConfig({ ...env, AGENTRY_SANDBOX_PUBLIC_URL: 'https://box.example/' }).publicUrl).toBe('https://box.example')
    expect(() => loadConfig({ ...env, AGENTRY_SANDBOX_PUBLIC_URL: 'javascript:1' })).toThrow(ConfigError)
  })
})
