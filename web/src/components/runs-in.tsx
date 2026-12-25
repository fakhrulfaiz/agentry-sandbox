// What a sandbox runs in: said and drawn the same way everywhere.
import {
  BoxIcon,
  CpuIcon,
  LaptopIcon,
  type LucideIcon,
  ShieldIcon,
} from "lucide-react"
import { cn } from "cn"

import type { RunsIn } from "@/lib/api"

export const WALLS: Record<
  RunsIn,
  {
    title: string
    /** Before choosing it. */
    about: string
    /** Of a sandbox that has it. */
    fact: string
    icon: LucideIcon
  }
> = {
  container: {
    title: "Container",
    about: "Shares the computer's Linux kernel. Starts fastest.",
    fact: "Shares the Linux kernel of the computer it runs on.",
    icon: BoxIcon,
  },
  gvisor: {
    title: "gVisor container",
    about: "A guard before the kernel. Some programs run slower.",
    fact: "gVisor stands between it and the computer's Linux kernel.",
    icon: ShieldIcon,
  },
  vm: {
    title: "Full VM",
    about: "Has its own Linux kernel. Uses more memory.",
    fact: "A computer of its own, with its own Linux kernel.",
    icon: CpuIcon,
  },
  host: {
    title: "This computer",
    about: "No isolation: it works on your computer as you.",
    fact: "Not isolated: its commands can do whatever you can.",
    icon: LaptopIcon,
  },
}

/** In a word, beside the name of a sandbox. Nothing when only its provider knows. */
export function RunsInLabel({
  of,
  plain = false,
}: {
  of: RunsIn | null
  /** Without its icon, where there is one already. */
  plain?: boolean
}) {
  if (!of) return null
  const { title, icon: Icon } = WALLS[of]
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 align-middle text-xs whitespace-nowrap text-muted-foreground",
        of === "vm" && "font-medium text-primary",
        of === "host" && "text-warn"
      )}
    >
      {!plain && <Icon aria-hidden className="size-3.5 shrink-0" />}
      {title}
    </span>
  )
}

/**
 * The computer is the outer box and its Linux kernel the bar at the bottom. The sandbox stands on that bar, or
 * brings a bar of its own.
 */
export function Drawing({ of }: { of: RunsIn }) {
  const line = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
  } as const
  const work = (y: number) => (
    <g className="text-muted-foreground" {...line} strokeLinecap="round">
      <path d={`M50 ${y}h12M50 ${y + 6}h20`} />
    </g>
  )
  return (
    <svg viewBox="0 0 120 72" aria-hidden className="h-18 w-30">
      <rect
        x="1"
        y="1"
        width="118"
        height="70"
        rx="6"
        className="text-edge"
        {...line}
      />
      <rect x="7" y="57" width="106" height="8" rx="2" className="fill-edge" />
      {of === "host" ? (
        work(28)
      ) : (
        <>
          <rect
            x="38"
            y={of === "vm" ? 9 : of === "gvisor" ? 12 : 17}
            width="44"
            height={of === "vm" ? 40 : 34}
            rx="4"
            className={cn("fill-card text-primary")}
            stroke="currentColor"
            strokeWidth="2"
          />
          {work(of === "vm" ? 18 : of === "gvisor" ? 24 : 29)}
          {of === "vm" && (
            <rect
              x="43"
              y="37"
              width="34"
              height="7"
              rx="2"
              className="fill-primary"
            />
          )}
          {of === "gvisor" && (
            <path
              d="M30 51.5h60"
              className="text-primary"
              {...line}
              strokeWidth="2.5"
              strokeDasharray="5 3"
            />
          )}
        </>
      )}
    </svg>
  )
}

export const DrawingKey = () => (
  <p
    aria-hidden
    className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
  >
    <span className="flex items-center gap-1.5">
      <span className="h-2 w-4 rounded-xs bg-edge" /> Your computer's kernel
    </span>
    <span className="flex items-center gap-1.5">
      <span className="h-2 w-4 rounded-xs bg-primary" /> The sandbox's own
      kernel
    </span>
    <span className="flex items-center gap-1.5">
      <span className="size-3 rounded-xs border-2 border-primary" /> The sandbox
    </span>
  </p>
)
