import { PlusIcon, SquareIcon, Trash2Icon } from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { Problem } from "@/components/form"
import { useConfirm, useLive, View } from "@/components/parts"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { WindowLive } from "@/components/window-live"
import { api, said, type SharedWindow } from "@/lib/api"
import { cn } from "cn"

/** The code for one computer. A new one each time it opens, because a code works once and for 10 minutes. */
function Connect() {
  const [code, setCode] = useState("")
  const [problem, setProblem] = useState("")
  const asked = useRef(false)
  useEffect(() => {
    if (asked.current) return
    asked.current = true
    api.computerCode().then(
      (made) => setCode(made.code),
      (e) => setProblem(said(e))
    )
  }, [])
  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Connect a computer</DialogTitle>
        <DialogDescription>
          Open Agentry Link on that computer and fill in both.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <dl className="grid gap-3 text-sm [&_dt]:text-xs [&_dt]:text-muted-foreground">
          <div>
            <dt>Address</dt>
            <dd className="font-mono break-all select-all">
              {location.origin}
            </dd>
          </div>
          <div>
            <dt>Code, for 10 minutes</dt>
            <dd className="font-mono text-2xl font-semibold tracking-widest select-all">
              {code ? `${code.slice(0, 4)}-${code.slice(4)}` : "…"}
            </dd>
          </div>
        </dl>
        <Problem>{problem}</Problem>
      </DialogBody>
    </DialogContent>
  )
}

/** The person's own computers, and the windows they share from each. */
export function Computers() {
  const { found, problem, act } = useLive(api.computers, 2_000)
  const [connecting, setConnecting] = useState<number>()
  const [open, setOpen] = useState<{
    computer: string
    window: SharedWindow
    take?: boolean
  }>()
  const [confirm, dialog] = useConfirm()

  // It is there: the code has done its work.
  const done = connecting !== undefined && (found?.length ?? 0) > connecting
  if (done) setConnecting(undefined)

  if (open) {
    const its = found?.find((c) => c.id === open.computer)
    const now = its?.windows.find((w) => w.id === open.window.id)
    const { parent } = open.window
    return (
      <WindowLive
        key={open.window.id}
        computer={open.computer}
        window={now ?? open.window}
        control={its?.control}
        take={open.take === true}
        dialogs={its?.windows.filter((w) => w.parent === open.window.id) ?? []}
        opener={its?.windows.find((w) => w.id === parent)}
        onOpen={(window, take) =>
          setOpen({ computer: open.computer, window, take })
        }
        onBack={() => setOpen(undefined)}
      />
    )
  }
  return (
    <View
      title="Computers"
      about="Windows of your own computers, live. You choose them on that computer, in the app Agentry Link. An agent with an access key can use them too."
      problem={problem}
    >
      <Button
        size="sm"
        className="justify-self-start"
        onClick={() => setConnecting(found?.length ?? 0)}
      >
        <PlusIcon /> Connect a computer
      </Button>
      {found?.length === 0 && (
        <p className="text-sm text-muted-foreground">No computers yet.</p>
      )}
      {found?.map((c) => (
        <section
          key={c.id}
          aria-label={c.name}
          className="overflow-hidden rounded-xl border bg-card"
        >
          <header className="flex items-center gap-2 px-3 py-2">
            <h3 className="min-w-0 flex-1 truncate text-sm font-medium">
              {c.name}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {c.connected ? "Connected" : "Not connected"}
              </span>
            </h3>
            {c.windows.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void act(() => api.stopComputer(c.id))}
              >
                <SquareIcon /> Stop sharing
              </Button>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Remove ${c.name}`}
              onClick={() =>
                confirm({
                  title: `Remove ${c.name}?`,
                  about: "To connect it again you need a new code.",
                  yes: "Remove",
                  then: () => void act(() => api.removeComputer(c.id)),
                })
              }
            >
              <Trash2Icon />
            </Button>
          </header>
          {c.connected && c.windows.length === 0 && (
            <p className="border-t px-3 py-3 text-sm text-muted-foreground">
              No window is shared. Tick one in Agentry Link on that computer.
            </p>
          )}
          <ul>
            {c.windows.map((w) => (
              <li key={w.id} className="border-t">
                <button
                  onClick={() => setOpen({ computer: c.id, window: w })}
                  className={cn(
                    "flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
                    w.parent && "pl-8"
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{w.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {w.minimized ? "Minimized" : w.app.replace(/\.exe$/i, "")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <Dialog
        open={connecting !== undefined}
        onOpenChange={(on) => !on && setConnecting(undefined)}
      >
        {connecting !== undefined && <Connect />}
      </Dialog>
      {dialog}
    </View>
  )
}
