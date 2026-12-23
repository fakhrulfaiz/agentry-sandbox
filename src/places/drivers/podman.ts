/**
 * Podman on this computer, through the Docker API that its socket speaks: the Docker driver with other firewall rules.
 * It must be the system's Podman (rootful): the rules that keep sandboxes away from this computer and its network need
 * root, and without them no sandbox starts.
 *
 * Not like Docker: no "only these sites", and sandboxes of the same owner can reach each other.
 *
 * Config `{ socket? }` (default `/run/podman/podman.sock`).
 */
import Docker from 'dockerode'
import { createNetworkGuard } from '../../backends/network-guard.ts'
import type { SandboxConfig } from '../../config.ts'
import type { Driver } from '../driver.ts'
import { createEnsureImage } from '../images.ts'
import type { DriverFactory } from '../registry.ts'
import { createDockerDriver, type DockerDriverOptions } from './docker.ts'

const SOCKET = '/run/podman/podman.sock'

export function createPodmanDriver(config: SandboxConfig, connect: (timeout?: number) => Docker, options: DockerDriverOptions = {}): Driver {
  const [client, puller] = [connect(60_000), connect()]
  const ensure = createEnsureImage(client, puller)
  // Podman publishes on 127.0.0.1 like Docker does; the address of a container is not reachable everywhere.
  const inner = createDockerDriver({ ...config, envdReach: 'loopback', runtime: 'runc', egress: true }, createNetworkGuard(client, config, ensure, undefined, 'FORWARD'), client, puller, { ...options, kind: 'podman', ensure })
  return {
    ...inner,
    capabilities: { ...inner.capabilities, networkModes: ['open', 'off'], isolation: ['standard'], gpu: false, templateFields: inner.capabilities.templateFields.filter((f) => f !== 'allowedSites' && f !== 'isolation') },
    async discoverGpus() {
      return []
    },
    async probe() {
      try {
        const v = (await client.version()) as { Version?: string; Components?: { Name?: string }[] }
        if (!v.Components?.some((c) => /podman/iu.test(c.Name ?? ''))) return { ok: false, reason: 'this is not Podman; Docker on this computer is a place already' }
        if (((await client.info()) as { SecurityOptions?: string[] }).SecurityOptions?.some((o) => o.includes('rootless'))) return { ok: false, reason: 'this Podman runs without root, so the network of sandboxes cannot be guarded; use the one of the system: sudo systemctl enable --now podman.socket' }
        return { ok: true, version: `Podman ${v.Version ?? ''}`.trim() }
      } catch (e) {
        const { code, message } = e as Error & { code?: string }
        if (code === 'ENOENT') return { ok: false, reason: 'Podman is not running here; start it with: sudo systemctl enable --now podman.socket' }
        if (code === 'EACCES') return { ok: false, reason: 'the user that runs this service may not use the socket of Podman' }
        return { ok: false, reason: `Podman could not be reached: ${message}` }
      }
    },
  }
}

export function podmanFactory(config: SandboxConfig): DriverFactory {
  return ({ config: c }) => {
    const socketPath = c.socket === undefined || c.socket === '' ? SOCKET : c.socket
    if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || /[\0\n]/u.test(socketPath)) throw new Error('socket must be the full path of a socket')
    return createPodmanDriver(config, (timeout) => new Docker({ socketPath, ...(timeout ? { timeout } : {}) }))
  }
}
