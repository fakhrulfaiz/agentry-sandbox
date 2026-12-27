/**
 * Agents such as Claude Code, downloaded once for a Docker machine and shared by its sandboxes: one volume, read-only in
 * every sandbox at {@link BRAINS_PATH}. They come from their makers at first use; we do not hand them out ourselves.
 */
import type Docker from 'dockerode'

export const BRAINS_PATH = '/opt/agentry/brains'
export const BRAINS_VOLUME = 'agentry-brains'

/** What can be shared: the npm package, and its program inside `node_modules`. */
const BRAINS: Readonly<Record<string, { npm: string; program: string; name: string }>> = {
  'claude-code': { npm: '@anthropic-ai/claude-code', program: '@anthropic-ai/claude-code-linux-*/claude', name: 'claude' },
}
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/

export const isBrain = (id: unknown, version: unknown): boolean => typeof id === 'string' && Object.hasOwn(BRAINS, id) && typeof version === 'string' && VERSION.test(version)

/** Where a brain's program is in a sandbox that has the volume. */
export const brainProgram = (id: string, version: string): string => `${BRAINS_PATH}/${id}/${version}/${BRAINS[id]!.name}`

/** Downloads beside, moves into place whole, and keeps the two newest versions, so that nobody fills the disk by asking for more. */
const SCRIPT = `set -e
at="/to/$1"; new="$at/.new"; mkdir -p "$at"
test -x "$at/$2/$5" && exit 0
rm -rf "$new"; mkdir -p "$new/out"
npm install --prefix "$new" --no-audit --no-fund --no-save --ignore-scripts --omit=dev --loglevel=error --cache /tmp/npm "$3@$2"
for found in "$new"/node_modules/$4; do mv "$found" "$new/out/$5"; break; done
chmod 755 "$new/out" "$new/out/$5"
mv "$new/out" "$at/$2"; rm -rf "$new"
ls -1t "$at" | tail -n +3 | while read -r old; do rm -rf "$at/$old"; done`

export interface BrainsDeps { client: Docker; image: string; volume?: string; ensure(image: string): Promise<void>; logs(raw: Buffer): string }

/** @returns puts one brain on the machine (asking again while it goes on waits for the same download), and answers with its path in a sandbox. */
export function createBrains({ client, image, volume = BRAINS_VOLUME, ensure, logs }: BrainsDeps): { prepare(id: string, version: string): Promise<string> } {
  const ready = new Set<string>()
  // One after another: they share a folder and the removal of older versions.
  let last: Promise<unknown> = Promise.resolve()

  async function download(id: string, version: string): Promise<void> {
    const brain = BRAINS[id]!
    await ensure(image)
    await client.createVolume({ Name: volume, Labels: { 'agentry.brains': 'true' } })
    const helper = await client.createContainer({
      Image: image,
      Entrypoint: ['/bin/bash', '-c', SCRIPT, 'brains'],
      Cmd: [id, version, brain.npm, brain.program, brain.name],
      User: 'root',
      Env: ['HOME=/tmp'],
      Labels: { 'agentry.helper': 'brains' },
      HostConfig: { Privileged: false, CapDrop: ['ALL'], CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'], Memory: 1024 * 1024 * 1024, PidsLimit: 256, Mounts: [{ Type: 'volume', Source: volume, Target: '/to' }] },
    })
    try {
      await helper.start()
      const done = (await helper.wait({ abortSignal: AbortSignal.timeout(10 * 60_000) })) as { StatusCode: number }
      if (done.StatusCode !== 0) throw new Error(`downloading ${brain.npm} failed: ${logs(await helper.logs({ stdout: true, stderr: true })).trim().slice(-300) || `exit ${String(done.StatusCode)}`}`)
    } finally {
      await helper.remove({ force: true }).catch(() => {})
    }
  }

  return {
    async prepare(id, version) {
      const key = `${id}@${version}`
      const mine = last.then(async () => {
        if (ready.has(key)) return
        await download(id, version)
        // Older versions may be gone now: they are looked at again when somebody asks.
        ready.clear()
        ready.add(key)
      })
      last = mine.catch(() => undefined)
      await mine
      return brainProgram(id, version)
    },
  }
}
