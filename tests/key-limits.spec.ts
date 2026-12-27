import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { connect } from 'node:net'
import { described, describedTool, programOf } from '../src/activity.ts'
import { startTestService, type TestService } from '../src/testing.ts'

const adminKey = randomBytes(16).toString('hex')
const ADMIN = { AGENTRY_SANDBOX_ADMIN_KEYS: `sha256:${createHash('sha256').update(adminKey).digest('hex')}` }
let svc: TestService
const open: WebSocket[] = []
afterEach(async () => { for (const s of open.splice(0)) s.terminate(); await svc.close() })

const ask = async (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${svc.url}${path}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as any }
}
const mint = async (name: string, may?: unknown) => (await ask(adminKey, 'POST', '/v1/admin/keys', { name, owner: 'alice', ...(may ? { may } : {}) })).body as { id: string; key: string }
const tool = async (key: string, name: string, args: unknown = {}) => (await ask(key, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body
const tools = async (key: string) => ((await ask(key, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools as { name: string }[]).map((t) => t.name)

/** A laptop with Excel, a dialog of Excel, and Notepad; it does whatever it is asked. */
async function laptop(key: string) {
  const { code } = (await ask(key, 'POST', '/v1/computers/codes')).body
  const linked = (await ask(key, 'POST', '/v1/computers/link', { code, name: 'Laptop' })).body as { id: string; key: string }
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/computers/socket`, { headers: { authorization: `Bearer ${linked.key}` } })
  open.push(ws)
  ws.on('message', (data) => {
    const m = JSON.parse(String(data))
    if (m.type === 'hello') ws.send(JSON.stringify({ type: 'windows', stops: 0, acts: true, windows: [{ id: 'win_excel000', title: 'Salaries', app: 'EXCEL.EXE' }, { id: 'win_dialog00', title: 'Save as', app: 'other.exe', parent: 'win_excel000' }, { id: 'win_notepad0', title: 'secret note', app: 'notepad.exe' }] }))
    if (m.type === 'act') ws.send(JSON.stringify({ type: 'done', ask: m.ask, title: 't', app: 'a' }))
  })
  await expect.poll(async () => (await ask(key, 'GET', '/v1/computers')).body.data[0].windows.length).toBe(3)
  return linked.id
}

describe('what a key may', () => {
  it('nothing chosen is everything; a wrong choice is refused; it can be changed later', async () => {
    svc = await startTestService(ADMIN)
    const full = await mint('all')
    expect((await ask(full.key, 'GET', '/v1/sandboxes')).status).toBe(200)
    for (const may of [{}, { sandboxes: true }, { sandboxes: true, computers: 'all' }, { sandboxes: true, computers: 'use', apps: [] }, 'x']) expect((await ask(adminKey, 'POST', '/v1/admin/keys', { name: 'x', owner: 'alice', may })).status).toBe(400)
    expect((await ask(adminKey, 'PUT', `/v1/admin/keys/${full.id}`, { may: { sandboxes: false, computers: 'no' } })).body.may).toEqual({ sandboxes: false, computers: 'no' })
    expect((await ask(full.key, 'GET', '/v1/sandboxes')).status).toBe(403)
    expect((await ask(adminKey, 'PUT', `/v1/admin/keys/${full.id}`, { may: null })).status).toBe(200)
    expect((await ask(full.key, 'GET', '/v1/sandboxes')).status).toBe(200)
  })

  it('a key for sandboxes only does not reach the computers, and one for computers not the sandboxes, over the API and MCP', async () => {
    svc = await startTestService(ADMIN)
    const id = await laptop((await mint('all')).key)
    const boxes = (await mint('boxes', { sandboxes: true, computers: 'no' })).key
    expect((await ask(boxes, 'GET', '/v1/computers')).status).toBe(403)
    expect((await ask(boxes, 'POST', `/v1/computers/${id}/windows/win_excel000/act`, { do: 'read' })).status).toBe(403)
    expect((await tools(boxes)).some((t) => t.startsWith('computer_'))).toBe(false)
    expect((await tool(boxes, 'computer_list')).error.message).toContain('unknown tool')
    const pc = (await mint('pc', { sandboxes: false, computers: 'use' })).key
    for (const path of ['/v1/sandboxes', '/v1/templates', '/v1/snapshots', '/v1/sandboxes/sbx_1/envd/files']) expect((await ask(pc, 'GET', path)).status).toBe(403)
    expect((await tools(pc)).every((t) => t.startsWith('computer_'))).toBe(true)
    for (const [method, path] of [['POST', '/v1/computers/codes'], ['DELETE', `/v1/computers/${id}`]] as const) expect((await ask(pc, method, path)).status).toBe(403)
    expect((await ask(pc, 'POST', `/v1/computers/${id}/stop`)).status).toBe(204)
  })

  it('look means read and watch only, and a program means its windows and their dialogs only', async () => {
    svc = await startTestService(ADMIN)
    const id = await laptop((await mint('all')).key)
    const look = (await mint('look', { sandboxes: false, computers: 'look' })).key
    const act = (key: string, window: string, what: string) => ask(key, 'POST', `/v1/computers/${id}/windows/${window}/act`, { do: what })
    expect((await act(look, 'win_notepad0', 'read')).status).toBe(200)
    expect((await act(look, 'win_notepad0', 'click')).status).toBe(403)
    const excel = (await mint('excel', { sandboxes: false, computers: 'use', apps: ['excel.exe'] })).key
    expect((await ask(excel, 'GET', '/v1/computers')).body.data[0].windows.map((w: { id: string }) => w.id)).toEqual(['win_excel000', 'win_dialog00'])
    expect((await act(excel, 'win_dialog00', 'click')).status).toBe(200)
    expect((await act(excel, 'win_notepad0', 'read')).status).toBe(404)
    const live = (key: string, window: string) => new Promise<number>((done) => {
      const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/computers/${id}/windows/${window}/live`, { headers: { authorization: `Bearer ${key}` } })
      open.push(ws)
      ws.on('open', () => done(101)).on('unexpected-response', (_q, r) => done(r.statusCode ?? 0)).on('error', () => {})
    })
    expect(await live(excel, 'win_excel000')).toBe(101)
    expect(await live(excel, 'win_notepad0')).toBe(404)
  })
})

describe('control by hand', () => {
  it('is for a person at a page, is passed on unread, and ends with the session', async () => {
    svc = await startTestService(ADMIN)
    const all = await mint('all')
    const id = await laptop(all.key)
    const app = open[0]!
    const heard: any[] = []
    app.on('message', (d) => heard.push(JSON.parse(String(d))))
    const cookieOf = async (key: string) => (await fetch(`${svc.url}/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: svc.url }, body: JSON.stringify({ key }) })).headers.get('set-cookie')!.split(';')[0]!
    const ask = (headers: Record<string, string>) => new Promise<number | WebSocket>((done) => {
      const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/computers/${id}/windows/win_excel000/control`, { headers })
      open.push(ws)
      ws.on('open', () => done(ws)).on('unexpected-response', (_q, r) => done(r.statusCode ?? 0)).on('error', () => {})
    })
    const cookie = await cookieOf(all.key)
    // An app that does not know control by hand.
    expect(await ask({ cookie, origin: svc.url })).toBe(409)
    app.send(JSON.stringify({ type: 'windows', stops: 0, acts: true, control: true, windows: [{ id: 'win_excel000', title: 'Salaries', app: 'EXCEL.EXE' }] }))
    await expect.poll(async () => (await ask2(all.key)).control).toBe(true)
    expect(await ask({ authorization: `Bearer ${all.key}` })).toBe(403)
    // An app with a page of its own holds the service key. It reaches only the computers of the person it names.
    const agentry = (await ask({ authorization: `Bearer ${svc.key}`, 'x-agentry-owner': 'alice' })) as WebSocket
    expect(agentry).toBeInstanceOf(WebSocket)
    agentry.terminate()
    expect(await ask({ authorization: `Bearer ${svc.key}`, 'x-agentry-owner': 'somebody-else' })).toBe(404)
    expect(await ask({ cookie, origin: 'https://evil.test' })).toBe(403)
    expect(await ask({ cookie: await cookieOf((await mint('look', { sandboxes: true, computers: 'look' })).key), origin: svc.url })).toBe(403)
    const page = (await ask({ cookie, origin: svc.url })) as WebSocket
    const said: string[] = []
    page.on('message', (d) => said.push(String(d)))
    page.send('{"t":"hi"}')
    await expect.poll(() => heard.find((m) => m.type === 'control')).toMatchObject({ window: 'win_excel000', data: '{"t":"hi"}' })
    const { view } = heard.find((m) => m.type === 'control')
    app.send(JSON.stringify({ type: 'control', view, data: 'sealed' }))
    await expect.poll(() => said).toEqual(['sealed'])
    expect((await fetch(`${svc.url}/v1/session`, { method: 'DELETE', headers: { cookie, origin: svc.url } })).status).toBe(204)
    await expect.poll(() => heard.at(-1)).toEqual({ type: 'control-gone', view })
  })
})
const ask2 = async (key: string) => (await ask(key, 'GET', '/v1/computers')).body.data[0]

describe('the activity', () => {
  it('says which key did what, once, also what was refused, and never a title, a text or an argument', async () => {
    svc = await startTestService(ADMIN)
    const all = (await mint('Claude Code')).key
    const id = await laptop(all)
    const look = (await mint('Only looks', { sandboxes: true, computers: 'look' })).key
    await tool(all, 'computer_type', { window: 'win_excel000', text: 'hunter2' })
    await ask(look, 'POST', `/v1/computers/${id}/windows/win_notepad0/act`, { do: 'type', text: 'hunter2' })
    await tool(all, 'sandbox_create', { name: 'Box' })
    const seen = (await ask(all, 'GET', '/v1/activity')).body.data as { id: string; by: string; via: string; did: string; on?: string; problem?: string }[]
    expect(seen.map(({ by, via, did, on, problem }) => [by, via, did, on, problem])).toEqual([
      ['Claude Code', 'mcp', 'Made a sandbox', undefined, undefined],
      ['Only looks', 'api', 'Typed', 'notepad.exe on Laptop', 'This key may only look at windows, not use them.'],
      ['Claude Code', 'mcp', 'Typed', 'EXCEL.EXE on Laptop', undefined],
      ['Claude Code', 'api', 'Made a code to connect a computer', undefined, undefined],
    ])
    expect(JSON.stringify(seen)).not.toMatch(/hunter2|Salaries|secret note/)
    expect((await ask(all, 'GET', `/v1/activity?limit=1&before=${seen[0]!.id}`)).body.data[0].id).toBe(seen[1]!.id)
    expect((await ask(svc.key, 'GET', '/v1/activity', undefined, { 'x-agentry-owner': 'bob' })).body.data).toEqual([])
  })

  it('has the same action by another spelling of its address, and is not for a limited key', async () => {
    svc = await startTestService(ADMIN)
    const all = (await mint('all')).key
    const id = await laptop(all)
    await ask(all, 'POST', `/v1/computers/${id}/windows/win_excel000/act/`, { do: 'click', part: 1 })
    expect((await ask(all, 'GET', '/v1/activity')).body.data[0]).toMatchObject({ did: 'Clicked', on: 'EXCEL.EXE on Laptop' })
    const look = (await mint('look', { sandboxes: true, computers: 'look' })).key
    expect((await ask(look, 'GET', '/v1/activity')).status).toBe(403)
  })

  it('a request without an address is answered, and the service goes on', async () => {
    svc = await startTestService(ADMIN)
    const raw = (more: string) => new Promise<string>((done) => {
      let got = ''
      const s = connect(Number(new URL(svc.url).port), '127.0.0.1', () => s.write(`GET // HTTP/1.1\r\nHost: x\r\n${more}\r\n`))
      s.on('data', (d) => { got += d; s.destroy() }).on('close', () => done(got))
    })
    expect(await raw('')).toMatch(/^HTTP\/1.1 400/)
    expect(await raw('Connection: Upgrade\r\nUpgrade: websocket\r\n')).toMatch(/^HTTP\/1.1 400/)
    expect((await fetch(`${svc.url}/v1/health`)).status).toBe(200)
  })

  it('names a program without what follows, and leaves out what only looks', () => {
    expect(programOf('TOKEN=abc /usr/bin/git push https://user:pw@host')).toBe('git')
    expect(programOf('$(evil)')).toBeUndefined()
    expect(programOf('PASSWORD="correct horse battery" ./login')).toBeUndefined()
    expect(programOf('PASSWORD=correct\\ horse ./login')).toBeUndefined()
    expect(describedTool('sandbox_exec', { id: 'sbx_1', command: 'curl -H secret' })).toEqual({ did: 'Ran curl', on: 'sbx_1' })
    expect(described('GET', '/v1/sandboxes/sbx_1')).toBeUndefined()
    expect(described('POST', '/v1/sandboxes/sbx_1/envd/process.Process/SendInput')).toBeUndefined()
  })
})
