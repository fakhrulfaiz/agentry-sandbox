import { Problem } from "@/components/form"
import { ago, Mark, Table, useLive } from "@/components/parts"
import {
  DialogBody,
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
    <DialogContent className={found?.logged ? "sm:max-w-2xl" : undefined}>
      <DialogHeader className={found?.logged === false ? "pb-6" : undefined}>
        <DialogTitle>Network log of {props.name}</DialogTitle>
        <DialogDescription>
          {found?.logged === false
            ? "Nothing is logged for this sandbox. Only one that may use certain sites keeps a log; this one may use all sites, or none."
            : "The sites it asked for. Blocked ones come first."}
        </DialogDescription>
      </DialogHeader>
      {(problem || found?.logged) && (
        <DialogBody>
          <Problem>{problem}</Problem>
          {found?.logged && (
            <Table
              heads={["Site", "Requests", "Last", "Result"]}
              empty="It has not asked for a site yet."
            >
              {sites.map((s) => (
                <tr key={`${s.host} ${s.allowed}`}>
                  <td className="font-mono break-all">{s.host}</td>
                  <td className="tabular-nums">{s.count}</td>
                  <td className="whitespace-nowrap">
                    {ago(seconds(s.last_at))}
                  </td>
                  <Mark good={s.allowed} bad={!s.allowed}>
                    {s.allowed ? "Allowed" : "Blocked"}
                  </Mark>
                </tr>
              ))}
            </Table>
          )}
        </DialogBody>
      )}
    </DialogContent>
  )
}
