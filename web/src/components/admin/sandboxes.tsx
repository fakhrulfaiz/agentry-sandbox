import { GlobeIcon, PlayIcon, SquareIcon, Trash2Icon } from "lucide-react"
import { useState } from "react"

import {
  Actions,
  ago,
  day,
  Mark,
  Named,
  Table,
  useConfirm,
  useLive,
  View,
} from "@/components/parts"
import { NetworkSites } from "@/components/network-log"
import { Button } from "@/components/ui/button"
import { Dialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { admin, type OwnedSandbox } from "@/lib/admin"
import { RunsInLabel } from "@/components/runs-in"
import { stateOf } from "@/components/state"
import { said, STATES } from "@/lib/api"

export function AllSandboxes() {
  const { found, problem, act, load } = useLive(admin.sandboxes)
  const [words, setWords] = useState("")
  const [state, setState] = useState("")
  const [log, setLog] = useState<OwnedSandbox>()
  const [confirm, question] = useConfirm()
  const wanted = words.trim().toLowerCase()
  const shown = (found ?? []).filter(
    (s) =>
      (!state || s.state === state) &&
      [s.name, s.owner, s.image, s.id].some((v) =>
        v.toLowerCase().includes(wanted)
      )
  )

  const remove = (s: OwnedSandbox) =>
    confirm({
      title: `Delete ${s.name}?`,
      about: `It belongs to ${s.owner}. Its files are deleted too. This cannot be undone.`,
      yes: "Delete",
      then: () =>
        void admin.removeSandbox(s.id).then(load, (e) =>
          // The machine it is on may be gone for good.
          confirm({
            title: `${s.name} could not be deleted`,
            about: `${said(e)} Forget it anyway? It leaves the list, but its container or files may stay on that machine.`,
            yes: "Forget it",
            then: () => void act(() => admin.removeSandbox(s.id, true)),
          })
        ),
    })

  return (
    <View
      title="All sandboxes"
      about="The sandboxes of every user. Stopping one keeps its files."
      problem={problem}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          className="w-72 max-w-full bg-card"
          placeholder="Name, user or image"
          aria-label="Filter"
          value={words}
          onChange={(e) => setWords(e.target.value)}
        />
        <NativeSelect
          className="bg-card"
          aria-label="State"
          value={state}
          onChange={(e) => setState(e.target.value)}
        >
          <NativeSelectOption value="">All states</NativeSelectOption>
          {Object.entries(STATES).map(([id, name]) => (
            <NativeSelectOption key={id} value={id}>
              {name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <span className="text-sm text-muted-foreground">
          {found && `${shown.length} of ${found.length}`}
        </span>
      </div>
      {found && (
        <Table
          heads={["Name", "User", "State", "Runs in", "Image", "Last used", ""]}
          empty={found.length ? "None fits the filter." : "No sandboxes yet."}
        >
          {shown.map((s) => (
            <tr key={s.id}>
              <Named name={s.name} id={s.id} />
              <td>{s.owner}</td>
              <Mark
                good={s.state === "running" && !s.unreachable && !s.asleep}
                bad={s.state === "failed" && !s.unreachable}
                note={
                  s.unreachable
                    ? `${s.unreachable.place} does not answer`
                    : (s.error ?? (s.keep_running ? "Kept running" : null))
                }
              >
                {stateOf(s)}
              </Mark>
              <td>
                <RunsInLabel of={s.runs_in} />
              </td>
              <td
                title={s.image}
                className="max-w-40 font-mono text-xs break-words"
              >
                {s.image.split("/").pop()}
              </td>
              <td className="whitespace-nowrap">
                {ago(s.last_used_at)}
                <div className="text-xs text-muted-foreground">
                  Made {day(s.created_at)}
                </div>
              </td>
              <Actions>
                {(s.state === "stopped" || s.state === "running") && (
                  <Button
                    title={s.state === "running" ? "Stop" : "Start"}
                    aria-label={s.state === "running" ? "Stop" : "Start"}
                    size="icon-sm"
                    variant="outline"
                    onClick={() =>
                      void act(() =>
                        admin.act(
                          s.id,
                          s.state === "running" ? "stop" : "start"
                        )
                      )
                    }
                  >
                    {s.state === "running" ? <SquareIcon /> : <PlayIcon />}
                  </Button>
                )}
                <Button
                  title="Network log"
                  aria-label="Network log"
                  size="icon-sm"
                  variant="ghost"
                  onClick={() => setLog(s)}
                >
                  <GlobeIcon />
                </Button>
                <Button
                  title="Delete"
                  aria-label="Delete"
                  size="icon-sm"
                  variant="ghost"
                  className="text-destructive"
                  onClick={() => remove(s)}
                >
                  <Trash2Icon />
                </Button>
              </Actions>
            </tr>
          ))}
        </Table>
      )}
      <Dialog open={!!log} onOpenChange={(open) => !open && setLog(undefined)}>
        {log && (
          <NetworkSites name={log.name} ask={() => admin.sites(log.id)} />
        )}
      </Dialog>
      {question}
    </View>
  )
}
