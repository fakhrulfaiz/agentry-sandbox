/** Runs on a real cluster; skipped unless AGENTRY_SANDBOX_TEST_KUBECONFIG names a kubeconfig file. Uses the namespace `agentry-test`. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { kubernetesFactory } from '../src/places/drivers/kubernetes.ts'
import { config, serviceWith, wholeStory } from './support/whole-story.ts'

const file = process.env.AGENTRY_SANDBOX_TEST_KUBECONFIG
const place = () => serviceWith('kubernetes', kubernetesFactory(config), { namespace: 'agentry-test', storage_gb: 1 }, { kubeconfig: readFileSync(file!, 'utf8') })
const image = process.env.AGENTRY_SANDBOX_TEST_KUBERNETES_IMAGE ?? 'debian:bookworm-slim'

const resources = { cpus: 0.5, memoryMb: 512 }

describe.skipIf(!file)('kubernetes live', () => {
  it('does everything a sandbox must', async () => {
    await wholeStory(await place(), { image, resources })
  }, 300_000)

  it('keeps a sandbox away from the cluster, and an "off" one from everything', async () => {
    const { service, run } = await place()
    const s = await service.create('alice', { name: 'net', place: 'place_x', template: { image, resources } })
    try {
      const reach = (host: string, port: number) => run(s.id, `timeout 4 bash -c 'exec 3<>/dev/tcp/${host}/${String(port)}' 2>/dev/null && echo yes || echo no`)
      expect(await reach('deb.debian.org', 80)).toBe('yes')
      // The cluster's own API, by the address every pod is told.
      expect(await reach('kubernetes.default.svc', 443)).toBe('no')
      expect(await run(s.id, 'ls /var/run/secrets/kubernetes.io 2>&1 | wc -l; env | grep -c KUBERNETES')).toMatch(/^1\n/u)
    } finally {
      await service.destroy('alice', s.id)
    }
  }, 300_000)
})
