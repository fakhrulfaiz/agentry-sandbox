/** Network modes ("only these sites"), the egress proxy's decisions, the guard's rules, and strong isolation (no Docker needed). */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type Docker from 'dockerode'
import { decide, isBlockedIp, normalizeSites, siteAllowed } from '../images/network/policy.ts'
import { createProxy } from '../images/network/proxy.ts'
import { blockedNameServers, createNetworkGuard, nameServerRules, sitesRules } from '../src/backends/network-guard.ts'
import { networkModeOf, NO_KVM_MESSAGE, NO_RUNSC_MESSAGE } from '../src/backends/network-mode.ts'
import { parseProxyLog, proxyAddressIn } from '../src/backends/egress-proxy.ts'
import { loadConfig } from '../src/config.ts'
import { templateFromWire } from '../src/http/server.ts'
import { createFakeDriver } from '../src/places/drivers/fake.ts'
import { createPlaceRegistry } from '../src/places/registry.ts'
import { createSandboxService } from '../src/sandboxes.ts'
import { createMemoryStore } from '../src/store/memory.ts'

const config = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) })

describe('network mode', () => {
  it('maps the older boolean: true is open, false is off, the words stay', () => {
    expect(templateFromWire({ network: true }).network).toBe('open')
    expect(templateFromWire({ network: false }).network).toBe('off')
    expect(templateFromWire({ network: 'sites', allowed_sites: ['GitHub.com'] })).toMatchObject({ network: 'sites', allowedSites: ['github.com'] })
    expect(() => templateFromWire({ network: 'sometimes' })).toThrow(/network must be/)
    // Rows stored before the change hold a boolean.
    expect(networkModeOf({ network: true })).toBe('open')
    expect(networkModeOf({ network: false })).toBe('off')
    expect(networkModeOf({})).toBe('open')
  })

  it('checks the site list: hosts, *.host, :port, at most 200, GPUs cannot be strong', () => {
    expect(() => templateFromWire({ allowed_sites: ['not a host'] })).toThrow(/is not a site/)
    expect(() => templateFromWire({ allowed_sites: ['*.com'] })).toThrow(/is not a site/)
    expect(() => templateFromWire({ allowed_sites: Array.from({ length: 201 }, (_, i) => `h${String(i)}.example.com`) })).toThrow(/at most 200/)
    expect(normalizeSites(['*.github.com', 'api.example.com:8443', 'github.com', 'github.com', '1.2.3.4'])).toEqual(['*.github.com', 'api.example.com:8443', 'github.com', '1.2.3.4'])
    expect(() => templateFromWire({ isolation: 'strong', gpus: 1 })).toThrow(/GPU/)
    expect(templateFromWire({ isolation: 'strong', gpus: 0 }).isolation).toBe('strong')
  })
})

describe('host matching', () => {
  it('*.x matches a.x but not x; ports default to 80 and 443', () => {
    expect(siteAllowed(['*.github.com'], 'api.github.com', 443)).toBe(true)
    expect(siteAllowed(['*.github.com'], 'github.com', 443)).toBe(false)
    expect(siteAllowed(['github.com'], 'api.github.com', 443)).toBe(false)
    expect(siteAllowed(['github.com'], 'GitHub.com.', 80)).toBe(true)
    expect(siteAllowed(['github.com'], 'github.com', 22)).toBe(false)
    expect(siteAllowed(['api.example.com:8443'], 'api.example.com', 8443)).toBe(true)
    expect(siteAllowed(['api.example.com:8443'], 'api.example.com', 443)).toBe(false)
    expect(siteAllowed(['evilgithub.com'], 'github.com', 443)).toBe(false)
    expect(siteAllowed(['*.github.com'], 'evilgithub.com', 443)).toBe(false)
  })
})

describe('the proxy refuses blocked ranges whatever the list says', () => {
  it('decide refuses a listed name that resolves into a private range (and loopback, metadata)', async () => {
    const lookup = (map: Record<string, string[]>) => async (h: string) => map[h] ?? []
    expect(await decide(['rebind.example.com'], 'rebind.example.com', 443, lookup({ 'rebind.example.com': ['10.0.0.5'] }))).toEqual({ allowed: false, reason: 'blocked_range' })
    // One public and one private answer is still refused.
    expect(await decide(['mixed.example.com'], 'mixed.example.com', 443, lookup({ 'mixed.example.com': ['93.184.216.34', '192.168.1.9'] }))).toEqual({ allowed: false, reason: 'blocked_range' })
    expect(await decide(['169.254.169.254'], '169.254.169.254', 80, lookup({}))).toEqual({ allowed: false, reason: 'blocked_range' })
    expect(await decide(['localhost'], 'localhost', 80, lookup({ localhost: ['127.0.0.1'] }))).toEqual({ allowed: false, reason: 'blocked_range' })
    expect(await decide(['github.com'], 'other.com', 443, lookup({}))).toEqual({ allowed: false, reason: 'not_listed' })
    expect(await decide(['ok.example.com'], 'ok.example.com', 443, lookup({ 'ok.example.com': ['93.184.216.34'] }))).toEqual({ allowed: true, ip: '93.184.216.34' })
    expect(isBlockedIp('172.20.0.1')).toBe(true)
    expect(isBlockedIp('8.8.8.8')).toBe(false)
  })

  describe('the running proxy', () => {
    let dir: string
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    it('answers a CONNECT to a name that resolves into a blocked range with 403 and logs it as blocked', async () => {
      dir = mkdtempSync(join(tmpdir(), 'egress-'))
      writeFileSync(join(dir, '127.0.0.1.json'), JSON.stringify({ sandbox_id: 'sbx_test', sites: ['rebind.example.com'] }))
      const logs: Record<string, unknown>[] = []
      const proxy = createProxy({ dir, lookup: async () => ['10.1.2.3'], log: (r) => logs.push(r) })
      await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
      try {
        const answer = await new Promise<string>((resolve, reject) => {
          const s = connect((proxy.address() as AddressInfo).port, '127.0.0.1', () => s.write('CONNECT rebind.example.com:443 HTTP/1.1\r\nHost: rebind.example.com:443\r\n\r\n'))
          let got = ''
          s.on('data', (c) => { got += c.toString() })
          s.on('end', () => resolve(got))
          s.on('error', reject)
        })
        expect(answer).toMatch(/^HTTP\/1\.1 403/)
        expect(logs).toMatchObject([{ sandbox_id: 'sbx_test', host: 'rebind.example.com', port: 443, allowed: false, bytes_in: 0, bytes_out: 0 }])
      } finally {
        proxy.close()
        proxy.closeAllConnections()
      }
    })
  })
})

describe('name servers on the network of the host', () => {
  it('are let through on port 53 only, and only those that Docker asks from inside the network', () => {
    const conf = (servers: string) => `nameserver 127.0.0.11\r\noptions ndots:0\r\n\r\n# ExtServers: [${servers}]\r\n`
    expect(blockedNameServers(conf('192.168.1.1 8.8.8.8 host(10.0.0.2) fe80::1'))).toEqual(['192.168.1.1'])
    expect(blockedNameServers(conf('168.63.129.16'))).toEqual(['168.63.129.16'])
    expect(blockedNameServers('nameserver 10.0.0.1\n')).toEqual([])
    const rules = nameServerRules('10.213.4.0/24', 'agentry-n-x', ['192.168.1.1']).split('\n')
    expect(rules).toHaveLength(2)
    expect(rules.every((r) => r.includes('-s 10.213.4.0/24 -d 192.168.1.1 ') && r.includes('--dport 53 '))).toBe(true)
  })
})

describe('guard rules for "only these sites"', () => {
  it('drop every new connection from the sandbox except to the proxy address and port', () => {
    const rules = sitesRules('10.213.4.7', '10.213.4.254', 3128, 'agentry-c-abc')
    const accepts = rules.filter((r) => r.endsWith('-j ACCEPT'))
    const drops = rules.filter((r) => r.endsWith('-j DROP'))
    expect(drops.length).toBe(2)
    expect(drops.every((r) => r.includes('-s 10.213.4.7') && r.includes('--ctstate NEW') && !r.includes(' -d '))).toBe(true)
    // Nothing is let through but the proxy: one rule for new connections to it, one for its replies.
    expect(accepts.map((r) => r.replace(/ -m comment.*$/, ''))).toEqual([
      'add DOCKER-USER -s 10.213.4.254 -d 10.213.4.7 -m conntrack --ctstate ESTABLISHED,RELATED',
      'add DOCKER-USER -s 10.213.4.7 -d 10.213.4.254 -p tcp --dport 3128 -m conntrack --ctstate NEW,ESTABLISHED',
    ])
    // The accepts are added after the drops, which puts them above them.
    expect(rules.indexOf(accepts[0]!)).toBeGreaterThan(rules.indexOf(drops[1]!))
  })

  it('applyFor with a site list joins the proxy, gives it the list and runs those rules; the proxy sits at .254', async () => {
    expect(proxyAddressIn('10.213.4.0/24')).toBe('10.213.4.254')
    const scripts: string[] = []
    const events: string[] = []
    const docker = {
      getContainer: () => ({ inspect: async () => ({ NetworkSettings: { Networks: { 'agentry-sbx-aaaaaaaaaaaa': { IPAddress: '10.213.4.7' } } } }) }),
      getNetwork: () => ({ inspect: async () => ({ IPAM: { Config: [{ Subnet: '10.213.4.0/24' }] } }) }),
      getImage: () => ({ inspect: async () => ({}) }),
      createContainer: async (o: { Cmd: string[] }) => {
        scripts.push(o.Cmd[0]!)
        return { start: async () => {}, wait: async () => ({ StatusCode: 0 }), logs: async () => Buffer.alloc(0), remove: async () => {} }
      },
    } as unknown as Docker
    const egress = {
      attach: async (n: string) => { events.push(`attach ${n}`); return { ip: '10.213.4.254', port: 3128 } },
      setSandbox: async (ip: string, id: string, sites: string[]) => { events.push(`set ${ip} ${id} ${sites.join(',')}`) },
      removeSandbox: async (ip: string) => { events.push(`remove ${ip}`) },
      detach: async () => {},
      collect: async () => [],
    }
    const guard = createNetworkGuard(docker, { ...config, egress: true }, undefined, egress)
    const out = await guard.applyFor('c0ffee0123456789', { network: true, sites: { sandboxId: 'sbx_1', allowed: ['github.com'] } })
    expect(out).toEqual({ proxy: 'http://10.213.4.254:3128' })
    expect(events).toEqual(['attach agentry-sbx-aaaaaaaaaaaa', 'set 10.213.4.7 sbx_1 github.com'])
    expect(scripts.at(-1)).toContain('add DOCKER-USER -s 10.213.4.7 -d 10.213.4.254 -p tcp --dport 3128')
    await guard.releaseFor('c0ffee0123456789')
    expect(events.at(-1)).toBe('remove 10.213.4.7')
  })

  it('reads the proxy log (framed Docker output, other lines ignored)', () => {
    const line = `${JSON.stringify({ id: 'r-1', at: 1000, sandbox_id: 'sbx_1', host: 'github.com', port: 443, allowed: true, bytes_in: 5, bytes_out: 7 })}\n`
    const header = Buffer.alloc(8)
    header[0] = 1
    header.writeUInt32BE(Buffer.byteLength(line), 4)
    expect(parseProxyLog(Buffer.concat([header, Buffer.from(line)]))).toEqual([{ id: 'r-1', at: 1000, sandboxId: 'sbx_1', host: 'github.com', port: 443, allowed: true, bytesIn: 5, bytesOut: 7 }])
    expect(parseProxyLog(Buffer.from('{"started":true}\n'))).toEqual([])
  })
})

describe('strong isolation and the network log through the service', () => {
  async function setup() {
    const store = createMemoryStore()
    const driver = createFakeDriver()
    const places = await createPlaceRegistry({ store, config, local: driver, drivers: {} })
    const service = createSandboxService({ store, places, config, provision: async (_d, _i, h) => h })
    return { store, driver, service }
  }

  it('a strong create on a place without runsc fails early with the message; with runsc it works', async () => {
    const { driver, service } = await setup()
    driver.setRunsc(false)
    await expect(service.create('alice', { name: 'a', template: { isolation: 'strong' } })).rejects.toThrow(NO_RUNSC_MESSAGE)
    await expect(service.create('alice', { name: 'a', template: { isolation: 'standard' } })).resolves.toMatchObject({ state: 'running' })
    driver.setRunsc(true)
    await expect(service.create('alice', { name: 'b', template: { isolation: 'strong' } })).resolves.toMatchObject({ state: 'running' })
    await expect(service.create('alice', { name: 'c', template: { isolation: 'strong' }, gpus: 1 })).rejects.toThrow(/GPU templates cannot use strong/)
  })

  it('a full virtual machine only where KVM is, and without what cannot work in it', async () => {
    const { driver, service } = await setup()
    driver.capabilities.isolation = ['standard', 'strong', 'vm']
    driver.setVm(false)
    await expect(service.create('alice', { name: 'a', template: { isolation: 'vm' } })).rejects.toThrow(NO_KVM_MESSAGE)
    driver.setVm(true)
    const made = await service.create('alice', { name: 'a', template: { isolation: 'vm' } })
    await expect(service.snapshot('alice', made.id, { level: 'disk' })).rejects.toThrow(/not possible/)
    await expect(service.create('alice', { name: 'b', template: { isolation: 'vm' }, gpus: 1 })).rejects.toThrow(/cannot use GPUs/)
    await expect(service.create('alice', { name: 'c', template: { isolation: 'vm', profileKey: 'p' } })).rejects.toThrow(/browser profile/)
    driver.capabilities.isolation = ['standard']
    await expect(service.create('alice', { name: 'd', template: { isolation: 'vm' } })).rejects.toThrow(/does not offer full virtual machines/)
    expect(() => templateFromWire({ isolation: 'vm', gpus: 1 })).toThrow(/GPUs/)
  })

  it('E2B-style places refuse sites and strong with a clear error', async () => {
    const { driver, service } = await setup()
    driver.capabilities.networkModes = ['open', 'off']
    driver.capabilities.isolation = ['standard']
    await expect(service.create('alice', { name: 'a', template: { network: 'sites', allowedSites: ['github.com'] } })).rejects.toThrow(/does not offer the network mode 'sites'/)
    await expect(service.create('alice', { name: 'b', template: { isolation: 'strong' } })).rejects.toThrow(/does not offer strong isolation/)
    await expect(service.create('alice', { name: 'c', template: { network: false } })).resolves.toMatchObject({ state: 'running' })
  })

  it('serves the log owner-scoped, grouped by host, and a template edit reaches running sandboxes', async () => {
    const { store, service } = await setup()
    const s = await service.create('alice', { name: 'a', template: { network: 'sites', allowedSites: ['github.com'] } })
    await store.networkLog.append([
      { key: 'k1', owner: 'alice', sandboxId: s.id, at: 1_000_000, host: 'github.com', port: 443, allowed: true, bytesIn: 10, bytesOut: 2 },
      { key: 'k2', owner: 'alice', sandboxId: s.id, at: 2_000_000, host: 'evil.example', port: 443, allowed: false, bytesIn: 0, bytesOut: 0 },
      { key: 'k2', owner: 'alice', sandboxId: s.id, at: 2_000_000, host: 'evil.example', port: 443, allowed: false, bytesIn: 0, bytesOut: 0 },
      { key: 'k3', owner: 'alice', sandboxId: s.id, at: 3_000_000, host: 'evil.example', port: 443, allowed: false, bytesIn: 0, bytesOut: 0 },
    ])
    expect((await service.networkLog('alice', s.id, { limit: 10 })).data.map((e) => e.host)).toEqual(['evil.example', 'evil.example', 'github.com'])
    expect(await service.networkLog('alice', s.id, { limit: 10, group: 'host' })).toEqual({ logged: true, data: [{ host: 'evil.example', count: 2, last_at: new Date(3_000_000).toISOString(), allowed: false }, { host: 'github.com', count: 1, last_at: new Date(1_000_000).toISOString(), allowed: true }] })
    await expect(service.networkLog('bob', s.id, { limit: 10 })).rejects.toThrow(/not found/)
    const open = await service.create('carol', { name: 'o', template: {} })
    expect((await service.networkLog('carol', open.id, { limit: 10 })).logged).toBe(false)
    await store.networkLog.prune(2_500_000, 5000)
    expect((await service.networkLog('alice', s.id, { limit: 10 })).data).toHaveLength(1)
    await service.templateChanged('alice', 'tpl_x', { network: 'sites', allowedSites: ['a.com'] })
    const t = { id: 'tpl_y', owner: 'dave', name: 't', spec: { network: 'sites' as const, allowedSites: ['x.com'] }, createdAt: 1, updatedAt: 1 }
    await store.templates.insert(t)
    const fromTpl = await service.create('dave', { name: 'f', templateId: 'tpl_y' })
    await service.templateChanged('dave', 'tpl_y', { network: 'sites', allowedSites: ['y.com'] })
    expect((await service.get('dave', fromTpl.id)).template.allowedSites).toEqual(['y.com'])
  })

  it('changes a sandbox network mode, normalizes its sites, reapplies it and refuses an unsupported mode', async () => {
    const { driver, service } = await setup()
    const s = await service.create('alice', { name: 'a', template: { network: 'sites', allowedSites: ['github.com'] } })
    driver.calls.length = 0
    const off = await service.setNetwork('alice', s.id, { network: 'off' })
    expect(off.template).toMatchObject({ network: 'off', allowedSites: ['github.com'] })
    expect(driver.calls).toContain(`maintain ${s.id}`)
    const listed = await service.setNetwork('alice', s.id, { allowedSites: ['GitHub.com', 'api.example.com:8443'] })
    expect(listed.template).toMatchObject({ network: 'off', allowedSites: ['github.com', 'api.example.com:8443'] })
    driver.capabilities.networkModes = ['open', 'off']
    await expect(service.setNetwork('alice', s.id, { network: 'sites' })).rejects.toThrow(/does not offer the network mode 'sites'/)
    await expect(service.setNetwork('bob', s.id, { network: 'open' })).rejects.toThrow(/not found/)
  })

  it('tells a running sandbox about the proxy when its mode changes, and blanks it again on open', async () => {
    const store = createMemoryStore()
    const driver = createFakeDriver()
    driver.maintain = async (_id, handle, spec) => {
      const { proxy: _old, ...rest } = handle
      return spec.network === 'sites' ? { ...rest, proxy: 'http://10.0.0.2:3128' } : rest
    }
    driver.envdEnv = (handle): Record<string, string> => (handle.proxy ? { HTTP_PROXY: handle.proxy } : {})
    const places = await createPlaceRegistry({ store, config, local: driver, drivers: {} })
    const inits: (Record<string, string> | undefined)[] = []
    const envdClient = () => ({ init: async (body: { envVars?: Record<string, string> }) => { inits.push(body.envVars) } }) as never
    const service = createSandboxService({ store, places, config, provision: async (_d, _i, h) => h, envdClient })
    const s = await service.create('alice', { name: 'a', template: { network: 'open' } })
    await service.setNetwork('alice', s.id, { network: 'sites', allowedSites: ['github.com'] })
    expect(inits.at(-1)).toMatchObject({ HTTP_PROXY: 'http://10.0.0.2:3128' })
    expect((await service.get('alice', s.id)).handle.proxy).toBe('http://10.0.0.2:3128')
    await service.setNetwork('alice', s.id, { network: 'open' })
    expect(inits.at(-1)).toMatchObject({ HTTP_PROXY: '' })
    expect((await service.get('alice', s.id)).handle.proxy).toBeUndefined()
  })
})
