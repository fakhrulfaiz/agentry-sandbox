/** Sandboxes with no container, through the real service, its relay and the real bootstrap. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSandboxApi, runInEnvd, type SandboxApi, type WireSandbox } from '../src/client/index.ts'
import { createThisComputerDriver } from '../src/places/drivers/this-computer.ts'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { startTestService, type TestService } from '../src/testing.ts'

const PLACE = 'this-computer'

describe.skipIf(process.platform === 'win32')('this computer', () => {
  const base = mkdtempSync(join(tmpdir(), 'agentry-here-'))
  const root = join(base, 'root')
  let t: TestService
  let api: SandboxApi
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const run = (s: WireSandbox, script: string) => runInEnvd(api.envd(s.id), 'agent', script)

  beforeAll(async () => {
    process.env.AGENTRY_SANDBOX_SECRET = 'must-not-leak'
    t = await startTestService({ AGENTRY_SANDBOX_DEFAULT_OWNER: 'me' }, { makeDriver: () => createFakeDriver(), dshRuntime: () => null }, { [PLACE]: () => createThisComputerDriver({ root, secret: t_secret() }) })
    await t.store.places.insert({ id: PLACE, name: PLACE, kind: PLACE, config: {}, secrets: null, enabled: true, isDefault: false, maxRunning: null, gpus: null, createdAt: 1, updatedAt: 1 })
    await t.places.reload()
    api = createSandboxApi({ url: t.url, key: t.key, owner: 'me' })
  })
  // The driver is made on reload, after the service (and so its secret) exists.
  const t_secret = () => t.config.secret
  afterAll(async () => {
    delete process.env.AGENTRY_SANDBOX_SECRET
    await t.places.get(PLACE)?.driver.close?.()
    await t.close()
    rmSync(base, { recursive: true, force: true })
  })
  const make = (over: object = {}) => api.create({ name: 'here', template: { env: { FROM_TEMPLATE: 'yes' }, files: [{ path: 'a/b.txt', content: 'hello' }], setup_commands: ['echo done > setup.txt'] }, place: PLACE, ...over })

  it('runs commands as this user in its own folder, without the keys of the service', async () => {
    const s = await make()
    expect(s.workspace_path).toBe(join(root, s.id, 'workspace'))
    const r = await run(s, 'id -un; pwd; echo "$FROM_TEMPLATE"; cat a/b.txt setup.txt; echo "[$AGENTRY_SANDBOX_SECRET]"; echo oops >&2; exit 3')
    expect(r).toEqual({ code: 3, stdout: `${userInfo().username}\n${s.workspace_path}\nyes\nhellodone\n[]\n`, stderr: 'oops\n' })
    const envd = api.envd(s.id)
    await envd.writeFile(`${s.workspace_path}/new/c.bin`, new Uint8Array([0, 255, 1]))
    expect([...(await envd.readFile(`${s.workspace_path}/new/c.bin`))]).toEqual([0, 255, 1])
    const names = (await envd.filesystem.listDir({ path: s.workspace_path, depth: 2 })).entries.map((e) => e.path.slice(s.workspace_path.length + 1))
    expect(names).toEqual(['a', 'a/b.txt', 'new', 'new/c.bin', 'setup.txt'])
    await expect(envd.readFile(`${s.workspace_path}/none`)).rejects.toThrow('404')
    await api.remove(s.id)
    expect(existsSync(join(root, s.id))).toBe(false)
  })

  it('takes input, delivers large output whole, and refuses a wrong token', async () => {
    const s = await make()
    const envd = api.envd(s.id)
    let out = ''
    for await (const { event } of envd.process.start({ process: { cmd: 'cat', args: [] }, tag: 'cat', stdin: true })) {
      const e = event?.event
      if (e?.case === 'start') {
        await envd.process.sendInput({ process: { selector: { case: 'tag', value: 'cat' } }, input: { input: { case: 'stdin', value: new TextEncoder().encode('ping') } } })
        await envd.process.closeStdin({ process: { selector: { case: 'tag', value: 'cat' } } })
      } else if (e?.case === 'data') out += new TextDecoder().decode(e.value.output.value as Uint8Array)
    }
    expect(out).toBe('ping')
    expect((await run(s, 'head -c 5000000 /dev/zero | tr "\\0" x')).stdout.length).toBe(5_000_000)
    const { baseUrl } = await t.service.endpoint('me', s.id)
    expect((await fetch(`${baseUrl}/files?path=/etc/hostname`)).status).toBe(401)
    expect((await fetch(`${baseUrl}/init`, { method: 'POST', body: '{}', headers: { 'x-access-token': 'x' } })).status).toBe(401)
    await api.remove(s.id)
  })

  it('stop ends what was started, start keeps the files', async () => {
    const s = await make()
    const pids = (await run(s, 'sleep 300 >/dev/null 2>&1 & echo $!; echo kept > kept.txt')).stdout.trim()
    const long = run(s, 'sleep 301 & echo $! > child.pid; wait').catch(() => undefined)
    await expect.poll(() => existsSync(`${s.workspace_path}/child.pid`)).toBe(true)
    const child = Number(readFileSync(`${s.workspace_path}/child.pid`, 'utf8'))
    expect(alive(child)).toBe(true)
    await api.stop(s.id)
    await long
    await expect.poll(() => alive(child)).toBe(false)
    await expect.poll(() => alive(Number(pids))).toBe(false)
    await api.start(s.id)
    expect((await run(s, 'cat kept.txt')).stdout).toBe('kept\n')
    await api.remove(s.id)
  })

  it('never deletes a folder the caller named', async () => {
    const mine = join(base, 'project')
    mkdirSync(mine)
    writeFileSync(join(mine, 'precious.txt'), 'x')
    const s = await make({ workspace_path: mine })
    expect((await run(s, 'pwd; ls')).stdout).toContain('precious.txt')
    await api.remove(s.id)
    expect(readFileSync(join(mine, 'precious.txt'), 'utf8')).toBe('x')
  })

  it('needs no owner header when the service has a default owner, also over MCP', async () => {
    const auth = { authorization: `Bearer ${t.key}`, 'content-type': 'application/json' }
    expect((await fetch(`${t.url}/v1/sandboxes`, { headers: auth })).status).toBe(200)
    const mcp = (headers: Record<string, string>) => fetch(`${t.url}/mcp`, { method: 'POST', headers: { ...headers, accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sandbox_list', arguments: {} } }) })
    const { id } = (await (await fetch(`${t.url}/v1/sandboxes`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'seen by both', place: 'this-computer' }) })).json()) as { id: string }
    // The same sandboxes as over HTTP and on the page, not those of a user of its own.
    expect(await (await mcp(auth)).text()).toContain(id)
    expect((await mcp({ ...auth, authorization: 'Bearer wrong' })).status).toBe(401)
  })
})
