/** Agents shared by the sandboxes of a machine, with real Docker and a small package of our own in npm's place. */
import { randomBytes } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { brainProgram, createBrains, isBrain } from '../src/places/brains.ts'
import { docker, dockerAvailable } from './support/docker.ts'

const volume = `agentry-brains-test${randomBytes(4).toString('hex')}`
const IMAGE = `agentry-brains-npm:${randomBytes(4).toString('hex')}`
const base = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://x@localhost/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) }).defaultImage

/** The default image with an `npm` that makes the package instead of getting it, and counts. */
async function imageWithNpm(): Promise<void> {
  const d = docker()
  const c = await d.createContainer({ Image: base, User: 'root', Entrypoint: ['/bin/bash', '-c'], Cmd: [`cat > /usr/local/bin/npm <<'X'
#!/bin/bash
for a in "$@"; do case "$p" in --prefix) dir="$a";; esac; p="$a"; done
echo "$p" >> /to/asked
[[ "$p" == *@9.9.9 ]] && { echo "no such version" >&2; exit 1; }
mkdir -p "$dir/node_modules/@anthropic-ai/claude-code-linux-x64"
printf '#!/bin/sh\\necho %s\\n' "$p" > "$dir/node_modules/@anthropic-ai/claude-code-linux-x64/claude"
X
chmod +x /usr/local/bin/npm; ln -sf /usr/local/bin/npm /usr/bin/npm`] })
  await c.start()
  await c.wait()
  const [repo, tag] = IMAGE.split(':') as [string, string]
  await c.commit({ repo, tag })
  await c.remove({ force: true })
}

async function inSandbox(script: string): Promise<string> {
  const d = docker()
  const c = await d.createContainer({ Image: base, Entrypoint: ['/bin/bash', '-c'], Cmd: [script], Tty: true, HostConfig: { Mounts: [{ Type: 'volume', Source: volume, Target: '/opt/agentry/brains', ReadOnly: true }] } })
  try {
    await c.start()
    await c.wait()
    return (await c.logs({ stdout: true, stderr: true })).toString().replace(/\r/g, '').trim()
  } finally {
    await c.remove({ force: true })
  }
}

describe('which agents', () => {
  it('are known ones in a plain version', () => {
    expect(isBrain('claude-code', '2.1.332')).toBe(true)
    for (const [id, version] of [['codex', '1.0.0'], ['toString', '1.0.0'], ['claude-code', 'latest'], ['claude-code', '1.0.0; rm -rf /'], ['claude-code', undefined]]) expect(isBrain(id, version)).toBe(false)
  })
})

describe.skipIf(!dockerAvailable)('agents shared by sandboxes', () => {
  afterAll(async () => {
    await docker().getVolume(volume).remove().catch(() => {})
    await docker().getImage(IMAGE).remove({ force: true }).catch(() => {})
  })

  it('come once, stay read-only, keep two versions, and a failed one leaves the others', async () => {
    await imageWithNpm()
    const make = () => createBrains({ client: docker(), image: IMAGE, volume, ensure: async () => {}, logs: (raw) => raw.toString() })
    const brains = make()
    const [path] = await Promise.all([brains.prepare('claude-code', '1.0.0'), brains.prepare('claude-code', '1.0.0')])
    expect(path).toBe('/opt/agentry/brains/claude-code/1.0.0/claude')
    // Another start of the service finds it there.
    await make().prepare('claude-code', '1.0.0')
    expect(await inSandbox(`${path}; cat /opt/agentry/brains/asked | wc -l; touch /opt/agentry/brains/x 2>&1 | grep -o 'Read-only'`)).toBe('@anthropic-ai/claude-code@1.0.0\n1\nRead-only')
    await expect(brains.prepare('claude-code', '9.9.9')).rejects.toThrow('no such version')
    await brains.prepare('claude-code', '1.0.1')
    await brains.prepare('claude-code', '1.0.2')
    expect(await inSandbox('ls /opt/agentry/brains/claude-code')).toMatch(/^1\.0\.1\s+1\.0\.2$/)
    expect(await inSandbox(brainProgram('claude-code', '1.0.2'))).toBe('@anthropic-ai/claude-code@1.0.2')
  }, 120_000)
})
