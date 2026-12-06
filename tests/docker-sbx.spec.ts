import { describe, expect, it } from 'vitest'
import { createDockerSbxDriver, looksUnauthed, parseVersion, sandboxName, type Runner } from '../src/places/drivers/docker-sbx.ts'
import type { SandboxConfig } from '../src/config.ts'

const config = {} as SandboxConfig

const fakeRunner = (map: Record<string, { code: number; stdout?: string; stderr?: string }>, calls: string[][] = []): Runner => {
  return async (_cmd, args, opts) => {
    calls.push(args)
    const key = args.join(' ')
    const hit = map[key] ?? map[args[1] ?? ''] ?? { code: 0, stdout: '' }
    // password stdin is accepted but never asserted into output
    void opts?.stdin
    return { code: hit.code, stdout: hit.stdout ?? '', stderr: hit.stderr ?? '' }
  }
}

describe('docker-sbx helpers', () => {
  it('parses a version and detects auth errors', () => {
    expect(parseVersion('Docker Sandbox version 0.5.2')).toBe('0.5.2')
    expect(looksUnauthed('Error: login required')).toBe(true)
    expect(looksUnauthed('permission denied')).toBe(true)
    expect(looksUnauthed('all good')).toBe(false)
  })

  it('builds a stable sandbox name', () => {
    expect(sandboxName('abc_123')).toBe('agentry-sbx-abc_123')
  })
})

describe('docker-sbx probe', () => {
  it('reports missing sbx CLI clearly', async () => {
    const driver = createDockerSbxDriver(config, { mode: 'local' }, {
      run: fakeRunner({ 'sandbox version': { code: 1, stderr: "unknown command \"sandbox\" for \"docker\"" } }),
    })
    const res = await driver.probe()
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toMatch(/not installed/i)
  })

  it('reports not logged in clearly', async () => {
    const driver = createDockerSbxDriver(config, { mode: 'local' }, {
      run: fakeRunner({
        'sandbox version': { code: 0, stdout: 'Docker Sandbox version 0.5.2' },
        'sandbox ls': { code: 1, stderr: 'login required' },
      }),
    })
    const res = await driver.probe()
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toMatch(/not logged in/i)
  })

  it('logs in with PAT then probes', async () => {
    const calls: string[][] = []
    const driver = createDockerSbxDriver(config, { mode: 'local', dockerUsername: 'me', dockerPat: 'pat123' }, {
      run: fakeRunner({
        'sandbox version': { code: 0, stdout: 'Docker Sandbox version 0.5.2' },
        'sandbox login --username me --password-stdin': { code: 0, stdout: 'ok' },
        'sandbox ls': { code: 0, stdout: '' },
      }, calls),
    })
    const res = await driver.probe()
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.version).toBe('0.5.2')
    expect(calls.some((a) => a.join(' ') === 'sandbox login --username me --password-stdin')).toBe(true)
  })

  it('fails clearly when PAT is set but username is missing', async () => {
    const driver = createDockerSbxDriver(config, { mode: 'local', dockerPat: 'pat123' }, {
      run: fakeRunner({ 'sandbox version': { code: 0, stdout: 'Docker Sandbox version 0.5.2' } }),
    })
    const res = await driver.probe()
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toMatch(/docker_username/i)
  })
})

describe('docker-sbx lifecycle', () => {
  it('creates, lists, reports status, stops and destroys', async () => {
    const calls: string[][] = []
    const driver = createDockerSbxDriver(config, { mode: 'local' }, {
      run: fakeRunner({
        'sandbox version': { code: 0, stdout: 'Docker Sandbox version 0.5.2' },
        'sandbox ls': { code: 0, stdout: 'agentry-sbx-one\trunning\n' },
        'sandbox create --name agentry-sbx-abc img:1': { code: 0, stdout: 'agentry-sbx-abc' },
        'sandbox start agentry-sbx-abc': { code: 0, stdout: '' },
        'sandbox stop agentry-sbx-abc': { code: 0, stdout: '' },
        'sandbox rm -f agentry-sbx-abc': { code: 0, stdout: '' },
        'sandbox ls --format {{.Name}}\t{{.Status}}': { code: 0, stdout: 'agentry-sbx-abc\trunning\n' },
        'sandbox ls --format {{.Name}}': { code: 0, stdout: 'agentry-sbx-abc\n' },
      }, calls),
    })
    const handle = await driver.create('abc', 'owner1', { image: 'img:1' } as never, { gpuIds: [] })
    expect(handle.sandbox).toBe('agentry-sbx-abc')
    expect(await driver.status(handle)).toBe('running')
    await driver.stop(handle)
    await driver.destroy('abc', handle, { keepWorkspace: false })
    const managed = await driver.listManaged()
    expect(managed[0]?.handle.sandbox).toBe('agentry-sbx-abc')
    expect(calls.some((a) => a.includes('create'))).toBe(true)
  })
})
