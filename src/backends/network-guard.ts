/**
 * Sandbox networking for Docker: one bridge per owner with inter-container
 * traffic off, and firewall rules (applied in the Docker host's network
 * namespace by a short-lived privileged helper) so sandboxes reach the
 * internet but not the host, the LAN, private ranges or cloud metadata.
 * A network-off sandbox gets no new outbound connections at all.
 *
 * Docker keeps the chain DOCKER-USER for such rules; Podman has none, so there they go to FORWARD (`chain`).
 *
 * Every rule carries an `agentry-…` comment, so the guard only ever adds or
 * removes its own rules. Rules are re-checked on every sandbox start, which
 * also restores them after the Docker host restarts.
 */
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type Docker from 'dockerode'
import type { SandboxConfig } from '../config.ts'
import type { NetworkGuard } from './types.ts'
import type { EnsureImage } from '../places/images.ts'
import { BLOCKED_RANGES, isBlockedIp } from '../../images/network/policy.ts'
import { createEgressProxy, NETWORK_IMAGE, type EgressProxy } from './egress-proxy.ts'

/** Private, link-local, shared, reserved and multicast ranges, plus cloud metadata hosts: sandboxes reach the public internet only (defined with the egress proxy, which refuses the same ranges). */
export { BLOCKED_RANGES }
export const GUARD_IMAGE = NETWORK_IMAGE

export const ownerNetworkName = (owner: string) => `agentry-sbx-${createHash('sha256').update(owner).digest('hex').slice(0, 12)}`

const isNotFound = (e: unknown) => (e as { statusCode?: number }).statusCode === 404

/** Shell that adds a rule unless present (`add CHAIN args…` inserts at the top of CHAIN). */
const PRELUDE = `set -e
add() { chain=$1; shift; iptables -C "$chain" "$@" 2>/dev/null || iptables -I "$chain" 1 "$@"; }
# Like add, but just above the rules tagged TAG: under those of single sandboxes, which may be stricter.
add_above() { tag=$1; chain=$2; shift 2; iptables -C "$chain" "$@" 2>/dev/null && return 0; at=$(iptables -S "$chain" | grep '^-A' | grep -nF -- "--comment $tag " | head -1 | cut -d: -f1); [ -n "$at" ] || at=1; iptables -I "$chain" "$at" "$@"; }
drop_tagged() { for chain in DOCKER-USER INPUT; do iptables -S "$chain" | grep -F -- "--comment $1" | sed 's/^-A /-D /' | while read -r rule; do eval iptables "$rule"; done; done; }
`

/**
 * The name servers that Docker asks from inside a sandbox's network, from the note it leaves in `/etc/resolv.conf`; only
 * those on addresses we block. Those written as `host(...)` it asks from the host, past our rules.
 */
export function blockedNameServers(resolvConf: string): string[] {
  const list = /^# ExtServers: \[([^\]]*)\]/mu.exec(resolvConf)?.[1] ?? ''
  return list.split(/\s+/u).filter((ip) => isIP(ip) === 4 && isBlockedIp(ip))
}

/** Lets a network ask those name servers, and nothing else there. Without it nothing in the network finds any name. */
export function nameServerRules(subnet: string, tag: string, servers: string[]): string {
  return servers.flatMap((ip) => ['udp', 'tcp'].map((proto) => `add_above ${tag} DOCKER-USER -s ${subnet} -d ${ip} -p ${proto} --dport 53 -m comment --comment ${tag} -j RETURN`)).join('\n')
}

/** `dns`: the address on the host that answers names for this network (Podman's; Docker answers inside the sandbox). */
function subnetRules(subnet: string, tag: string, dns?: string): string {
  const lines = BLOCKED_RANGES.map((range) => `add DOCKER-USER -s ${subnet} -d ${range} -m conntrack --ctstate NEW -m comment --comment ${tag} -j DROP`)
  // New connections from the sandbox network to the Docker host itself (gateway, host.docker.internal, published ports).
  lines.push(`add INPUT -s ${subnet} -m conntrack --ctstate NEW -m comment --comment ${tag} -j DROP`)
  if (dns) for (const proto of ['udp', 'tcp']) lines.push(`add INPUT -s ${subnet} -d ${dns} -p ${proto} --dport 53 -m comment --comment ${tag} -j ACCEPT`)
  return lines.join('\n')
}

export interface DockerNetworkGuard extends NetworkGuard {
  removeOwnerNetwork(owner: string): Promise<void>
  /** Drops `agentry-c-*` rules of containers not in `active` (left by crashes or older versions). */
  prune(activeContainerIds: string[]): Promise<number>
}

/** Owner networks get /24s from this pool, so many owners fit (Docker's defaults hand out whole /16s). */
export const SUBNET_POOL_PREFIX = '10.213'

/** The rules of a sandbox that may reach only the egress proxy: nothing new leaves it except to the proxy's port. */
export function sitesRules(sandboxIp: string, proxyIp: string, proxyPort: number, tag: string): string[] {
  return [
    `add DOCKER-USER -s ${sandboxIp} -m conntrack --ctstate NEW -m comment --comment ${tag} -j DROP`,
    `add INPUT -s ${sandboxIp} -m conntrack --ctstate NEW -m comment --comment ${tag} -j DROP`,
    // Inserted last, so they sit above the drops. Owner networks have inter-container traffic off; this carves out the proxy alone.
    `add DOCKER-USER -s ${proxyIp} -d ${sandboxIp} -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment ${tag} -j ACCEPT`,
    `add DOCKER-USER -s ${sandboxIp} -d ${proxyIp} -p tcp --dport ${String(proxyPort)} -m conntrack --ctstate NEW,ESTABLISHED -m comment --comment ${tag} -j ACCEPT`,
  ]
}

export function createNetworkGuard(docker: Docker, config: SandboxConfig, ensure?: EnsureImage, egress: EgressProxy = createEgressProxy(docker, ensure), chain: 'DOCKER-USER' | 'FORWARD' = 'DOCKER-USER'): DockerNetworkGuard {
  /** Where each running "only these sites" container's list was put (to take it away on stop). */
  const listed = new Map<string, string>()
  async function helper(script: string): Promise<void> {
    await ensure?.(GUARD_IMAGE)
    const container = await docker.createContainer({
      Image: GUARD_IMAGE,
      Entrypoint: ['/bin/sh', '-c'],
      Cmd: [(PRELUDE + script).replaceAll('DOCKER-USER', chain)],
      Labels: { 'agentry.netguard': 'true' },
      HostConfig: { NetworkMode: 'host', Privileged: true, AutoRemove: false },
    })
    try {
      await container.start()
      const { StatusCode } = (await container.wait()) as { StatusCode: number }
      if (StatusCode !== 0) {
        const logs = (await container.logs({ stdout: true, stderr: true })).toString('utf8')
        throw new Error(`network guard failed (exit ${String(StatusCode)}): ${logs.trim().slice(-400)}`)
      }
    } finally {
      await container.remove({ force: true }).catch(() => {})
    }
  }

  /**
   * Which name servers have to be let through on a network (a router at home, the ones of Azure and AWS). Read in a container
   * of ours and not in the sandbox, which could name any address of the host's network there. A computer changes networks,
   * so it is not remembered for long.
   */
  let servers: { list: string[]; at: number } | undefined
  async function nameServers(netName: string): Promise<string[]> {
    if (servers && Date.now() - servers.at < 300_000) return servers.list
    await ensure?.(GUARD_IMAGE)
    const container = await docker.createContainer({ Image: GUARD_IMAGE, Entrypoint: ['/bin/cat'], Cmd: ['/etc/resolv.conf'], Tty: true, Labels: { 'agentry.netguard': 'true' }, HostConfig: { NetworkMode: netName, CapDrop: ['ALL'] } })
    try {
      await container.start()
      await container.wait()
      servers = { list: blockedNameServers((await container.logs({ stdout: true, stderr: false })).toString('utf8')), at: Date.now() }
      return servers.list
    } finally {
      await container.remove({ force: true }).catch(() => {})
    }
  }

  async function subnetOf(name: string): Promise<string | undefined> {
    return (await docker.getNetwork(name).inspect()).IPAM?.Config?.[0]?.Subnet
  }
  const gatewayOf = async (name: string): Promise<string | undefined> => (await docker.getNetwork(name).inspect()).IPAM?.Config?.[0]?.Gateway

  return {
    async networkFor(owner) {
      const name = ownerNetworkName(owner)
      try {
        await docker.getNetwork(name).inspect()
        return name
      } catch (e) {
        if (!isNotFound(e)) throw e
      }
      const used = new Set<string>()
      for (const n of await docker.listNetworks()) for (const c of n.IPAM?.Config ?? []) if (c.Subnet) used.add(c.Subnet)
      for (let i = 0; i < 256; i++) {
        const subnet = `${SUBNET_POOL_PREFIX}.${String(i)}.0/24`
        if (used.has(subnet)) continue
        try {
          await docker.createNetwork({
            Name: name,
            Driver: 'bridge',
            EnableIPv6: false,
            IPAM: { Driver: 'default', Config: [{ Subnet: subnet, Gateway: `${SUBNET_POOL_PREFIX}.${String(i)}.1` }] },
            Options: { 'com.docker.network.bridge.enable_icc': 'false' },
            Labels: { 'agentry.managed': 'true', 'agentry.network.owner': owner },
          })
          return name
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode
          // Another create for this owner won the race: use its network.
          if (code === 409) {
            try {
              await docker.getNetwork(name).inspect()
              return name
            } catch {
              continue
            }
          }
          // The subnet overlaps a network Docker knows another way: try the next one.
          if (/overlap|pool/i.test((e as Error).message)) continue
          throw e
        }
      }
      throw new Error('no free sandbox subnet left in the pool')
    },

    async collectLog(sinceMs) {
      return egress.collect(sinceMs)
    },

    async releaseFor(containerId) {
      const ip = listed.get(containerId)
      if (ip) {
        listed.delete(containerId)
        await egress.removeSandbox(ip).catch(() => {})
      }
      if (!config.egress) return
      await helper(`drop_tagged agentry-c-${containerId.slice(0, 12)}`)
    },

    async prune(active) {
      if (!config.egress) return 0
      const keep = active.map((id) => `agentry-c-${id.slice(0, 12)}`).join(' ')
      const script = `keep="${keep}"; n=0
for tag in $( (iptables -S DOCKER-USER; iptables -S INPUT) | grep -o 'agentry-c-[0-9a-f]*' | sort -u); do
  case " $keep " in *" $tag "*) ;; *) drop_tagged "$tag"; n=$((n+1));; esac
done
echo "pruned=$n"`
      await helper(script)
      return 0
    },

    async applyFor(containerId, { network, sites }) {
      if (!config.egress && !sites) return
      const info = await docker.getContainer(containerId).inspect()
      const [netName, net] = Object.entries(info.NetworkSettings.Networks ?? {})[0] ?? []
      if (!netName || !net) return
      const subnet = netName.startsWith('agentry-sbx-') ? await subnetOf(netName) : undefined
      const tag = `agentry-c-${containerId.slice(0, 12)}`
      // Only these sites: join the proxy to this network, give it the list, and let the sandbox reach nothing else.
      let proxy: { ip: string; port: number } | undefined
      if (sites && subnet && net.IPAddress) {
        proxy = await egress.attach(netName, subnet)
        await egress.setSandbox(net.IPAddress, sites.sandboxId, sites.allowed)
        listed.set(containerId, net.IPAddress)
      }
      if (!config.egress) return proxy ? { proxy: `http://${proxy.ip}:${String(proxy.port)}` } : undefined
      const names = subnet && network && chain === 'DOCKER-USER' ? nameServerRules(subnet, `agentry-n-${netName}`, await nameServers(netName)) : ''
      const parts = [subnet ? subnetRules(subnet, `agentry-n-${netName}`, chain === 'FORWARD' ? await gatewayOf(netName) : undefined) : '', names, `drop_tagged ${tag}`]
      if (proxy && net.IPAddress) {
        parts.push(...sitesRules(net.IPAddress, proxy.ip, proxy.port, tag))
      } else if (!network && net.IPAddress) {
        parts.push(`add DOCKER-USER -s ${net.IPAddress} -m conntrack --ctstate NEW -m comment --comment ${tag} -j DROP`)
        parts.push(`add INPUT -s ${net.IPAddress} -m conntrack --ctstate NEW -m comment --comment ${tag} -j DROP`)
      }
      await helper(parts.filter(Boolean).join('\n'))
      return proxy ? { proxy: `http://${proxy.ip}:${String(proxy.port)}` } : undefined
    },

    async removeOwnerNetwork(owner) {
      const name = ownerNetworkName(owner)
      await egress.detach(name)
      await helper(`drop_tagged agentry-n-${name}`).catch(() => {})
      await docker.getNetwork(name).remove().catch((e: unknown) => {
        if (!isNotFound(e)) throw e
      })
    },
  }
}
