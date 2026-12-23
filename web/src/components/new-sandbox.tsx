import {
  LaptopIcon,
  MonitorIcon,
  SquareTerminalIcon,
  type LucideIcon,
} from "lucide-react"
import { useEffect, useState } from "react"
import { cn } from "cn"

import { Field, Problem } from "@/components/form"
import { Button } from "@/components/ui/button"
import {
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
  said,
} from "@/lib/api"

type What = "standard" | "desktop" | "here"
const HERE = "this-computer"

const CHOICES: { id: What; title: string; about: string; icon: LucideIcon }[] =
  [
    {
      id: "standard",
      title: "Standard",
      about: "Commands and files. Python, Node and Git are there.",
      icon: SquareTerminalIcon,
    },
    {
      id: "desktop",
      title: "Desktop",
      about:
        "Also a screen with a browser. The first one downloads about 1 GB.",
      icon: MonitorIcon,
    },
    {
      id: "here",
      title: "This computer",
      about: "No container. It can do whatever you can.",
      icon: LaptopIcon,
    },
  ]

const WALLS: Record<Isolation, { title: string; about: string }> = {
  standard: {
    title: "Container",
    about: "Starts fastest and uses the least memory.",
  },
  strong: {
    title: "Container with gVisor",
    about: "For code you do not trust. Some programs run slower.",
  },
  vm: {
    title: "Full virtual machine",
    about:
      "Its own Linux kernel, and Docker can run in it. It needs more memory, and the first one of an image takes about a minute.",
  },
}

export function NewSandboxForm(props: {
  onCreate: (body: NewSandbox) => void
}) {
  const [places, setPlaces] = useState<Place[]>()
  const [what, setWhat] = useState<What>("standard")
  const [name, setName] = useState("")
  const [place, setPlace] = useState("")
  const [wall, setWall] = useState<Isolation>("standard")
  const [online, setOnline] = useState(true)
  const [folder, setFolder] = useState("")
  const [problem, setProblem] = useState("")
  useEffect(() => {
    api.places().then(setPlaces, (e) => setProblem(said(e)))
  }, [])

  const here = places?.find((p) => p.kind === HERE)
  const others = places?.filter((p) => p.kind !== HERE) ?? []
  const chosen =
    what === "here"
      ? here
      : (others.find((p) => p.id === place) ??
        others.find((p) => p.default) ??
        others[0])

  // A place offers only what its machine can do: another place may not have what was picked.
  const walls = chosen?.capabilities.isolation ?? []
  const picked = walls.includes(wall) ? wall : "standard"

  const create = () => {
    if (!chosen) return
    const common = { name: name.trim(), place: chosen.id }
    if (what === "here")
      props.onCreate({
        ...common,
        ...(folder.trim() ? { workspace_path: folder.trim() } : {}),
      })
    else
      props.onCreate({
        ...common,
        template: {
          network: online ? "open" : "off",
          // Left out, the service decides what a container is.
          ...(picked === "standard" ? {} : { isolation: picked }),
          ...(what === "desktop"
            ? { image: DESKTOP_IMAGE, env: { DISPLAY: ":99" } }
            : {}),
        },
      })
  }

  return (
    <DialogContent className="sm:max-w-lg">
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          create()
        }}
      >
        <DialogHeader>
          <DialogTitle>New sandbox</DialogTitle>
          <DialogDescription>What should it be able to do?</DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Kind" className="grid gap-2">
          {CHOICES.filter((c) => c.id !== "here" || here).map((c) => (
            <label
              key={c.id}
              className={cn(
                "flex cursor-pointer items-start gap-3 rounded-lg border bg-card p-3 has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                what === c.id && "border-strong bg-accent"
              )}
            >
              <input
                type="radio"
                name="what"
                className="mt-1 accent-primary"
                checked={what === c.id}
                onChange={() => setWhat(c.id)}
              />
              <c.icon className="mt-0.5 size-4 shrink-0" />
              <span>
                <span className="block font-medium">{c.title}</span>
                <span className="text-muted-foreground">{c.about}</span>
              </span>
            </label>
          ))}
        </div>
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              required
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        {what === "here" ? (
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
          <div className="flex flex-wrap items-end gap-4">
            {others.length > 1 && (
              <Field label="Where">
                {(id) => (
                  <NativeSelect
                    id={id}
                    value={chosen?.id}
                    onChange={(e) => setPlace(e.target.value)}
                  >
                    {others.map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {p.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            )}
            {walls.length > 1 && (
              <Field label="Separated by" note={WALLS[picked].about}>
                {(id) => (
                  <NativeSelect
                    id={id}
                    value={picked}
                    onChange={(e) => setWall(e.target.value as Isolation)}
                  >
                    {walls.map((w) => (
                      <NativeSelectOption key={w} value={w}>
                        {WALLS[w].title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            )}
            <label className="flex min-h-8 items-center gap-2">
              <input
                type="checkbox"
                className="size-4.5 accent-primary"
                checked={online}
                onChange={(e) => setOnline(e.target.checked)}
              />
              It can use the internet
            </label>
          </div>
        )}
        <Problem>
          {problem ||
            (chosen && !chosen.available
              ? `${chosen.name} is not available: ${chosen.reason}`
              : "")}
        </Problem>
        <DialogFooter>
          <Button type="submit" disabled={!name.trim() || !chosen?.available}>
            Create
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
