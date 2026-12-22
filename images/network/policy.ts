/**
 * What the egress proxy allows, as pure functions: the site list syntax, host matching and the
 * blocked ranges. The proxy image runs this file as is, and the service imports it to validate
 * lists and to build the guard, so there is one definition of both.
 */
import { isIP } from 'node:net'

/** Private, link-local, shared, reserved and multicast ranges, plus cloud metadata hosts: sandboxes reach the public internet only. */
export const BLOCKED_RANGES = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32']

/** The most entries one list may hold. */
export const MAX_SITES = 200

export interface SitePattern {
  /** `*.host`: subdomains of `host` but not `host` itself. */
  wildcard: boolean
  host: string
  /** Absent: ports 80 and 443. */
  port?: number
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/** Parses `host`, `*.host`, `host:port` or a plain IPv4 address (`1.2.3.4`, `1.2.3.4:8080`); undefined when it is not one. */
export function parseSite(raw: string): SitePattern | undefined {
  let text = raw.trim().toLowerCase()
  if (!text || text.length > 300) return undefined
  let port: number | undefined
  const colon = text.lastIndexOf(':')
  if (colon >= 0) {
    const p = text.slice(colon + 1)
    if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) return undefined
    port = Number(p)
    text = text.slice(0, colon)
  }
  const wildcard = text.startsWith('*.')
  const host = (wildcard ? text.slice(2) : text).replace(/\.$/, '')
  if (!host || host.length > 253) return undefined
  if (isIP(host) === 4) return wildcard ? undefined : { wildcard: false, host, ...(port !== undefined ? { port } : {}) }
  const labels = host.split('.')
  if (!labels.every((l) => LABEL.test(l))) return undefined
  // `*.com` would allow a whole top-level domain: a wildcard needs a registrable name behind it.
  if (wildcard && labels.length < 2) return undefined
  return { wildcard, host, ...(port !== undefined ? { port } : {}) }
}

/** Validates and cleans a list (trimmed, lower-cased, no duplicates); throws an Error naming the bad entry. */
export function normalizeSites(list: readonly string[]): string[] {
  if (list.length > MAX_SITES) throw new Error(`allowed_sites may have at most ${String(MAX_SITES)} entries`)
  const out: string[] = []
  for (const raw of list) {
    const p = parseSite(raw)
    if (!p) throw new Error(`'${raw.slice(0, 80)}' is not a site: use a host (github.com), *.host for subdomains, and :port when it is not 80 or 443`)
    const text = `${p.wildcard ? '*.' : ''}${p.host}${p.port !== undefined ? `:${String(p.port)}` : ''}`
    if (!out.includes(text)) out.push(text)
  }
  return out
}

/** Whether the list lets `host:port` through (names only; whether the address is blocked is checked after resolving). */
export function siteAllowed(sites: readonly string[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  for (const raw of sites) {
    const p = parseSite(raw)
    if (!p) continue
    if (p.port !== undefined ? p.port !== port : port !== 80 && port !== 443) continue
    if (p.wildcard ? h.length > p.host.length + 1 && h.endsWith(`.${p.host}`) : h === p.host) return true
  }
  return false
}

function v4ToInt(ip: string): number | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let n = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined
    n = n * 256 + Number(part)
  }
  return n
}

/** The proxy also refuses loopback (its own host), which the guard's forwarding rules never see. */
export const PROXY_BLOCKED_RANGES = [...BLOCKED_RANGES, '127.0.0.0/8']

/** Whether an IPv4 address lies in a blocked range. Anything that is not an IPv4 address counts as blocked. */
export function isBlockedIp(ip: string, ranges: readonly string[] = PROXY_BLOCKED_RANGES): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  const n = v4ToInt(mapped?.[1] ?? ip)
  if (n === undefined) return true
  for (const range of ranges) {
    const [base, bits = '32'] = range.split('/')
    const b = v4ToInt(base!)
    if (b === undefined) continue
    const size = 2 ** (32 - Number(bits))
    if (Math.floor(n / size) === Math.floor(b / size)) return true
  }
  return false
}

export type Lookup = (host: string) => Promise<string[]>

export type Decision = { allowed: true; ip: string } | { allowed: false; reason: 'not_listed' | 'blocked_range' | 'no_address' }

/**
 * The proxy's whole decision for one request: the list must name the host, the name is resolved here (IPv4 only),
 * and if any address it resolves to is in a blocked range the request is refused (no DNS rebinding around the guard).
 * Allowed requests connect to the returned address, never to the name again.
 */
export async function decide(sites: readonly string[], host: string, port: number, lookup: Lookup): Promise<Decision> {
  if (!siteAllowed(sites, host, port)) return { allowed: false, reason: 'not_listed' }
  const h = host.toLowerCase().replace(/\.$/, '')
  const addresses = isIP(h) === 4 ? [h] : await lookup(h).catch(() => [] as string[])
  const v4 = addresses.filter((a) => isIP(a) === 4)
  if (v4.length === 0) return { allowed: false, reason: 'no_address' }
  if (addresses.some((a) => isBlockedIp(a))) return { allowed: false, reason: 'blocked_range' }
  return { allowed: true, ip: v4[0]! }
}
