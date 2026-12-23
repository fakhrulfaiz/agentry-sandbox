/**
 * Runs on a real Podman; skipped unless AGENTRY_SANDBOX_TEST_PODMAN names a container of the local Docker in which one
 * serves its API on port 8080 (published on 127.0.0.1:18080):
 *   docker run -d --name podman-test --privileged -p 127.0.0.1:18080:8080 quay.io/podman/stable podman system service --time=0 tcp:0.0.0.0:8080
 */
import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import Docker from 'dockerode'
import { describe, expect, it } from 'vitest'
import { createPodmanDriver } from '../src/places/drivers/podman.ts'
import { listenFor } from '../src/places/tunnel.ts'
import { config, serviceWith, wholeStory } from './support/whole-story.ts'

const box = process.env.AGENTRY_SANDBOX_TEST_PODMAN
/** Its ports are published inside that container, so they are reached through it. */
const inside = async (port: number) => {
  const reach = await listenFor(async () => {
    const p = spawn('docker', ['exec', '-i', box!, 'bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${String(port)}; cat <&3 & cat >&3; wait`], { stdio: ['pipe', 'pipe', 'ignore'] })
    return Duplex.from({ readable: p.stdout, writable: p.stdin })
  })
  return { baseUrl: reach.baseUrl, release: () => reach.close() }
}
const place = () => serviceWith('podman', () => createPodmanDriver(config, (timeout) => new Docker({ host: '127.0.0.1', port: 18_080, ...(timeout ? { timeout } : {}) }), { reach: inside }), {})
const image = process.env.AGENTRY_SANDBOX_TEST_PODMAN_IMAGE ?? 'docker.io/library/debian:bookworm-slim'

describe.skipIf(!box)('podman live', () => {
  it('does everything a sandbox must', async () => {
    await wholeStory(await place(), { image })
  }, 300_000)

  it('lets a sandbox reach the internet but not the computer, and an "off" one nothing', async () => {
    const { service, run } = await place()
    const s = await service.create('alice', { name: 'net', place: 'place_x', template: { image } })
    try {
      const reach = (host: string, port: number) => run(s.id, `timeout 4 bash -c 'exec 3<>/dev/tcp/${host}/${String(port)}' 2>/dev/null && echo yes || echo no`)
      const gateway = await run(s.id, `awk '$2=="00000000"{print $3}' /proc/net/route | sed 's/\\(..\\)\\(..\\)\\(..\\)\\(..\\)/0x\\4 0x\\3 0x\\2 0x\\1/' | xargs printf '%d.%d.%d.%d'`)
      expect(gateway).toMatch(/^10\./u)
      expect(await reach('deb.debian.org', 80)).toBe('yes')
      expect(await reach(gateway, 8080)).toBe('no')
      await service.setNetwork('alice', s.id, { network: 'off' })
      expect(await reach('151.101.2.132', 80)).toBe('no')
    } finally {
      await service.destroy('alice', s.id)
    }
  }, 300_000)
})
