/**
 * Docker on a remote host over SSH. The Docker driver, with its API client
 * speaking through `docker system dial-stdio` over SSH, the egress guard
 * running through that same client, envd published on the remote host's
 * 127.0.0.1 only, and an SSH tunnel from this service to that port.
 *
 * Config `{ url: 'ssh://user@host[:port]', host_key }`, secrets
 * `{ private_key }`. Without `host_key` the driver answers `probe` only when
 * built for a connection test (and then reports the key it saw); a stored
 * place without a key never connects, and nothing else runs over an unpinned
 * connection.
 *
 * With config `power: { provider: 'aws', region, instance_id, stop_after_minutes }` and the secrets `aws_key_id` and
 * `aws_secret`, the machine is turned on and off as needed, and its address comes from AWS (the host in `url` is not used).
 */
import Docker from 'dockerode'
import type { SandboxConfig } from '../../config.ts'
import { createNetworkGuard } from '../../backends/network-guard.ts'
import { HostKeyChangedError, type Driver } from '../driver.ts'
import type { DriverFactory } from '../registry.ts'
import { createTunnels, parseSshTarget, sshConnectOptions } from '../ssh.ts'
import { createEnsureImage } from '../images.ts'
import { createDockerDriver } from './docker.ts'
import { awsPower } from '../aws.ts'
import { createPoweredDriver } from '../power.ts'

export function createDockerSshDriver(baseConfig: SandboxConfig, place: { target: string; hostKey?: string; privateKey: string; /** Connect without a pinned key to learn it (the admin's connection test). */ allowUnpinnedProbe?: boolean }): Driver {
  const config: SandboxConfig = { ...baseConfig, envdReach: 'loopback' }
  const target = parseSshTarget(place.target)
  const pinned = place.hostKey
  let changed = false
  let observed: string | undefined
  const hooks = {
    seen: (fp: string) => {
      observed = fp
      if (fp === pinned) changed = false
    },
    mismatch: () => {
      changed = true
    },
  }
  const sshOptions = () => sshConnectOptions({ privateKey: place.privateKey, pinned, hooks })
  // docker-modem's SSH agent returns an ssh2 channel as the HTTP socket. Node
  // calls `setTimeout()` on connected sockets, which that channel does not
  // implement, so no request timeout can be used on this transport.
  const dockerOver = () => new Docker({ protocol: 'ssh', host: target.host, port: target.port, username: target.username, sshOptions: sshOptions() })
  const client = dockerOver()
  const puller = dockerOver()
  const tunnels = pinned ? createTunnels({ target, privateKey: place.privateKey, hostKey: pinned }) : undefined

  const ensure = createEnsureImage(client, puller)
  const inner = createDockerDriver(config, createNetworkGuard(client, config, ensure), client, puller, {
    kind: 'docker-ssh',
    ensure,
    discovery: Boolean(pinned),
    async reach(hostPort) {
      if (!tunnels) throw new Error('the host key is not pinned')
      const tunnel = await tunnels.open(hostPort)
      return { baseUrl: `http://127.0.0.1:${String(tunnel.localPort)}`, release: () => tunnel.close() }
    },
  })

  const keyError = (e: unknown): unknown => (changed || e instanceof HostKeyChangedError ? new HostKeyChangedError('the host key changed') : e)

  const driver: Driver = {
    ...inner,
    async probe() {
      if (!pinned && !place.allowUnpinnedProbe) return { ok: false, reason: 'host key not confirmed' }
      const r = await inner.probe()
      if (!r.ok && changed) return { ok: false, reason: 'host key changed', hostKeyChanged: true }
      return r
    },
    observedHostKey: () => observed,
    async close() {
      await inner.close?.()
      await tunnels?.closeAll()
    },
  }
  // Everything but probe/close runs only on a pinned connection, and a host key mismatch surfaces as HostKeyChangedError.
  for (const name of ['discoverGpus', 'create', 'start', 'stop', 'destroy', 'status', 'envdEndpoint', 'listManaged', 'maintain', 'releaseOwner', 'describeImage', 'commitCache', 'collectNetworkLog'] as const) {
    const fn = inner[name] as ((...a: unknown[]) => Promise<unknown>) | undefined
    if (!fn) continue
    ;(driver as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      if (!pinned) throw new Error('the host key is not pinned')
      try {
        return await fn(...args)
      } catch (e) {
        throw keyError(e)
      }
    }
  }
  return driver
}

/** Registry factory for kind `docker-ssh`. */
export function dockerSshFactory(config: SandboxConfig, deps: { ec2?: string; pollMs?: number } = {}): DriverFactory {
  return (record, secrets, opts) => {
    const target = record.config.url
    if (typeof target !== 'string') throw new Error('url is required')
    const parsed = parseSshTarget(target)
    if (!secrets.private_key) throw new Error('private_key is required')
    const hostKey = record.config.host_key
    const at = (url: string) => createDockerSshDriver(config, { target: url, privateKey: secrets.private_key!, ...(typeof hostKey === 'string' && hostKey ? { hostKey } : {}), ...(opts?.forTest ? { allowUnpinnedProbe: true } : {}) })
    if (record.config.power === undefined) return at(target)
    const p = record.config.power as Record<string, unknown> | null
    if (p?.provider !== 'aws') throw new Error("power.provider must be 'aws'")
    const { region, instance_id: instanceId, stop_after_minutes: minutes = 15 } = p
    if (typeof region !== 'string' || !/^[a-z]{2}(-[a-z]+)+-\d$/u.test(region)) throw new Error('power.region must look like eu-west-1')
    if (typeof instanceId !== 'string' || !/^i-[0-9a-f]{8,17}$/u.test(instanceId)) throw new Error('power.instance_id must look like i-0123456789abcdef0')
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('power.stop_after_minutes must be 1-1440')
    if (!secrets.aws_key_id || !secrets.aws_secret) throw new Error('aws_key_id and aws_secret are required')
    return createPoweredDriver(awsPower({ region, instanceId, keyId: secrets.aws_key_id.trim(), secret: secrets.aws_secret.trim(), ...(deps.ec2 ? { endpoint: deps.ec2 } : {}) }), {
      at: (address) => at(`ssh://${encodeURIComponent(parsed.username)}@${address}:${String(parsed.port)}`),
      stopAfterMs: minutes * 60_000,
      ...(opts?.forTest ? { wakeOnProbe: true } : {}),
      ...(deps.pollMs ? { pollMs: deps.pollMs } : {}),
    })
  }
}
