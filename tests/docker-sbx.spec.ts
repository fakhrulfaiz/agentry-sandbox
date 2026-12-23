import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PlaceRecord } from '../src/store/types.ts'
import { dockerSbxFactory, type Runner } from '../src/places/drivers/docker-sbx.ts'
import { dockerAvailable } from './support/docker.ts'
import { startFakeSandboxes } from './support/fake-docker-sandboxes.ts'
import { config, serviceWith, wholeStory } from './support/whole-story.ts'

const image = config.defaultImage
const make = (cfg: Record<string, unknown>, secrets: Record<string, string> = {}, run?: Runner) => dockerSbxFactory(config, run ? { run } : {})({ config: cfg } as unknown as PlaceRecord, secrets)

describe('docker sandboxes: signing in', () => {
  it('needs a name and a token for the cloud, and refuses odd settings', () => {
    expect(() => make({ mode: 'cloud' })).toThrow('user name and access token')
    expect(() => make({ mode: 'cloud', docker_username: 'me' }, { docker_pat: 'x' })).not.toThrow()
    expect(() => make({ mode: 'elsewhere' })).toThrow('mode')
    expect(() => make({ docker_username: '--help' }, { docker_pat: 'x' })).toThrow('docker_username')
    expect(() => make({ docker_username: 'a b' }, { docker_pat: 'x' })).toThrow('docker_username')
    expect(() => make({}, { docker_pat: 'x' })).toThrow('docker_username')
  })

  it('says in one sentence what is missing on this computer, never the token', async () => {
    const said = async (run: Runner, secrets = {}) => {
      const r = await make({ docker_username: 'me' }, secrets, run).probe()
      return r.ok ? 'ok' : r.reason
    }
    expect(await said(async () => ({ code: 127, text: '' }))).toContain('not installed')
    expect(await said(async () => ({ code: 1, text: 'daemon is stopped' }))).toContain('not running')
    const seen: { args: string[]; stdin?: string }[] = []
    const refused = await said(async (args, stdin) => { seen.push({ args, ...(stdin ? { stdin } : {}) }); return { code: 1, text: 'bad password dckr_pat_1' } }, { docker_pat: 'dckr_pat_1' })
    expect(refused).toBe('Docker did not sign in: bad password ***')
    expect(seen).toEqual([{ args: ['login', '--username', 'me', '--password-stdin'], stdin: 'dckr_pat_1\n' }])
  })
})

describe.skipIf(!dockerAvailable)('docker sandboxes: running', () => {
  it('does everything a sandbox must, in the cloud', async () => {
    const fake = await startFakeSandboxes({ image })
    try {
      const deps = { apiUrl: fake.url, hubUrl: fake.url, pollMs: 30 }
      const on = await serviceWith('docker-sbx', dockerSbxFactory(config, deps), { mode: 'cloud', docker_username: fake.user }, { docker_pat: fake.pat })
      await wholeStory(on, { resources: { cpus: 1.5, memoryMb: 1500 } })
      expect(fake.calls.find((c) => c.call === 'POST /v0/sandboxes')!.body).toMatchObject({ resources: { cpus: 2, memory_mib: 1500 }, timeout_seconds: 3600, on_timeout: 'stop' })
      expect(fake.boxes.size).toBe(0)
      // A token that ran out is asked for again.
      fake.expire()
      expect(await on.driver.probe()).toMatchObject({ ok: true })
      expect(await dockerSbxFactory(config, deps)({ config: { mode: 'cloud', docker_username: fake.user } } as unknown as PlaceRecord, { docker_pat: 'wrong' }).probe()).toEqual({ ok: false, reason: 'Docker refused the user name or the access token' })
    } finally {
      await fake.close()
    }
  }, 120_000)

  it.skipIf(process.platform === 'win32')('does it on this computer too, signing sbx in itself', async () => {
    const socketPath = join(mkdtempSync(join(tmpdir(), 'sbx-')), 's.sock')
    const fake = await startFakeSandboxes({ image, socketPath })
    try {
      const ran: string[] = []
      const run: Runner = async (args) => { ran.push(args[0]!); return { code: 0, text: args[0] === 'daemon' ? JSON.stringify({ socket: socketPath }) : '' } }
      await wholeStory(await serviceWith('docker-sbx', dockerSbxFactory(config, { run, pollMs: 30 }), { mode: 'local', docker_username: 'me' }, { docker_pat: 'x' }))
      expect(ran).toEqual(['login', 'daemon'])
    } finally {
      await fake.close()
    }
  }, 120_000)
})
