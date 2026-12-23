/**
 * The egress proxy of one Docker host: a single `agentry-egress` container joined to every owner network
 * that has a "only these sites" sandbox, at a fixed address (`.254`) on each. The service talks to it only
 * through the Docker API, so it works the same on a remote host: a sandbox's list is a small file put into
 * the container (`putArchive`), and what the proxy saw is read from its logs. Nothing is published, and
 * the proxy has no admin port.
 */
import { pack } from 'tar-stream'
import type Docker from 'dockerode'
import type { EnsureImage } from '../places/images.ts'
import type { NetworkLogEntry } from '../store/types.ts'

/** One image for both network helpers: this proxy, and the short-lived firewall helper of `network-guard.ts`. */
export const NETWORK_IMAGE = 'ghcr.io/fakhrulfaiz/agentry-network:1'
export const EGRESS_IMAGE = NETWORK_IMAGE
export const EGRESS_CONTAINER = 'agentry-egress'
export const EGRESS_PORT = 3128
const TABLE_DIR = '/run/egress'

const isNotFound = (e: unknown) => (e as { statusCode?: number }).statusCode === 404

/** The proxy's address on a /24 owner network: the last usable one (sandboxes are handed addresses from the bottom). */
export function proxyAddressIn(subnet: string): string {
  const [a, b, c] = subnet.split('/')[0]!.split('.')
  return `${a!}.${b!}.${c!}.254`
}

/** One line of the proxy's log, as the service keeps it. */
export interface ProxyLogLine extends NetworkLogEntry {
  /** Unique per proxy run and request: the store ignores one it has already. */
  id: string
}

/** Reads the proxy's JSON lines out of a Docker log stream (8-byte frame headers when the container has no TTY). */
export function parseProxyLog(raw: Buffer): ProxyLogLine[] {
  let text = ''
  let i = 0
  // Framed output: [stream, 0, 0, 0, size x4] then the payload.
  while (i + 8 <= raw.length && raw[i]! <= 2 && raw[i + 1] === 0 && raw[i + 2] === 0 && raw[i + 3] === 0) {
    const size = raw.readUInt32BE(i + 4)
    text += raw.subarray(i + 8, i + 8 + size).toString('utf8')
    i += 8 + size
  }
  if (i === 0) text = raw.toString('utf8')
  const out: ProxyLogLine[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      const v = JSON.parse(line) as Record<string, unknown>
      if (typeof v.id !== 'string' || typeof v.at !== 'number' || typeof v.host !== 'string' || typeof v.port !== 'number' || typeof v.allowed !== 'boolean') continue
      out.push({ id: v.id, at: v.at, sandboxId: typeof v.sandbox_id === 'string' ? v.sandbox_id : '', host: v.host, port: v.port, allowed: v.allowed, bytesIn: Number(v.bytes_in) || 0, bytesOut: Number(v.bytes_out) || 0 })
    } catch {
      // Not one of ours.
    }
  }
  return out
}

export interface EgressProxy {
  /** Makes sure the proxy runs and is joined to `network`; returns its address there. */
  attach(network: string, subnet: string): Promise<{ ip: string; port: number }>
  /** Sets the list the sandbox at `ip` is held to. */
  setSandbox(ip: string, sandboxId: string, sites: string[]): Promise<void>
  /** Takes a sandbox's list away (its requests are refused from then on). */
  removeSandbox(ip: string): Promise<void>
  /** Leaves a network (before it is removed). */
  detach(network: string): Promise<void>
  /** What the proxy logged since `sinceMs` (empty when there is no proxy). */
  collect(sinceMs: number): Promise<ProxyLogLine[]>
}

export function createEgressProxy(docker: Docker, ensure?: EnsureImage): EgressProxy {
  let chain: Promise<unknown> = Promise.resolve()
  /** One change to the proxy container at a time. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => {})
    return run
  }

  async function putFile(name: string, content: string): Promise<void> {
    const p = pack()
    p.entry({ name, mode: 0o644, uid: 0, gid: 0 }, content)
    p.finalize()
    const chunks: Buffer[] = []
    for await (const c of p as AsyncIterable<Buffer>) chunks.push(c)
    await docker.getContainer(EGRESS_CONTAINER).putArchive(Buffer.concat(chunks), { path: TABLE_DIR })
  }

  return {
    attach(network, subnet) {
      const ip = proxyAddressIn(subnet)
      return serial(async () => {
        const container = docker.getContainer(EGRESS_CONTAINER)
        const make = async () => {
          await ensure?.(EGRESS_IMAGE)
          try {
            await docker.createContainer({
              name: EGRESS_CONTAINER,
              Image: EGRESS_IMAGE,
              Labels: { 'agentry.egress': 'true' },
              HostConfig: {
                NetworkMode: network,
                CapDrop: ['ALL'],
                SecurityOpt: ['no-new-privileges'],
                PidsLimit: 512,
                Memory: 256 * 1024 * 1024,
                RestartPolicy: { Name: 'unless-stopped' },
                LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
              },
              NetworkingConfig: { EndpointsConfig: { [network]: { IPAMConfig: { IPv4Address: ip } } } },
            })
          } catch (e) {
            // Another service process made it first.
            if ((e as { statusCode?: number }).statusCode !== 409) throw e
          }
        }
        let info = await container.inspect().catch((e: unknown) => {
          if (!isNotFound(e)) throw e
          return undefined
        })
        if (!info) {
          await make()
          info = await container.inspect()
        }
        if (!info.State.Running) {
          try {
            await container.start()
          } catch (e) {
            // A network it was made on is gone (removed, or the host restarted without it): start over on this one.
            await container.remove({ force: true }).catch(() => {})
            await make()
            info = await container.inspect()
            await container.start()
          }
        }
        if (!info.NetworkSettings.Networks?.[network]) {
          try {
            await docker.getNetwork(network).connect({ Container: EGRESS_CONTAINER, EndpointConfig: { IPAMConfig: { IPv4Address: ip } } })
          } catch (e) {
            if (/already exists|already connected/i.test((e as Error).message)) return { ip, port: EGRESS_PORT }
            // Made on a network that has since been removed, it cannot join another: start over on this one.
            await container.remove({ force: true })
            await make()
            await container.start()
          }
        }
        return { ip, port: EGRESS_PORT }
      })
    },

    setSandbox(ip, sandboxId, sites) {
      return serial(() => putFile(`${ip}.json`, JSON.stringify({ sandbox_id: sandboxId, sites })))
    },

    removeSandbox(ip) {
      return serial(() => putFile(`${ip}.json`, JSON.stringify({ remove: true })).catch((e: unknown) => {
        if (!isNotFound(e)) throw e
      }))
    },

    detach(network) {
      return serial(async () => {
        await docker.getNetwork(network).disconnect({ Container: EGRESS_CONTAINER, Force: true }).catch(() => {})
      })
    },

    async collect(sinceMs) {
      try {
        const buf = (await docker.getContainer(EGRESS_CONTAINER).logs({ stdout: true, stderr: false, since: Math.max(0, Math.floor(sinceMs / 1000) - 1) })) as unknown as Buffer
        return parseProxyLog(buf)
      } catch (e) {
        if (isNotFound(e)) return []
        throw e
      }
    },
  }
}
