/**
 * Sandboxes that are whole virtual machines (`isolation: vm`), on a Docker host with KVM. The machine runs in a
 * container without rights of its own, so the network guard, stopping, freezing and limits work as for any sandbox.
 * It sees nothing of that container but two disks and a network card. What runs in there is `images/vm`.
 *
 * Its system disk starts from a read-only one made once for each image, kept in a volume. What the sandbox changes is in
 * its container's own layer, so it goes when the container goes, as without a machine. Its files are a disk in its volume.
 */
import { createHash } from 'node:crypto'
import type Docker from 'dockerode'
import type { SandboxConfig } from '../../config.ts'
import { envdArchive, treeArchive } from '../../backends/envd-binary.ts'
import { GUARD_IMAGE } from '../../backends/network-guard.ts'
import type { EnsureImage } from '../images.ts'

const TOOLS = '/opt/agentry/vm'
const DISK_LABEL = 'agentry.vm.disk'
const KVM = { PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rw' }
/** Disks of images kept when newer ones are made. */
const KEEP_DISKS = 3
/** What QEMU itself needs beside the memory of the machine. */
const OVERHEAD = 256 * 1024 * 1024
const LEAST_MEMORY = 512 * 1024 * 1024
const RECHECK_MS = 10 * 60_000

const statusOf = (e: unknown) => (e as { statusCode?: number }).statusCode

export function createVmParts(config: SandboxConfig, client: Docker, puller: Docker, ensureImage: EnsureImage) {
  let known: { able: boolean; at: number } | undefined
  let asking: Promise<boolean> | undefined

  /** Opens /dev/kvm from a small container: the daemon's machine may not be this one. */
  async function ask(): Promise<boolean> {
    if (((await client.version()) as { Arch?: string }).Arch !== 'amd64') return false
    await ensureImage(GUARD_IMAGE)
    const container = await client.createContainer({
      Image: GUARD_IMAGE,
      Entrypoint: ['/bin/sh', '-c', 'exec 3<>/dev/kvm'],
      Labels: { 'agentry.probe': 'true' },
      HostConfig: { NetworkMode: 'none', CapDrop: ['ALL'], Devices: [KVM] },
    })
    try {
      await container.start()
      return (await container.wait()).StatusCode === 0
    } catch (e) {
      // Docker's answer when the device does not exist there.
      if (/kvm|device/iu.test((e as Error).message)) return false
      throw e
    } finally {
      await container.remove({ force: true }).catch(() => {})
    }
  }

  /** Whether machines can run here. Asked once; a no is asked again after a while, since KVM can be turned on. */
  async function able(): Promise<boolean> {
    if (known && (known.able || Date.now() - known.at < RECHECK_MS)) return known.able
    asking ??= ask().then((yes) => { known = { able: yes, at: Date.now() }; return yes }).finally(() => { asking = undefined })
    return asking
  }

  const gone = (e: unknown) => { if (statusOf(e) !== 404) throw e }
  const making = new Map<string, Promise<void>>()

  /** Whether the disk exists. Docker makes a missing volume by itself, without our label: that one is empty. */
  async function hasDisk(name: string): Promise<boolean> {
    const volume = await client.getVolume(name).inspect().catch(gone)
    if (!volume) return false
    if (volume.Labels?.[DISK_LABEL]) return true
    await client.getVolume(name).remove().catch(gone)
    return false
  }

  /**
   * Makes the disk in a container of the image itself, so its files never leave that Docker. The container that makes
   * it has the disk's name and is there until the disk is ready: that is how another service on the same Docker, or this
   * one after a crash, can tell a ready disk from a half-made one.
   */
  async function makeDisk(image: string, name: string): Promise<void> {
    for (;;) {
      const maker = client.getContainer(name)
      const other = await maker.inspect().catch(gone)
      if (!other) {
        if (await hasDisk(name)) return
        if (await make(image, name)) return
      } else if (other.State.Running) await puller.getContainer(name).wait().catch(gone)
      else if (other.State.Status === 'created' && Date.now() - Date.parse(other.Created) < 120_000) await new Promise((r) => setTimeout(r, 500))
      else {
        await maker.remove({ force: true }).catch(gone)
        if (other.State.Status !== 'exited' || other.State.ExitCode !== 0) await client.getVolume(name).remove().catch(gone)
      }
    }
  }

  /** False: another one began at the same moment. */
  async function make(image: string, name: string): Promise<boolean> {
    let container
    try {
      container = await client.createContainer({
        name,
        Image: image,
        Entrypoint: [`${TOOLS}/busybox`, 'sh', `${TOOLS}/make-disk`],
        Cmd: [],
        User: 'root',
        WorkingDir: '/',
        Env: [`DISK=${String(config.vmDiskGb)}G`],
        Labels: { 'agentry.helper': 'vm-disk' },
        HostConfig: {
          CapDrop: ['ALL'],
          CapAdd: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN'],
          NetworkMode: 'none',
          PidsLimit: 64,
          Memory: 1024 * 1024 * 1024,
          Runtime: 'runc',
          Mounts: [{ Type: 'volume', Source: name, Target: '/opt/agentry/vm-disk', VolumeOptions: { NoCopy: true, Labels: { [DISK_LABEL]: name }, DriverConfig: { Name: 'local', Options: {} } } }],
        },
      })
    } catch (e) {
      if (statusOf(e) === 409) return false
      throw e
    }
    let ok = false
    try {
      const direct = puller.getContainer(container.id)
      await direct.putArchive(await envdArchive(client, config.envdImage, ensureImage), { path: '/' })
      await direct.putArchive(await treeArchive(client, config.vmImage, TOOLS, ensureImage), { path: '/opt/agentry' })
      await direct.start()
      const { StatusCode: code } = (await direct.wait()) as { StatusCode: number }
      if (code !== 0) throw new Error(`the disk for a virtual machine could not be made from ${image} (exit ${String(code)}): ${String(await container.logs({ stdout: true, stderr: true })).replace(/[^\x20-\x7e\n]/gu, '').trim().slice(-300)}`)
      ok = true
    } finally {
      await container.remove({ force: true }).catch(() => {})
      if (!ok) await client.getVolume(name).remove().catch(() => {})
    }
    await prune().catch(() => {})
    return true
  }

  /** Removes the disks of older images. Docker refuses for one that a sandbox still uses, running or not. */
  async function prune(): Promise<void> {
    const { Volumes: volumes } = await client.listVolumes({ filters: { label: [DISK_LABEL] } })
    const byAge = (volumes ?? []).map((v) => ({ name: v.Name, at: Date.parse((v as { CreatedAt?: string }).CreatedAt ?? '') || Date.now() })).sort((a, b) => b.at - a.at)
    for (const old of byAge.slice(KEEP_DISKS)) if (Date.now() - old.at > 3_600_000) await client.getVolume(old.name).remove().catch(() => {})
  }

  return {
    able,

    /** The volume with the system disk of `image`; `onMake` is told when it has to be made first, which takes half a minute. */
    async systemDisk(image: string, onMake: () => void): Promise<string> {
      const ids = await Promise.all([image, config.vmImage, config.envdImage].map(async (i) => { await ensureImage(i); return (await client.getImage(i).inspect()).Id }))
      const name = `agentry-vm-disk-${createHash('sha256').update([...ids, config.vmDiskGb].join('\n')).digest('hex').slice(0, 16)}`
      let p = making.get(name)
      if (!p) {
        if ((await hasDisk(name)) && !(await client.getContainer(name).inspect().catch(gone))) return name
        p = making.get(name) ?? makeDisk(image, name).finally(() => making.delete(name))
        making.set(name, p)
      }
      onMake()
      await p
      return name
    },

    /** What the container of a machine has in place of a sandbox's: no rights, no program of the image, only /dev/kvm. */
    container(m: { disk: string; files: string; workspace: string; cpus: number; memory: number }) {
      const memory = Math.max(m.memory, LEAST_MEMORY)
      return {
        Image: config.vmImage,
        Env: [`CPUS=${String(Math.max(1, Math.ceil(m.cpus)))}`, `MEMORY=${String(Math.floor(memory / 1024 / 1024))}`, `DISK=${String(config.vmDiskGb)}G`, `WORKSPACE=${m.workspace}`],
        HostConfig: {
          Privileged: false,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          PidsLimit: 256,
          NanoCpus: Math.round(m.cpus * 1e9),
          Memory: memory + OVERHEAD,
          Runtime: 'runc',
          Devices: [KVM],
          Mounts: [
            { Type: 'volume' as const, Source: m.disk, Target: '/base', ReadOnly: true },
            { Type: 'volume' as const, Source: m.files, Target: '/files', VolumeOptions: { NoCopy: true, Labels: {}, DriverConfig: { Name: 'local', Options: {} } } },
          ],
        },
      }
    },
  }
}
