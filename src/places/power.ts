/**
 * A place on a rented machine that is turned on when somebody needs a sandbox there, and off when none has run for a
 * while. It wraps the driver that works on the machine once it is on.
 *
 * Only what somebody asked for turns it on: create, start, delete and snapshots. Lists, pictures and probes never do.
 * It never creates or deletes a machine.
 */
import type { GpuInfo } from '../store/types.ts'
import { TransientPlaceError, type Availability, type Driver, type Handle } from './driver.ts'

export type MachineState = 'on' | 'off' | 'starting' | 'stopping'

export interface Power {
  look(): Promise<{ state: MachineState; address?: string }>
  start(): Promise<void>
  stop(): Promise<void>
}

export interface PowerOptions {
  /** The driver for the machine at an address. It changes with each start. */
  at(address: string): Driver
  stopAfterMs: number
  /** The admin's connection test: turns the machine on to look at it. */
  wakeOnProbe?: boolean
  pollMs?: number
  now?: () => number
}

const BOOT_TIMEOUT_MS = 6 * 60_000
/** How long an answer of the provider is believed. */
const FRESH_MS = 15_000
const WAKES = ['create', 'start', 'destroy', 'snapshot', 'restoreSnapshot', 'createFromSnapshot', 'deleteSnapshot'] as const
const NEEDS_IT_ON = ['discoverGpus', 'dshRuntime', 'prepareBrain', 'commitCache', 'pause', 'resume', 'claim', 'envdEndpoint', 'portConnect', 'listManaged', 'collectNetworkLog', 'maintain', 'releaseOwner'] as const
type Call = (...args: unknown[]) => Promise<unknown>

export function createPoweredDriver(power: Power, opts: PowerOptions): Driver {
  const pollMs = opts.pollMs ?? 3_000
  const now = opts.now ?? Date.now
  /** Tells what the driver can do before the machine has an address; never used to connect. */
  const shape = opts.at('machine.invalid')
  let current: { address: string; driver: Driver } | undefined
  let looked: { at: number; answer: ReturnType<Power['look']> } | undefined
  let lastGood: (Availability & { ok: true; gpus?: GpuInfo[] }) | undefined
  let busy = 0
  let idleSince: number | undefined
  /** Turning off and turning on never overlap. */
  let turn: Promise<unknown> = Promise.resolve()

  function look(fresh = false): ReturnType<Power['look']> {
    if (!fresh && looked && now() - looked.at < FRESH_MS) return looked.answer
    const mine = { at: now(), answer: power.look() }
    looked = mine
    mine.answer.catch(() => { if (looked === mine) looked = undefined })
    return mine.answer
  }

  async function at(address: string): Promise<Driver> {
    if (current?.address === address) return current.driver
    const old = current
    current = { address, driver: opts.at(address) }
    await old?.driver.close?.().catch(() => {})
    return current.driver
  }

  async function on(): Promise<Driver> {
    const m = await look()
    if (m.state !== 'on' || !m.address) throw new TransientPlaceError('the machine is asleep; it starts when a sandbox on it is started')
    return at(m.address)
  }

  async function turnOn(tell?: () => void): Promise<Driver> {
    const until = now() + BOOT_TIMEOUT_MS
    let why = ''
    let told = false
    for (;;) {
      const m = await look(true)
      if (m.state === 'on' && m.address) {
        const driver = await at(m.address)
        const r = await driver.probe()
        if (r.ok) return driver
        if (r.hostKeyChanged) return driver // its own error says so
        why = r.reason
      } else {
        why = `it is still ${m.state}`
        if (m.state === 'off') await power.start()
      }
      if (!told) tell?.()
      told = true
      if (now() > until) throw new TransientPlaceError(`the machine did not get ready within 6 minutes: ${why}`)
      await new Promise((r) => setTimeout(r, pollMs))
    }
  }
  /** Callers at the same time share one start. */
  let waking: Promise<Driver> | undefined
  function wake(tell?: () => void): Promise<Driver> {
    waking ??= turn.catch(() => {}).then(() => turnOn(tell)).finally(() => { waking = undefined })
    return waking
  }

  const driver: Driver = {
    ...shape,
    async probe() {
      if (opts.wakeOnProbe) return (await wake()).probe()
      const m = await look()
      if (m.state !== 'on' || !m.address) return { version: 'asleep', ...lastGood, ok: true, asleep: true }
      const r = await (await at(m.address)).probe()
      if (r.ok) lastGood = r
      // Between "on" and the first answer of a machine that boots.
      else if (waking) return { version: 'asleep', ...lastGood, ok: true, asleep: true }
      return r
    },
    observedHostKey: () => current?.driver.observedHostKey?.(),
    async status(handle: Handle) {
      return (await look()).state === 'on' ? (await on()).status(handle) : 'stopped'
    },
    async stop(handle: Handle) {
      if ((await look()).state === 'on') await (await on()).stop(handle)
    },
    describeImage: async (image) => (await on().catch(() => undefined))?.describeImage?.(image),
    currentImageId: async (image) => (await on().catch(() => undefined))?.currentImageId?.(image),
    async rest(active) {
      if (active || busy > 0) return void (idleSince = undefined)
      idleSince ??= now()
      if (now() - idleSince < opts.stopAfterMs) return
      idleSince = undefined
      const off = turn.catch(() => {}).then(async () => {
        if (busy > 0 || (await look(true)).state !== 'on' || busy > 0) return
        await power.stop()
        looked = undefined
      })
      turn = off
      await off
    },
    async close() {
      await current?.driver.close?.()
      await shape.close?.()
    },
  }
  const set = driver as unknown as Record<string, Call>
  const of = (d: Driver, name: string) => (d as unknown as Record<string, Call>)[name]!
  for (const name of NEEDS_IT_ON) if (shape[name]) set[name] = async (...args) => of(await on(), name)(...args)
  for (const name of WAKES) {
    if (!shape[name]) continue
    set[name] = async (...args) => {
      busy++
      try {
        const ctx = args.find((a): a is { progress?: (p: { stage: 'starting_machine' }) => void } => typeof a === 'object' && a !== null && 'gpuIds' in a)
        return await of(await wake(() => ctx?.progress?.({ stage: 'starting_machine' })), name)(...args)
      } finally {
        busy--
      }
    }
  }
  return driver
}
