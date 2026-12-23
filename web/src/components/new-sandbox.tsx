import { MonitorIcon, SquareTerminalIcon, type LucideIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { cn } from "cn"

import { Field, Problem } from "@/components/form"
import { Drawing, DrawingKey, WALLS } from "@/components/runs-in"
import { Button } from "@/components/ui/button"
import {
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import {
  api,
  DESKTOP_IMAGE,
  type Isolation,
  type NewSandbox,
  type Place,
  type RunsIn,
  said,
} from "@/lib/api"

type What = "commands" | "desktop"
const HERE = "this-computer"

const CONTENTS: { id: What; title: string; about: string; icon: LucideIcon }[] =
  [
    {
      id: "commands",
      title: "Commands and files",
      about: "A terminal with Python, Node and Git.",
      icon: SquareTerminalIcon,
    },
    {
      id: "desktop",
      title: "Desktop",
      about: "Also a screen with a browser. Downloads 1 GB once.",
      icon: MonitorIcon,
    },
  ]

/** One way to run it. `isolation` is what to ask for; left out, the place does what it always does. */
interface Way {
  id: string
  runsIn: RunsIn | null
  isolation?: Isolation
  /** Why it cannot be chosen now. */
  not?: string
}

function waysOf(place: Place | undefined, here: boolean, what: What): Way[] {
  const ways: Way[] = []
  if (place) {
    const { isolation, runs_in } = place.capabilities
    ways.push({ id: "usual", runsIn: runs_in })
    if (isolation.includes("strong") && runs_in !== "gvisor")
      ways.push({ id: "strong", runsIn: "gvisor", isolation: "strong" })
    if (isolation.includes("vm"))
      ways.push({ id: "vm", runsIn: "vm", isolation: "vm" })
    else if (place.available && /^docker(-ssh)?$/.test(place.kind))
      ways.push({
        id: "vm",
        runsIn: "vm",
        not: "Not possible here: it needs KVM on that computer.",
      })
  }
  if (here)
    ways.push({
      id: "here",
      runsIn: "host",
      ...(what === "desktop" ? { not: "Has no desktop." } : {}),
    })
  return ways
}

/** Cards to choose one of. The radio itself is only for the keyboard and screen readers. */
const card = (on: boolean, off = false) =>
  cn(
    "relative rounded-lg border bg-card p-3 has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
    off
      ? "cursor-not-allowed bg-transparent text-muted-foreground"
      : "cursor-pointer hover:border-edge",
    on && "border-strong bg-accent ring-1 ring-strong hover:border-strong"
  )

export function NewSandboxForm(props: {
  /** Of the sandboxes there are, to suggest another. */
  names: string[]
  onCreate: (body: NewSandbox) => void
}) {
  const [places, setPlaces] = useState<Place[]>()
  const [what, setWhat] = useState<What>("commands")
  const [name, setName] = useState("")
  const [place, setPlace] = useState("")
  const [way, setWay] = useState("usual")
  const [online, setOnline] = useState(true)
  const [folder, setFolder] = useState("")
  const [problem, setProblem] = useState("")
  useEffect(() => {
    api.places().then(setPlaces, (e) => setProblem(said(e)))
  }, [])

  const here = places?.find((p) => p.kind === HERE)
  const others = places?.filter((p) => p.kind !== HERE) ?? []
  const there =
    others.find((p) => p.id === place) ??
    others.find((p) => p.default) ??
    others[0]

  // Another place, or a desktop, may not allow what was picked before.
  const ways = waysOf(there, !!here, what)
  const picked =
    ways.find((w) => w.id === way && !w.not) ?? ways.find((w) => !w.not)
  const onHost = picked?.id === "here"
  const chosen = onHost ? here : there

  const base = what === "desktop" ? "desktop" : "sandbox"
  let suggested = base
  for (let n = 2; props.names.includes(suggested); n++)
    suggested = `${base}-${n}`

  const create = () => {
    if (!chosen) return
    const common = { name: name.trim() || suggested, place: chosen.id }
    if (onHost)
      props.onCreate({
        ...common,
        ...(folder.trim() ? { workspace_path: folder.trim() } : {}),
      })
    else
      props.onCreate({
        ...common,
        template: {
          network: online ? "open" : "off",
          ...(picked?.isolation ? { isolation: picked.isolation } : {}),
          ...(what === "desktop"
            ? { image: DESKTOP_IMAGE, env: { DISPLAY: ":99" } }
            : {}),
        },
      })
  }

  return (
    <DialogContent className="sm:max-w-2xl">
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault()
          create()
        }}
      >
        <DialogHeader>
          <DialogTitle>New sandbox</DialogTitle>
          <DialogDescription>
            A separate place where an agent, or you, can run commands.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-6">
          <fieldset className="grid gap-2">
            <legend className="mb-2 font-medium">What is in it</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {CONTENTS.map((c) => (
                <label
                  key={c.id}
                  className={cn(card(what === c.id), "flex gap-3")}
                >
                  <input
                    type="radio"
                    name="what"
                    className="sr-only"
                    checked={what === c.id}
                    onChange={() => setWhat(c.id)}
                  />
                  <c.icon className="mt-0.5 size-4 shrink-0" />
                  <span className="grid content-start gap-0.5">
                    <span className="font-medium">{c.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {c.about}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="grid gap-3">
            <legend className="mb-2 font-medium">What it runs in</legend>
            {others.length > 1 && (
              <Field label="Place">
                {(id) => (
                  <NativeSelect
                    id={id}
                    className="w-full sm:w-72"
                    disabled={onHost}
                    value={there?.id}
                    onChange={(e) => setPlace(e.target.value)}
                  >
                    {others.map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {p.available ? p.name : `${p.name} (not available)`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            )}
            <div className="grid gap-2 sm:auto-cols-fr sm:grid-flow-col">
              {ways.map((w) => {
                const wall = w.runsIn && WALLS[w.runsIn]
                return (
                  <label
                    key={w.id}
                    className={cn(
                      card(w === picked, !!w.not),
                      "flex items-center gap-3 sm:flex-col sm:items-start"
                    )}
                  >
                    <input
                      type="radio"
                      name="way"
                      className="sr-only"
                      disabled={!!w.not}
                      checked={w === picked}
                      onChange={() => setWay(w.id)}
                    />
                    {w.runsIn && (
                      <span className={cn("shrink-0", w.not && "opacity-50")}>
                        <Drawing of={w.runsIn} />
                      </span>
                    )}
                    <span className="grid content-start gap-0.5">
                      <span className="font-medium">
                        {wall ? wall.title : there?.name}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {w.not ??
                          (wall ? wall.about : "What this provider uses.")}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
            {ways.some((w) => w.runsIn) && <DrawingKey />}
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              {(id) => (
                <Input
                  id={id}
                  maxLength={200}
                  placeholder={suggested}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
            {onHost ? (
              <Field
                label="Folder (optional)"
                note="A folder of yours, which is never deleted. Empty: a new one, deleted with the sandbox."
              >
                {(id) => (
                  <Input
                    id={id}
                    className="font-mono"
                    placeholder="/home/you/project"
                    value={folder}
                    onChange={(e) => setFolder(e.target.value)}
                  />
                )}
              </Field>
            ) : (
              <Field label="Internet">
                {(id) => (
                  <NativeSelect
                    id={id}
                    className="w-full"
                    value={online ? "on" : "off"}
                    onChange={(e) => setOnline(e.target.value === "on")}
                  >
                    <NativeSelectOption value="on">
                      It can use the internet
                    </NativeSelectOption>
                    <NativeSelectOption value="off">
                      No internet
                    </NativeSelectOption>
                  </NativeSelect>
                )}
              </Field>
            )}
          </div>
          <Problem>
            {problem ||
              (chosen && !chosen.available
                ? `${chosen.name} is not available: ${chosen.reason}`
                : "")}
          </Problem>
        </DialogBody>
        <DialogFooter>
          {picked?.id === "vm" && (
            <p className="text-xs text-muted-foreground sm:mr-auto sm:max-w-sm">
              The first Full VM of its kind takes about a minute. Later ones
              start in seconds.
            </p>
          )}
          <Button type="submit" disabled={!chosen?.available}>
            Create
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
