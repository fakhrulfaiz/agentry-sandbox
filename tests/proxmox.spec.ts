import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { proxmoxFactory } from '../src/places/drivers/proxmox.ts'
import type { PlaceRecord } from '../src/store/types.ts'
import { dockerAvailable } from './support/docker.ts'
import { startFakeProxmox } from './support/fake-proxmox.ts'
import { config, serviceWith, wholeStory } from './support/whole-story.ts'

const make = (cfg: Record<string, unknown>, token: string, forTest = false) => proxmoxFactory(config)({ config: cfg } as unknown as PlaceRecord, { token }, forTest ? { forTest } : undefined)
const TOKEN = 'me@pam!x=01234567-89ab-cdef-0123-456789abcdef'

describe('proxmox', () => {
  it('refuses settings that cannot work, and a place whose certificate nobody confirmed', () => {
    const good = { url: 'https://pve:8006', node: 'pve', template: 9000 }
    expect(() => make(good, TOKEN)).toThrow('host_key is required')
    expect(() => make({ ...good, host_key: 'SHA256:x' }, TOKEN)).not.toThrow()
    expect(() => make({ ...good, url: 'http://pve:8006' }, TOKEN, true)).toThrow('https://')
    expect(() => make({ ...good, node: '../x' }, TOKEN, true)).toThrow('node')
    expect(() => make({ ...good, template: 'x' }, TOKEN, true)).toThrow('template')
    expect(() => make(good, 'secret', true)).toThrow('API token')
  })

  it.skipIf(!dockerAvailable || spawnSync('openssl', ['version']).status !== 0)('does everything a sandbox must, on virtual machines', async () => {
    const pve = await startFakeProxmox()
    try {
      const cfg = { url: pve.url, node: 'pve', template: 9000, pool: 'agentry' }
      // The test shows the certificate without sending the token.
      const look = make(cfg, pve.token, true)
      expect(await look.probe()).toMatchObject({ ok: true })
      expect(pve.calls).toEqual([])
      const pinned = { ...cfg, host_key: look.observedHostKey?.() }
      expect(pinned.host_key).toMatch(/^SHA256:/u)

      expect(await make(pinned, TOKEN).probe()).toEqual({ ok: false, reason: 'Proxmox refused the API token' })
      expect(await make({ ...pinned, template: 100 }, pve.token).probe()).toMatchObject({ ok: false, reason: expect.stringContaining('no template 100') })
      pve.firewallOn = false
      expect(await make(pinned, pve.token).probe()).toMatchObject({ ok: false, reason: expect.stringContaining('firewall') })
      pve.firewallOn = true

      const factory = proxmoxFactory(config, { pollMs: 20, sshPort: pve.sshPort })
      const on = await serviceWith('proxmox', factory, pinned, { token: pve.token })
      await wholeStory(on, { resources: { cpus: 1.5, memoryMb: 1500 } })
      expect(pve.machines.size).toBe(0)
      const m = pve.made[0]!
      expect(m.config).toMatchObject({ cores: '2', memory: '1500', tags: 'agentry-sandbox', net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1' })
      expect(m.options).toMatchObject({ enable: '1', policy_in: 'DROP', policy_out: 'ACCEPT' })
      expect(m.rules.filter((r) => r.type === 'in')).toEqual([{ enable: '1', type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22' }])
      // Name lookups are allowed before private addresses are blocked.
      const at = (find: (r: Record<string, string>) => boolean) => m.rules.findIndex(find)
      expect(at((r) => r.dport === '53')).toBeLessThan(at((r) => r.dest === '10.0.0.0/8'))
      expect(at((r) => r.dport === '53')).toBeGreaterThanOrEqual(0)

      // Without internet; and what the machine keeps of us: nothing, the key is sealed apart from the handle.
      const off = await on.service.create('alice', { name: 'off', place: 'place_x', template: { network: 'off' } as never })
      expect(off.error).toBeNull()
      expect(pve.made[1]!.options.policy_out).toBe('DROP')
      const kept = (await on.store.sandboxes.getAny(off.id))!
      expect(JSON.stringify(kept.handle)).not.toContain('PRIVATE KEY')

      // Another server at the address gets nothing.
      pve.changeCertificate()
      const before = pve.calls.length
      expect((await factory({ config: pinned } as unknown as PlaceRecord, { token: pve.token }).probe())).toMatchObject({ ok: false, reason: expect.stringContaining('certificate changed') })
      expect(pve.calls.length).toBe(before)
    } finally {
      await pve.close()
    }
  }, 240_000)
})
