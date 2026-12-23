/** Reading a template's network and isolation settings, including the older boolean `network`. */
import type { Isolation, NetworkMode, TemplateSpec } from '../store/types.ts'

/** `true` and absent are `open`, `false` is `off`; the three words stand for themselves. */
export function networkModeOf(spec: Pick<TemplateSpec, 'network'>): NetworkMode {
  const n = spec.network
  if (n === 'sites' || n === 'off' || n === 'open') return n
  return n === false ? 'off' : 'open'
}

/** The container runtime a template asks for; `fallback` (the service's default) when it does not say. */
export function runtimeFor(spec: Pick<TemplateSpec, 'isolation'>, fallback: 'runc' | 'runsc'): 'runc' | 'runsc' {
  const i: Isolation | undefined = spec.isolation
  return i === 'strong' ? 'runsc' : i === 'standard' || i === 'vm' ? 'runc' : fallback
}

/** The message for a strong create on a place without gVisor. */
export const NO_RUNSC_MESSAGE = "This place can't run strong isolation: gVisor (runsc) is not installed on it"

/** The same for a full virtual machine. */
export const NO_KVM_MESSAGE = "This place can't run full virtual machines: it needs an x86-64 machine with KVM (/dev/kvm)"
