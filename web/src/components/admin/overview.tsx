import { Used, useLive, View } from "@/components/parts"
import { admin } from "@/lib/admin"

export function Overview() {
  const { found, problem } = useLive(async () => ({
    ...(await admin.overview()),
    limits: (await admin.limits()).limits,
  }))
  const image = found?.backend.default_image
  const runtimes = Object.entries(image?.runtimes ?? {})
    .map(([name, version]) => `${name} ${version}`)
    .join(", ")
  const each = found?.config.default_resources
  return (
    <View
      title="Overview"
      about="What the service is running now, for all users."
      problem={problem}
    >
      {found && (
        <>
          <dl className="grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-2">
            {(
              [
                ["Running", found.counts.running],
                ["Stopped", found.counts.stopped],
                ["Being made", found.counts.provisioning],
                ["Failed", found.counts.failed],
                ["All sandboxes", found.counts.total],
                ["Users", found.counts.owners],
              ] as const
            ).map(([label, n]) => (
              <div
                key={label}
                className="flex flex-col-reverse rounded-xl border bg-card px-4 py-3"
              >
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-2xl font-semibold tabular-nums">{n}</dd>
              </div>
            ))}
          </dl>
          <div className="grid gap-3 rounded-xl border bg-card p-4">
            <Used
              label="Running now"
              n={found.counts.running}
              max={found.limits.maxRunningTotal}
            />
            <Used
              label="Sandboxes on the service"
              n={found.counts.total}
              max={found.limits.maxTotal}
            />
          </div>
          <dl className="grid grid-cols-[repeat(auto-fit,minmax(15rem,1fr))] gap-4 rounded-xl border bg-card p-4 text-sm [&_dt]:text-xs [&_dt]:text-muted-foreground">
            {[
              [
                "Default place",
                found.backend.available
                  ? `${found.backend.kind} ${found.backend.version ?? ""}`
                  : `${found.backend.kind}: ${found.backend.reason ?? "unavailable"}`,
              ],
              [
                "Standard image",
                `${image?.name ?? ""}${runtimes ? ` (${runtimes})` : ""}`,
              ],
              [
                "Each sandbox gets",
                `${each?.cpus} CPUs, ${each?.memory_mb} MB, ${each?.pids} processes`,
              ],
              [
                "Idle sandboxes stop after",
                `${found.config.idle_stop_minutes} minutes`,
              ],
              [
                "Network guard",
                found.config.egress
                  ? "On: internet only, no private networks"
                  : "Off (debugging only)",
              ],
              [
                "Container runtime",
                found.config.runtime === "runsc" ? "gVisor (runsc)" : "runc",
              ],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className="break-words">{value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </View>
  )
}
