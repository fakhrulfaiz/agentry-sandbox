import { Trash2Icon } from "lucide-react"
import { useState } from "react"

import { Field, Problem } from "@/components/form"
import {
  Actions,
  day,
  Mark,
  Named,
  Table,
  useConfirm,
  useLive,
  View,
} from "@/components/parts"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { admin, type OwnedSnapshot } from "@/lib/admin"
import { api, said, type Snapshot, snapshotUrl } from "@/lib/api"

const MB = 1024 * 1024
const size = (bytes: number | null) =>
  bytes === null
    ? ""
    : bytes < MB
      ? `${Math.max(1, Math.round(bytes / 1024))} KB`
      : bytes < 1024 * MB
        ? `${(bytes / MB).toFixed(1)} MB`
        : `${(bytes / 1024 / MB).toFixed(2)} GB`
const STATES = { saving: "Being saved", ready: "Ready", failed: "Failed" }
const LEVELS: Record<string, string> = {
  workspace: "Files",
  disk: "Whole disk",
  memory: "Disk and memory",
}

/** Puts a snapshot back into one of the person's sandboxes. */
function Restore(props: { snapshot: Snapshot; onDone: () => void }) {
  const { found, problem } = useLive(api.list)
  const [chosen, setChosen] = useState(props.snapshot.sandbox_id ?? "")
  const [doing, setDoing] = useState(false)
  const [failed, setFailed] = useState("")
  const into = found?.find((s) => s.id === chosen) ?? found?.[0]
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Restore {props.snapshot.name}</DialogTitle>
        <DialogDescription>
          Saved {day(props.snapshot.created_at)}
          {props.snapshot.size_bytes !== null &&
            `, ${size(props.snapshot.size_bytes)}`}
          .
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {found && !into && (
          <p>You have no sandbox to restore it into. Make one first.</p>
        )}
        {into && (
          <>
            <Field label="Restore into">
              {(id) => (
                <NativeSelect
                  id={id}
                  className="w-full"
                  value={into.id}
                  onChange={(e) => setChosen(e.target.value)}
                >
                  {found?.map((s) => (
                    <NativeSelectOption key={s.id} value={s.id}>
                      {s.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
            <p className="rounded-lg bg-warn-wash p-3 text-warn">
              The files in {into.name} are replaced by those of the snapshot.
              This cannot be undone.
            </p>
          </>
        )}
        <Problem>{failed || problem}</Problem>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={props.onDone}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={!into || doing}
          onClick={() => {
            setDoing(true)
            setFailed("")
            api
              .restore(into!.id, props.snapshot.id)
              .then(props.onDone, (e) => setFailed(said(e)))
              .finally(() => setDoing(false))
          }}
        >
          {doing ? "Restoring…" : "Restore"}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

/** The person's own snapshots, or with `all` those of every user. */
export function Snapshots({ all = false }: { all?: boolean }) {
  const { found, problem, act } = useLive<(Snapshot | OwnedSnapshot)[]>(
    all ? admin.snapshots : api.snapshots
  )
  const [restoring, setRestoring] = useState<Snapshot>()
  const [confirm, question] = useConfirm()
  return (
    <View
      title={all ? "All snapshots" : "Snapshots"}
      about={
        all
          ? "The saved copies of every user's sandboxes."
          : "Saved copies of your sandboxes. Make one with Snapshot on a sandbox. It stays when its sandbox is deleted, and goes by itself when it expires."
      }
      problem={problem}
    >
      {found && (
        <Table
          heads={[
            "Name",
            ...(all ? ["User"] : []),
            "Holds",
            "State",
            "Size",
            "Kept on",
            "Created",
            "",
          ]}
          empty="No snapshots yet."
        >
          {found.map((s) => (
            <tr key={s.id}>
              <Named name={s.name} id={s.id} />
              {"owner" in s && <td>{s.owner}</td>}
              <td>{LEVELS[s.level] ?? s.level}</td>
              <Mark
                good={s.state === "ready"}
                bad={s.state === "failed"}
                note={s.error}
              >
                {STATES[s.state] ?? s.state}
              </Mark>
              <td className="whitespace-nowrap">{size(s.size_bytes)}</td>
              <td>{s.place === "service" ? "This service" : s.place}</td>
              <td className="whitespace-nowrap">{day(s.created_at)}</td>
              <Actions>
                {!all && s.state === "ready" && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setRestoring(s)}
                  >
                    Restore
                  </Button>
                )}
                {!all && s.state === "ready" && s.place === "service" && (
                  <a
                    className="rounded-lg px-2.5 py-1 text-[0.8rem] font-medium hover:bg-muted"
                    href={snapshotUrl(s.id)}
                    download
                  >
                    Download
                  </a>
                )}
                <Button
                  title="Delete"
                  aria-label="Delete"
                  size="icon-sm"
                  variant="ghost"
                  className="text-destructive"
                  onClick={() =>
                    confirm({
                      title: `Delete the snapshot ${s.name}?`,
                      about: `${"owner" in s ? `It belongs to ${s.owner}. ` : ""}It cannot be restored afterwards.`,
                      yes: "Delete",
                      then: () =>
                        void act(() =>
                          (all ? admin : api).removeSnapshot(s.id)
                        ),
                    })
                  }
                >
                  <Trash2Icon />
                </Button>
              </Actions>
            </tr>
          ))}
        </Table>
      )}
      <Dialog
        open={!!restoring}
        onOpenChange={(open) => !open && setRestoring(undefined)}
      >
        {restoring && (
          <Restore
            snapshot={restoring}
            onDone={() => setRestoring(undefined)}
          />
        )}
      </Dialog>
      {question}
    </View>
  )
}
