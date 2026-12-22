import { Problem } from "@/components/form"
import { ago, Mark, Table, useLive } from "@/components/parts"
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { NetworkLog } from "@/lib/api"

/** The sites a sandbox asked for, in a dialog. */
export function NetworkSites(props: {
  name: string
  ask: () => Promise<NetworkLog>
}) {
  const { found, problem } = useLive(props.ask)
  const seconds = (at: number | string | null) =>
    typeof at === "string" ? Date.parse(at) / 1000 : at
  const sites = [...(found?.data ?? [])].sort(
    (a, b) =>
      Number(a.allowed) - Number(b.allowed) ||
      (seconds(b.last_at) ?? 0) - (seconds(a.last_at) ?? 0)
  )
  return (
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Network log of {props.name}</DialogTitle>
        <DialogDescription>
          {found?.logged === false
            ? "Nothing is logged for this sandbox: its internet is off, or open to all sites."
            : "The sites it asked for. Blocked ones come first."}
        </DialogDescription>
      </DialogHeader>
      <Problem>{problem}</Problem>
      {found && (
        <div className="max-h-[60vh] overflow-auto">
          <Table
            heads={["Site", "Requests", "Last", "Result"]}
            empty="Nothing yet."
          >
            {sites.map((s) => (
              <tr key={`${s.host} ${s.allowed}`}>
                <td className="font-mono">{s.host}</td>
                <td>{s.count}</td>
                <td>{ago(seconds(s.last_at))}</td>
                <Mark good={s.allowed} bad={!s.allowed}>
                  {s.allowed ? "Allowed" : "Blocked"}
                </Mark>
              </tr>
            ))}
          </Table>
        </div>
      )}
    </DialogContent>
  )
}
