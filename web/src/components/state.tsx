import {
  CheckIcon,
  LoaderCircleIcon,
  MoonIcon,
  SquareIcon,
  UnplugIcon,
  XIcon,
} from "lucide-react"
import { cn } from "cn"

import { type Sandbox, STATES } from "@/lib/api"

/** How a sandbox is, in a word. While its computer does not answer, nobody knows more than that. */
export const stateOf = (s: Sandbox) =>
  s.unreachable
    ? "Unreachable"
    : s.state === "running" && s.asleep
      ? "Asleep"
      : STATES[s.state]

export function State({ of: s }: { of: Sandbox }) {
  const lost = !!s.unreachable
  const busy = !lost && (s.state === "provisioning" || s.state === "deleting")
  const failed = !lost && s.state === "failed"
  const running = !lost && s.state === "running"
  const Icon = lost
    ? UnplugIcon
    : busy
      ? LoaderCircleIcon
      : failed
        ? XIcon
        : running
          ? s.asleep
            ? MoonIcon
            : CheckIcon
          : SquareIcon
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground",
        busy && "text-primary",
        running && !s.asleep && "text-ok",
        lost && "text-warn",
        failed && "text-destructive"
      )}
    >
      <Icon
        aria-hidden
        className={cn("size-3.5", busy && "motion-safe:animate-spin")}
      />
      {stateOf(s)}
    </span>
  )
}
