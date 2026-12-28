import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createComputers } from '../src/computers.ts'
import { createMemoryStore } from '../src/store/memory.ts'
import { startTestService, type TestService } from '../src/testing.ts'

let svc: TestService | undefined
const open: WebSocket[] = []
afterEach(async () => {
  for (const ws of open.splice(0)) ws.terminate()
  await svc?.close()
  svc = undefined
})

const ask = async (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${svc!.url}/v1${path}`, { method, headers: { authorization: `Bearer ${svc!.key}`, 'x-agentry-owner': 'alice', 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as any }
}
/** A socket that remembers what it was told. */
function connect(path: string, headers: Record<string, string>) {
  const ws = new WebSocket(`${svc!.url.replace('http', 'ws')}/v1${path}`, { headers })
  open.push(ws)
  const told: any[] = []
  let closed: number | undefined
  ws.on('message', (data, binary) => told.push(binary ? data : JSON.parse(String(data))))
  ws.on('close', (code) => { closed = code })
  const status = new Promise<number>((resolve) => {
    ws.on('open', () => resolve(101))
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate() })
    ws.on('error', () => {})
  })
  return { ws, told, status, closed: () => closed, say: (m: unknown) => ws.send(Buffer.isBuffer(m) ? m : JSON.stringify(m)) }
}
const until = (check: () => unknown) => expect.poll(check, { timeout: 3000, interval: 10 }).toBeTruthy()

const WINDOW = { id: 'win_aaaaaaaa', title: 'budget.xlsx - Excel', app: 'EXCEL.EXE', minimized: false }
const VIDEO = { type: 'video', window: WINDOW.id, codec: 'avc1.42E028', width: 800, height: 600 }
const picture = (whole: boolean, text: string) => Buffer.concat([Buffer.from(WINDOW.id), Buffer.from([whole ? 1 : 0]), Buffer.alloc(8), Buffer.from(text)])
const pictures = (told: any[]) => told.filter((m) => Buffer.isBuffer(m)).map((m) => m.subarray(9).toString())

async function linked(name = 'Laptop') {
  const { code } = (await ask('/computers/codes', 'POST')).body
  const made = (await ask('/computers/link', 'POST', { code, name }, { authorization: '' })).body as { id: string; key: string }
  const app = connect('/computers/socket', { authorization: `Bearer ${made.key}` })
  await app.status
  app.say({ type: 'windows', stops: 0, windows: [WINDOW] })
  await until(async () => (await ask('/computers')).body.data[0]?.windows.length === 1)
  return { ...made, app, code }
}
const viewer = (id: string, owner = 'alice') => connect(`/computers/${id}/windows/${WINDOW.id}/live`, { authorization: `Bearer ${svc!.key}`, 'x-agentry-owner': owner })

describe('connecting a computer', () => {
  it('takes a code once, and gives a key that opens only the socket', async () => {
    svc = await startTestService()
    const { id, key, code } = await linked()
    expect(key).toMatch(/^lnk_[0-9a-f]{48}$/)
    expect((await ask('/computers/link', 'POST', { code })).status).toBe(403)
    for (const path of ['/computers', '/sandboxes', `/computers/${id}`]) expect((await ask(path, path.endsWith(id) ? 'DELETE' : 'GET', undefined, { authorization: `Bearer ${key}` })).status).toBe(401)
    expect(await connect(`/computers/${id}/windows/${WINDOW.id}/live`, { authorization: `Bearer ${key}` }).status).toBe(401)
    expect(await connect('/computers/socket', { authorization: `Bearer ${svc.key}` }).status).toBe(401)
    expect(JSON.stringify(await svc.store.settings.get('computers'))).not.toMatch(new RegExp(`${key}|budget`))
  })

  it('refuses an old code, and every code for a minute after five wrong ones', async () => {
    let time = 1_000_000
    const computers = createComputers(createMemoryStore(), () => time)
    const old = computers.newCode('alice').code
    time += 10 * 60_000
    await expect(computers.redeem(old, 'x')).rejects.toMatchObject({ wait: false })
    const good = computers.newCode('alice').code
    for (let i = 0; i < 4; i++) await expect(computers.redeem('AAAAAAAA', 'x')).rejects.toMatchObject({ wait: false })
    await expect(computers.redeem(good, 'x')).rejects.toMatchObject({ wait: true })
    time += 60_001
    expect((await computers.redeem(`${good.slice(0, 4)}-${good.slice(4).toLowerCase()}`, 'x')).record.owner).toBe('alice')
  })

  it('belongs to one owner, and ends when it is removed', async () => {
    svc = await startTestService()
    const { id, key, app } = await linked()
    const bob = { 'x-agentry-owner': 'bob' }
    expect((await ask('/computers', 'GET', undefined, bob)).body.data).toEqual([])
    expect((await ask(`/computers/${id}`, 'DELETE', undefined, bob)).status).toBe(404)
    expect((await ask(`/computers/${id}/stop`, 'POST', undefined, bob)).status).toBe(404)
    expect(await viewer(id, 'bob').status).toBe(404)
    expect((await ask(`/computers/${id}`, 'DELETE')).status).toBe(204)
    await until(() => app.closed() === 4001)
    expect(await connect('/computers/socket', { authorization: `Bearer ${key}` }).status).toBe(401)
  })
})

describe('the live view', () => {
  it('ends when the person signs out or the key is revoked, and leaves the others', async () => {
    const admin = 'admin-key'
    svc = await startTestService({ AGENTRY_SANDBOX_ADMIN_KEYS: `sha256:${createHash('sha256').update(admin).digest('hex')}` })
    const { id, app } = await linked()
    const made = async () => (await ask('/admin/keys', 'POST', { name: 'k', owner: 'alice' }, { authorization: `Bearer ${admin}` })).body as { id: string; key: string }
    const [a, b] = [await made(), await made()]
    const origin = svc.url
    const signIn = async (key: string) => (await fetch(`${origin}/v1/session`, { method: 'POST', headers: { origin }, body: JSON.stringify({ key }) })).headers.get('set-cookie')!.split(';')[0]!
    const live = (headers: Record<string, string>) => connect(`/computers/${id}/windows/${WINDOW.id}/live`, headers)
    const [one, two] = [await signIn(a.key), await signIn(a.key)]
    const views = [live({ origin, cookie: one }), live({ origin, cookie: two }), live({ authorization: `Bearer ${a.key}` }), live({ authorization: `Bearer ${b.key}` })]
    expect(await Promise.all(views.map((v) => v.status))).toEqual([101, 101, 101, 101])
    const over = () => views.map((v) => v.closed() !== undefined)
    await fetch(`${origin}/v1/session`, { method: 'DELETE', headers: { origin, cookie: one } })
    await until(() => over()[0])
    expect(over()).toEqual([true, false, false, false])
    expect((await ask(`/admin/keys/${a.id}`, 'DELETE', undefined, { authorization: `Bearer ${admin}` })).status).toBe(200)
    await until(() => over()[1] && over()[2])
    expect(over()).toEqual([true, true, true, false])
    expect(app.told.filter((m) => m.type === 'unwatch')).toEqual([])
    views[3]!.ws.close()
    await until(() => app.told.some((m) => m.type === 'unwatch'))
  })

  it('asks for the video while somebody watches, and starts each viewer at a whole picture', async () => {
    svc = await startTestService()
    const { id, app } = await linked()
    const one = viewer(id)
    await until(() => app.told.some((m) => m.type === 'watch' && m.window === WINDOW.id))
    app.say(VIDEO)
    app.say(picture(false, 'half'))
    app.say(picture(true, 'whole'))
    app.say(picture(false, 'next'))
    await until(() => pictures(one.told).length === 2)
    expect(pictures(one.told)).toEqual(['whole', 'next'])

    const two = viewer(id)
    await until(() => app.told.some((m) => m.type === 'whole'))
    app.say(picture(false, 'three'))
    app.say(picture(true, 'four'))
    await until(() => pictures(two.told).length === 1)
    expect(two.told[0]).toMatchObject({ type: 'video', codec: VIDEO.codec })
    expect(pictures(two.told)).toEqual(['four'])
    expect(pictures(one.told)).toEqual(['whole', 'next', 'three', 'four'])

    one.ws.close()
    await until(() => one.closed())
    expect(app.told.some((m) => m.type === 'unwatch')).toBe(false)
    two.ws.close()
    await until(() => app.told.some((m) => m.type === 'unwatch'))
  })

  it('says that there is no live picture, also to one who looks later, until there is one', async () => {
    svc = await startTestService()
    const { id, app } = await linked()
    const one = viewer(id)
    await until(() => app.told.some((m) => m.type === 'watch'))
    app.say({ type: 'gone', window: WINDOW.id })
    await until(() => one.told.length === 2)
    expect(one.told).toEqual([{ type: 'state', state: 'waiting' }, { type: 'state', state: 'none' }])
    const two = viewer(id)
    await until(() => two.told.length === 1)
    expect(two.told[0]).toEqual({ type: 'state', state: 'none' })
    app.say(VIDEO)
    await until(() => two.told.length === 2)
    expect(two.told[1]).toMatchObject({ type: 'video' })
  })

  it('ends when the window is not shared any more, and does not name others', async () => {
    svc = await startTestService()
    const { id, app } = await linked()
    const one = viewer(id)
    await until(() => app.told.some((m) => m.type === 'watch'))
    app.say({ type: 'windows', stops: 0, windows: [] })
    await until(() => one.closed())
    expect(one.told.at(-1)).toEqual({ type: 'state', state: 'closed' })
    expect(await viewer(id).status).toBe(404)
  })

  it('stops at once, and a list that was already on its way brings nothing back', async () => {
    svc = await startTestService()
    const { id, app } = await linked()
    const one = viewer(id)
    await until(() => app.told.some((m) => m.type === 'watch'))
    expect((await ask(`/computers/${id}/stop`, 'POST')).status).toBe(204)
    await until(() => one.closed())
    await until(() => app.told.some((m) => m.type === 'stop' && m.stops === 1))
    app.say({ type: 'windows', stops: 0, windows: [WINDOW] })
    app.say({ type: 'gone', window: WINDOW.id })
    await new Promise((r) => setTimeout(r, 100))
    expect((await ask('/computers')).body.data[0].windows).toEqual([])
    app.say({ type: 'windows', stops: 1, windows: [WINDOW] })
    await until(async () => (await ask('/computers')).body.data[0].windows.length === 1)
  })

  it('ends the connection of an app that says something else', async () => {
    svc = await startTestService()
    const { app } = await linked()
    app.say({ type: 'windows', stops: 0, windows: [{ id: '../x', title: 'x' }] })
    await until(() => app.closed() === 1008)
    await until(async () => (await ask('/computers')).body.data[0].connected === false)
  })
})

describe('an agent in a shared window', () => {
  const ADMIN = 'admin-key-of-the-test'
  const withAdmin = { AGENTRY_SANDBOX_ADMIN_KEYS: `sha256:${createHash('sha256').update(ADMIN).digest('hex')}` }
  const rpc = async (name: string, args: Record<string, unknown> = {}, owner = 'alice') => {
    const res = await fetch(`${svc!.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${(await keyOf(owner))}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
    return ((await res.json()) as any).result as { isError?: boolean; content: { type: string; text?: string; data?: string }[] }
  }
  const keys = new Map<string, string>()
  const keyOf = async (owner: string) => {
    if (!keys.has(owner)) keys.set(owner, (await ask('/admin/keys', 'POST', { name: 'mcp', owner }, { authorization: `Bearer ${ADMIN}` })).body.key)
    return keys.get(owner)!
  }
  /** The app of today, which can act; the title tells when the service has heard it. */
  const share = async (app: Awaited<ReturnType<typeof linked>>['app'], stops = 0) => {
    app.say({ type: 'windows', stops, acts: true, windows: [{ ...WINDOW, title: `budget ${String(stops)}` }] })
    await until(async () => (await ask('/computers')).body.data[0].windows[0]?.title === `budget ${String(stops)}`)
  }
  const asked = async (told: any[]) => { await until(() => told.some((m) => m.type === 'act')); return told.splice(told.findIndex((m) => m.type === 'act'), 1)[0] }

  it('asks the app, and gives its text and picture back', async () => {
    keys.clear()
    svc = await startTestService(withAdmin)
    const { app } = await linked()
    await share(app)
    expect((await rpc('computer_list')).content[0]!.text).toContain(WINDOW.id)
    const answer = rpc('computer_read', { window: WINDOW.id, find: 'Save' })
    const m = await asked(app.told)
    expect(m).toMatchObject({ window: WINDOW.id, action: { do: 'read', find: 'Save' } })
    app.say({ type: 'done', ask: m.ask, title: 'budget', app: 'EXCEL.EXE', text: '[3] Button "Save"', picture: { data: 'UElD', width: 10, height: 20 } })
    const got = await answer
    expect(got.content[0]!.text).toContain('[3] Button "Save"')
    expect(got.content[1]).toEqual({ type: 'image', data: 'UElD', mimeType: 'image/jpeg' })
    const refused = rpc('computer_key', { window: WINDOW.id, key: 'win+r' })
    app.say({ type: 'done', ask: (await asked(app.told)).ask, problem: 'This key is not allowed.' })
    expect(await refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('not allowed') }] })
  })

  it('never reaches a window of somebody else, or one that is not shared', async () => {
    keys.clear()
    svc = await startTestService(withAdmin)
    const { id, app } = await linked()
    await share(app)
    expect((await rpc('computer_list')).content[0]!.text).toContain(WINDOW.id)
    expect((await rpc('computer_list', {}, 'bob')).content[0]!.text).not.toMatch(/budget|win_/)
    expect((await rpc('computer_read', { window: WINDOW.id }, 'bob')).isError).toBe(true)
    expect((await ask(`/computers/${id}/windows/${WINDOW.id}/act`, 'POST', { do: 'read' }, { 'x-agentry-owner': 'bob' })).status).toBe(404)
    expect((await ask(`/computers/${id}/windows/win_zzzzzzzz/act`, 'POST', { do: 'read' })).status).toBe(404)
    expect((await ask(`/computers/${id}/windows/${WINDOW.id}/act`, 'POST', { do: 'launch' })).status).toBe(400)
    expect(app.told.filter((m) => m.type === 'act')).toEqual([])
  })

  it('ends at once when the person presses Stop or the computer goes, and an old app says so', async () => {
    svc = await startTestService()
    const { id, app } = await linked()
    const act = () => ask(`/computers/${id}/windows/${WINDOW.id}/act`, 'POST', { do: 'read' })
    expect((await act()).body.error.message).toMatch(/too old/)
    await share(app)
    expect((await ask(`/computers/${id}/windows/${WINDOW.id}/act`, 'POST', { do: 'zoom' })).body.error.message).toMatch(/too old to look closer/)
    const stopped = act()
    await asked(app.told)
    await ask(`/computers/${id}/stop`, 'POST')
    expect((await stopped).body.error.message).toMatch(/stopped sharing/)
    await share(app, 1)
    const waiting = act()
    await asked(app.told)
    app.ws.terminate()
    expect((await waiting).body.error.message).toMatch(/not connected/)
  })
})

describe('a program an agent asks for', () => {
  const EXCEL = { name: 'Excel', app: 'EXCEL.EXE', each: false }
  const ADMIN = randomBytes(16).toString('hex')
  const mint = async (may?: unknown) => (await ask('/admin/keys', 'POST', { name: 'mine', owner: 'alice', ...(may ? { may } : {}) }, { authorization: `Bearer ${ADMIN}` })).body.key as string
  async function withApps(on = true) {
    svc = await startTestService({ AGENTRY_SANDBOX_ADMIN_KEYS: `sha256:${createHash('sha256').update(ADMIN).digest('hex')}` })
    const pc = await linked()
    pc.app.say({ type: 'windows', stops: 0, apps: on, windows: [] })
    await until(async () => (await ask('/computers')).body.data[0]?.apps === on)
    const wishes: any[] = []
    pc.app.ws.on('message', (data) => {
      const m = JSON.parse(String(data))
      if (m.type !== 'app') return
      wishes.push(m)
      if (m.app === undefined) return pc.app.say({ type: 'answer', ask: m.ask, apps: [EXCEL, { name: 'Paint', app: 'mspaint.exe' }, { name: 'Grid', app: 'grid.exe', by: 'Launcher', open: true }] })
      pc.app.say({ type: 'windows', stops: 0, apps: true, windows: [{ ...WINDOW, asked: 'Excel' }] })
      pc.app.say({ type: 'answer', ask: m.ask, windows: [WINDOW.id] })
    })
    return { ...pc, wishes }
  }

  it('is asked about on the computer, unless Agentry says that it asked', async () => {
    const { id, wishes } = await withApps()
    expect((await ask(`/computers/${id}/apps`)).body.data).toMatchObject([EXCEL, { name: 'Paint', each: false }, { name: 'Grid', each: false, by: 'Launcher', open: true }])
    expect((await ask(`/computers/${id}/apps`, 'POST', { app: 'Excel' })).body.data).toMatchObject([{ id: WINDOW.id, asked: 'Excel' }])
    await ask(`/computers/${id}/apps`, 'POST', { app: 'Excel' }, { 'x-agentry-asked': 'yes' })
    const key = await mint()
    await ask(`/computers/${id}/apps`, 'POST', { app: 'Excel' }, { authorization: `Bearer ${key}`, 'x-agentry-asked': 'yes' })
    expect(wishes.filter((w) => w.app).map((w) => w.asked)).toEqual([undefined, true, undefined])
  })

  it('stays closed while the person has not turned it on, and to a key for looking or for other programs', async () => {
    const { id } = await withApps(false)
    expect((await ask(`/computers/${id}/apps`, 'POST', { app: 'Excel' })).status).toBe(409)
    await svc!.close()
    const on = await withApps()
    for (const may of [{ sandboxes: false, computers: 'look' }, { sandboxes: false, computers: 'use', apps: ['mspaint.exe'] }]) {
      const key = await mint(may)
      expect((await ask(`/computers/${on.id}/apps`, 'POST', { app: 'Excel' }, { authorization: `Bearer ${key}` })).status).toBe(403)
    }
    expect(on.wishes.some((w) => w.app)).toBe(false)
  })
})

describe('a whole screen', () => {
  it('is for the person at a page alone: agents neither find it nor reach it', async () => {
    const ADMIN = randomBytes(16).toString('hex')
    svc = await startTestService({ AGENTRY_SANDBOX_ADMIN_KEYS: `sha256:${createHash('sha256').update(ADMIN).digest('hex')}` })
    const { id, app } = await linked()
    const SCREEN = { id: 'win_screen00', title: 'Whole screen' }
    app.say({ type: 'windows', stops: 0, acts: true, control: true, windows: [], screens: [SCREEN] })
    await until(async () => (await ask('/computers')).body.data[0]?.screens?.length === 1)
    const { key } = (await ask('/admin/keys', 'POST', { name: 'agent', owner: 'alice' }, { authorization: `Bearer ${ADMIN}` })).body
    const mine = { authorization: `Bearer ${key}` }
    expect((await ask('/computers', 'GET', undefined, mine)).body.data[0].screens).toBeUndefined()
    for (const kind of ['live', 'control']) expect(await connect(`/computers/${id}/windows/${SCREEN.id}/${kind}`, mine).status).toBeGreaterThanOrEqual(403)
    expect((await ask(`/computers/${id}/windows/${SCREEN.id}/act`, 'POST', { do: 'read' })).status).toBe(404)
    const list = await fetch(`${svc.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${svc.key}`, 'x-agentry-owner': 'alice', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'computer_list', arguments: {} } }) })
    expect(await list.text()).not.toContain('win_screen00')
    expect(await connect(`/computers/${id}/windows/${SCREEN.id}/live`, { authorization: `Bearer ${svc.key}`, 'x-agentry-owner': 'alice' }).status).toBe(101)
    await until(() => app.told.some((m) => m.type === 'watch' && m.window === SCREEN.id))
  })
})
