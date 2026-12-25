/**
 * Files out of an image straight from its registry, without Docker: for hosted places (E2B, Daytona), so a service with no
 * Docker can use them. Anonymous, so the image has to be public. What is read is checked against the digest that the
 * manifest names.
 */
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'

/** One layer: a gzipped tar. The token is the registry's own for anybody, not a secret. */
export interface Layer { url: string; token: string; sha256: string }

const INDEX = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']
const MANIFEST = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']

/** `ghcr.io/owner/name:tag` or `…@sha256:…`; a name without a registry is on Docker Hub. */
export function parseImage(image: string): { registry: string; name: string; ref: string } {
  const [path, digest] = image.split('@') as [string, string?]
  const at = path.lastIndexOf(':')
  const tagged = at > path.lastIndexOf('/')
  const parts = (tagged ? path.slice(0, at) : path).split('/')
  const hasHost = parts.length > 1 && /[.:]|^localhost$/u.test(parts[0]!)
  const registry = hasHost ? parts.shift()! : 'registry-1.docker.io'
  if (!hasHost && parts.length === 1) parts.unshift('library')
  return { registry, name: parts.join('/'), ref: digest ?? (tagged ? path.slice(at + 1) : 'latest') }
}

/** A token for anybody, from where the registry says it gives them. */
async function tokenFor(doFetch: typeof fetch, base: string, name: string): Promise<string> {
  const asked = await doFetch(`${base}/v2/`, { signal: AbortSignal.timeout(15_000) })
  const said = asked.headers.get('www-authenticate') ?? ''
  const part = (key: string) => new RegExp(`${key}="([^"]*)"`, 'u').exec(said)?.[1]
  const realm = part('realm')
  if (asked.ok || realm === undefined) return ''
  const res = await doFetch(`${realm}?${new URLSearchParams({ ...(part('service') ? { service: part('service')! } : {}), scope: `repository:${name}:pull` }).toString()}`, { signal: AbortSignal.timeout(15_000) })
  const body = (await res.json().catch(() => ({}))) as { token?: string; access_token?: string }
  return body.token ?? body.access_token ?? ''
}

/** The layers of a public image for one architecture, first to last. */
export async function imageLayers(image: string, arch = 'amd64', doFetch: typeof fetch = fetch): Promise<Layer[]> {
  const { registry, name, ref } = parseImage(image)
  const base = `${/^(?:localhost|127\.0\.0\.1)(?::|$)/u.test(registry) ? 'http' : 'https'}://${registry}`
  const token = await tokenFor(doFetch, base, name)
  const manifest = async (of: string) => {
    const res = await doFetch(`${base}/v2/${name}/manifests/${of}`, { headers: { accept: [...INDEX, ...MANIFEST].join(', '), ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`${image} cannot be downloaded (HTTP ${String(res.status)})`)
    return (await res.json()) as { manifests?: { digest: string; platform?: { architecture?: string; os?: string } }[]; layers?: { digest: string }[] }
  }
  let found = await manifest(ref)
  if (found.manifests) {
    const one = found.manifests.find((m) => m.platform?.os === 'linux' && m.platform.architecture === arch)
    if (!one) throw new Error(`${image} has no version for ${arch}`)
    found = await manifest(one.digest)
  }
  return (found.layers ?? []).map(({ digest }) => {
    if (!/^sha256:[0-9a-f]{64}$/u.test(digest)) throw new Error(`${image} names a layer without a sha256`)
    return { url: `${base}/v2/${name}/blobs/${digest}`, token, sha256: digest.slice('sha256:'.length) }
  })
}

/** The packed bytes of a layer. */
export async function layerBytes(layer: Layer, doFetch: typeof fetch = fetch): Promise<Buffer> {
  const res = await doFetch(layer.url, { headers: layer.token ? { authorization: `Bearer ${layer.token}` } : {}, signal: AbortSignal.timeout(10 * 60_000) })
  if (!res.ok) throw new Error(`a part of the image cannot be downloaded (HTTP ${String(res.status)})`)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== layer.sha256) throw new Error('a part of the image arrived damaged')
  return bytes
}

const kept = new Map<string, Promise<Buffer>>()

/** One file of a public image, such as `envd`; read once. */
export function fileOfImage(image: string, path: string, arch = 'amd64', doFetch: typeof fetch = fetch): Promise<Buffer> {
  const key = `${image}\0${path}\0${arch}`
  let p = kept.get(key)
  if (!p) {
    p = readFile(image, path, arch, doFetch)
    p.catch(() => kept.delete(key))
    kept.set(key, p)
  }
  return p
}

async function readFile(image: string, path: string, arch: string, doFetch: typeof fetch): Promise<Buffer> {
  // The last layer that has the file wins.
  for (const layer of (await imageLayers(image, arch, doFetch)).reverse()) {
    let found: Buffer | undefined
    const ex = extract()
    ex.on('entry', (header, entry, next) => {
      const parts: Buffer[] = []
      entry.on('data', (c: unknown) => parts.push(c as Buffer))
      entry.on('end', () => {
        if (header.type === 'file' && header.name.replace(/^\.?\//u, '') === path) found = Buffer.concat(parts)
        next()
      })
    })
    const done = new Promise<void>((resolve, reject) => { ex.on('finish', resolve); ex.on('error', reject) })
    ex.end(gunzipSync(await layerBytes(layer, doFetch)))
    await done
    if (found && found.length > 0) return found
  }
  throw new Error(`${path} not found in ${image}`)
}

/** The DSH runtime for a hosted place (all of them are amd64): its sandboxes fetch the layer themselves, or get it from here. Null when disabled. */
export async function hostedDshRuntime(image: string, doFetch: typeof fetch = fetch): Promise<{ arch: string; tar: () => Promise<Buffer>; layer: () => Promise<Layer> } | null> {
  if (!image) return null
  let one: Promise<Layer> | undefined
  const layer = () => (one ??= imageLayers(image, 'amd64', doFetch).then((all) => {
    if (all.length !== 1) throw new Error(`${image} should have one layer`)
    return all[0]!
  }))
  return { arch: 'amd64', layer, tar: async () => layerBytes(await layer(), doFetch) }
}
