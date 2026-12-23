/** Turning a rented machine on and off: against a small EC2 and a real SSH server that answers like Docker. */
import http from 'node:http'
import type net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import ssh2 from 'ssh2'
import { signed } from '../src/places/aws.ts'
import type { Driver } from '../src/places/driver.ts'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { dockerSshFactory } from '../src/places/drivers/docker-ssh.ts'
import { createPoweredDriver, type MachineState } from '../src/places/power.ts'
import type { PlaceRecord } from '../src/store/types.ts'
import { hostKey, userKey } from './support/fake-machine.ts'
import { createSandboxService } from '../src/sandboxes.ts'
import { config, serviceWith } from './support/whole-story.ts'

const ID = 'i-0123456789abcdef0'
const KEYS = { aws_key_id: 'AKIDEXAMPLE', aws_secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const c of cleanups.splice(0)) await c() })

/** An EC2 that knows one machine and checks each signature. */
async function startEc2() {
  const state = { machine: 'stopped', calls: [] as string[], url: '' }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d: Buffer) => { body += d.toString() })
    req.on('end', () => {
      const q = new URLSearchParams(body)
      const date = String(req.headers['x-amz-date'])
      const at = new Date(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u, '$1-$2-$3T$4:$5:$6Z'))
      const good = signed({ host: 'ec2.eu-west-1.amazonaws.com', region: 'eu-west-1', service: 'ec2', body, keyId: KEYS.aws_key_id, secret: KEYS.aws_secret, at })
      const fail = (status: number, code: string, why: string) => { res.writeHead(status); res.end(`<Response><Errors><Error><Code>${code}</Code><Message>${why}</Message></Error></Errors></Response>`) }
      if (req.headers.authorization !== good.authorization) return fail(403, 'SignatureDoesNotMatch', 'no')
      const action = q.get('Action')!
      if (q.get('InstanceId.1') !== ID) return fail(400, 'InvalidInstanceID.NotFound', 'no')
      if (action !== 'DescribeInstances') state.calls.push(action)
      if (action === 'StartInstances') {
        if (state.machine !== 'stopped') return fail(400, 'IncorrectInstanceState', 'not stopped')
        state.machine = 'pending'
        setTimeout(() => { state.machine = 'running' }, 60)
      }
      if (action === 'StopInstances') {
        state.machine = 'stopping'
        setTimeout(() => { state.machine = 'stopped' }, 60)
      }
      res.end(`<r><reservationSet><item><instancesSet><item><instanceId>${ID}</instanceId><instanceState><code>1</code><name>${state.machine}</name></instanceState>${state.machine === 'running' ? '<privateIpAddress>10.0.0.9</privateIpAddress><ipAddress>127.0.0.1</ipAddress>' : ''}</item></instancesSet></item></reservationSet></r>`)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  state.url = `http://127.0.0.1:${String((server.address() as net.AddressInfo).port)}`
  cleanups.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r) }))
  return state
}

async function startDockerOverSsh(): Promise<number> {
  const live: ssh2.Connection[] = []
  const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
    live.push(client)
    client.on('error', () => {})
    client.on('authentication', (ctx) => (ctx.method === 'publickey' && ctx.username === 'ubuntu' ? ctx.accept() : ctx.reject(['publickey'])))
    client.on('session', (accept) => accept().on('exec', (yes) => {
      const stream = yes()
      stream.on('data', () => {})
      const body = JSON.stringify({ Version: '29.0.0', ApiVersion: '1.51' })
      stream.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n${body}`)
    }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(() => new Promise<void>((r) => { for (const c of live) c.end(); server.close(() => r()) }))
  return (server.address() as net.AddressInfo).port
}

describe('a machine at AWS', () => {
  it('signs requests as AWS describes it', () => {
    // "post-x-www-form-urlencoded" of the published Signature Version 4 test suite.
    const h = signed({ host: 'example.amazonaws.com', region: 'us-east-1', service: 'service', body: 'Param1=value1', contentType: 'application/x-www-form-urlencoded', keyId: KEYS.aws_key_id, secret: KEYS.aws_secret, at: new Date('2015-08-30T12:36:00Z') })
    expect(h.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a')
  })

  it('is turned on by the admin\'s test, and only looked at after that', async () => {
    const ec2 = await startEc2()
    const port = await startDockerOverSsh()
    const factory = dockerSshFactory(config, { ec2: ec2.url, pollMs: 20 })
    const cfg = { url: `ssh://ubuntu@aws:${String(port)}`, power: { provider: 'aws', region: 'eu-west-1', instance_id: ID, stop_after_minutes: 5 } }
    const make = (c: Record<string, unknown>, s = {}, forTest = false) => {
      const d = factory({ config: c } as unknown as PlaceRecord, { private_key: userKey.private, ...KEYS, ...s }, forTest ? { forTest } : undefined)
      cleanups.push(() => d.close?.())
      return d
    }
    expect(() => make(cfg, { aws_secret: '' })).toThrow('aws_secret')
    expect(() => make({ ...cfg, power: { ...cfg.power, region: 'evil.example/' } })).toThrow('region')
    expect(() => make({ ...cfg, power: { ...cfg.power, instance_id: 'x' } })).toThrow('instance_id')
    expect(() => make({ ...cfg, power: { ...cfg.power, stop_after_minutes: 0 } })).toThrow('stop_after_minutes')
    await expect(make(cfg, { aws_secret: 'wrong' }).probe()).rejects.toThrow('AWS refused the access key')
    await expect(make({ ...cfg, power: { ...cfg.power, instance_id: 'i-00000000' } }).probe()).rejects.toThrow('no machine i-00000000')

    const pinned = make({ ...cfg, host_key: 'SHA256:other' })
    expect(await pinned.probe()).toMatchObject({ ok: true, asleep: true })
    await expect(pinned.listManaged()).rejects.toThrow('asleep')
    expect(ec2.calls).toEqual([])

    const test = make(cfg, {}, true)
    expect(await test.probe()).toMatchObject({ ok: true, version: '29.0.0' })
    expect(test.observedHostKey?.()).toMatch(/^SHA256:/u)
    expect(ec2.calls).toEqual(['StartInstances'])
    // Another machine at the address of ours is refused.
    expect(await make({ ...cfg, host_key: 'SHA256:other' }).probe()).toMatchObject({ ok: false, hostKeyChanged: true })
    expect(await make({ ...cfg, host_key: test.observedHostKey?.() }).probe()).toMatchObject({ ok: true, version: '29.0.0' })
  }, 30_000)

  it('sleeps when nothing runs on it, and wakes for the next sandbox', async () => {
    let state: MachineState = 'off'
    const did: string[] = []
    let clock = Date.now()
    const inner = createFakeDriver()
    const power = {
      look: async () => ({ state, ...(state === 'on' ? { address: '10.0.0.1' } : {}) }),
      start: async () => { did.push('start'); state = 'on' },
      stop: async () => { did.push('stop'); state = 'off' },
    }
    const driver: Driver = createPoweredDriver(power, { at: () => inner, stopAfterMs: 60_000, pollMs: 1, now: () => clock })
    const { places, store } = await serviceWith('x', () => driver, {})
    const service = createSandboxService({ store, places, config, now: () => clock, provision: async (_d, _i, h) => h })
    const minutes = async (n: number) => { for (let i = 0; i < n; i++) { clock += 60_000; await service.sweepIdle() } }

    await minutes(5)
    expect(did).toEqual([])
    const s = await service.create('alice', { name: 'a', place: 'place_x' })
    expect(did).toEqual(['start'])
    // It stays on while a sandbox runs.
    await minutes(5)
    expect(did).toEqual(['start'])
    await service.stop('alice', s.id)
    await minutes(1)
    expect(did).toEqual(['start'])
    await minutes(2)
    expect(did).toEqual(['start', 'stop'])
    expect(await driver.status({})).toBe('stopped')
    // Many at once wake it once.
    clock += 60_000
    await Promise.all([1, 2, 3].map((n) => driver.create(`sbx_${String(n)}`, 'bob', {}, { gpuIds: [] })))
    expect(did).toEqual(['start', 'stop', 'start'])
    // The restart of the service: a stopped sandbox of a sleeping machine is not taken for a lost one.
    await driver.rest!(false)
    clock += 120_000
    await driver.rest!(false)
    expect(did.at(-1)).toBe('stop')
    clock += 60_000
    expect((await service.reconcile()).missing).toEqual([])
    expect((await store.sandboxes.getAny(s.id))!.state).toBe('stopped')
  }, 30_000)
})
