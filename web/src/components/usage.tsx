import { Used, useLive, View } from "@/components/parts"
import { api } from "@/lib/api"

export function Usage() {
  const { found, problem } = useLive(api.usage)
  return (
    <View
      title="Usage"
      about="What you use now, and how much you may use. An admin sets the limits."
      problem={problem}
    >
      {found && (
        <div className="grid gap-3 rounded-xl border bg-card p-4">
          <Used
            label="Running now"
            n={found.running.used}
            max={found.running.max}
          />
          <Used
            label="Sandboxes"
            n={found.sandboxes.used}
            max={found.sandboxes.max}
          />
          <Used
            label="Made in the last hour"
            n={found.creates_last_hour.used}
            max={found.creates_last_hour.max}
          />
          <p className="text-sm text-muted-foreground">
            One sandbox can have at most {found.max_cpus} CPUs and{" "}
            {found.max_memory_mb} MB of memory.
          </p>
        </div>
      )}
    </View>
  )
}
