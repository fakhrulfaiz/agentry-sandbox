/** Files out of a public image without Docker, against a small registry; and a machine that gets the runtime from it. */
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { afterEach, describe, expect, it } from 'vitest'
import { fileOfImage, hostedDshRuntime, imageLayers, parseImage } from '../src/backends/registry-files.ts'

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

async function layer(files: Record<string, string>): Promise<Buffer> {
  const p = pack()
  for (const [name, text] of Object.entries(files)) p.entry({ name }, text)
  p.finalize()
  const parts: Buffer[] = []
  for await (const c of p as AsyncIterable<Buffer>) parts.push(c)
  return gzipSync(Buffer.concat(parts))
}
const digest = (bytes: Buffer | string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

/** Asks for a token like ghcr.io does, and sends the blobs. `damaged` changes what arrives. */
async function registry(layers: Buffer[], damaged = false): Promise<string> {
  const manifest = JSON.stringify({ layers: layers.map((one) => ({ digest: digest(one) })) })
  const index = JSON.stringify({ manifests: [{ digest: digest('arm'), platform: { os: 'linux', architecture: 'arm64' } }, { digest: digest(manifest), platform: { os: 'linux', architecture: 'amd64' } }] })
  const server = createServer((req, res) => {
    const at = `http://${req.headers.host!}`
    if (req.url!.startsWith('/token')) return res.end(JSON.stringify({ token: new URL(req.url!, at).searchParams.get('scope') === 'repository:me/tool:pull' ? 'anybody' : 'wrong' }))
    if (req.headers.authorization !== 'Bearer anybody') return res.writeHead(401, { 'www-authenticate': `Bearer realm="${at}/token",service="here"` }).end()
    if (req.url === '/v2/me/tool/manifests/1') return res.end(index)
    if (req.url === `/v2/me/tool/manifests/${digest(manifest)}`) return res.end(manifest)
    const blob = layers.find((one) => req.url === `/v2/me/tool/blobs/${digest(one)}`)
    if (blob) return res.end(damaged ? Buffer.concat([blob, Buffer.from('x')]) : blob)
    res.writeHead(404).end()
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return `127.0.0.1:${String((server.address() as AddressInfo).port)}/me/tool`
}

describe('files of a public image without Docker', () => {
  it('reads names like Docker does', () => {
    expect(parseImage('ghcr.io/a/b:1')).toEqual({ registry: 'ghcr.io', name: 'a/b', ref: '1' })
    expect(parseImage('localhost:5000/b@sha256:ab')).toEqual({ registry: 'localhost:5000', name: 'b', ref: 'sha256:ab' })
    expect(parseImage('debian')).toEqual({ registry: 'registry-1.docker.io', name: 'library/debian', ref: 'latest' })
  })

  it('reads the file of the last layer that has it, for the right processor', async () => {
    const image = `${await registry([await layer({ envd: 'old' }), await layer({ './envd': 'new', other: 'x' })])}:1`
    expect((await fileOfImage(image, 'envd')).toString()).toBe('new')
    await expect(fileOfImage(image, 'nothing')).rejects.toThrow(/not found/u)
    await expect(imageLayers(image, 'riscv')).rejects.toThrow(/riscv/u)
  })

  it('refuses bytes that are not what the manifest names, and an image that is not there', async () => {
    const name = await registry([await layer({ envd: 'x' })], true)
    await expect(fileOfImage(`${name}:1`, 'envd')).rejects.toThrow(/damaged/u)
    await expect(fileOfImage(`${name}:2`, 'envd')).rejects.toThrow(/HTTP 404/u)
  })

  it('is off when chats are not wanted, and takes only a runtime of one layer', async () => {
    expect(await hostedDshRuntime('')).toBeNull()
    const two = await layer({ a: '1' })
    await expect((await hostedDshRuntime(`${await registry([two, two])}:1`))!.layer()).rejects.toThrow(/one layer/u)
  })
})
