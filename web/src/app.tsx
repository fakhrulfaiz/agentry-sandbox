import {
  BoxIcon,
  CheckIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LogOutIcon,
  MonitorIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import { cn } from "cn"

import { Commands } from "@/components/commands"
import { Files } from "@/components/files"
import { Field, Problem, Quiet } from "@/components/form"
import { NewSandboxForm } from "@/components/new-sandbox"
import { Screen } from "@/components/screen"
import { ThemeButton } from "@/components/theme-button"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  api,
  ApiError,
  isDesktop,
  type NewSandbox,
  type Sandbox,
  said,
} from "@/lib/api"

const Terminal = lazy(() =>
  import("@/components/terminal").then((m) => ({ default: m.Terminal }))
)
const HERE = "this-computer"
const EVERY_MS = 2_000

const STATES: Record<Sandbox["state"], string> = {
  provisioning: "Being made",
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
  deleting: "Being deleted",
}
const STAGES: Record<string, string> = {
  pulling_image: "Downloading the image",
  starting: "Starting",
  preparing: "Preparing",
  installing_packages: "Installing packages",
  copying_runtime: "Copying the helper",
  writing_files: "Writing files",
  running_setup: "Running the setup commands",
  finishing: "Nearly done",
}
const kindIcon = (s: Sandbox) =>
  s.place === HERE ? LaptopIcon : isDesktop(s) ? MonitorIcon : BoxIcon

function State({ state }: { state: Sandbox["state"] }) {
  const busy = state === "provisioning" || state === "deleting"
  const Icon = busy
    ? LoaderCircleIcon
    : state === "running"
      ? CheckIcon
      : state === "failed"
        ? XIcon
        : SquareIcon
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground",
        busy && "text-primary",
        state === "running" && "text-ok",
        state === "failed" && "text-destructive"
      )}
    >
      <Icon
        aria-hidden
        className={cn("size-3.5", busy && "motion-safe:animate-spin")}
      />
      {STATES[state]}
    </span>
  )
}

function SignIn({ onDone }: { onDone: (owner: string) => void }) {
  const [key, setKey] = useState("")
  const [problem, setProblem] = useState("")
  return (
    <main className="grid min-h-svh place-content-center p-4">
      <form
        className="grid w-88 max-w-full gap-4 rounded-xl border bg-card p-6"
        onSubmit={(e) => {
          e.preventDefault()
          api.signIn(key).then(
            (s) => onDone(s.owner),
            (e) => setProblem(said(e))
          )
        }}
      >
        <h1 className="text-lg font-semibold">Agentry Sandbox</h1>
        <Field
          label="Key"
          note="An access key from the admin page, or “key” in keys.json when the service runs on its own."
        >
          {(id) => (
            <Input
              id={id}
              type="password"
              required
              autoFocus
              autoComplete="current-password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          )}
        </Field>
        <Problem>{problem}</Problem>
        <Button type="submit">Sign in</Button>
      </form>
    </main>
  )
}

function Detail(props: {
  sandbox: Sandbox
  onChanged: () => void
  onDelete: () => void
}) {
  const s = props.sandbox
  const tabs = [
    ...(isDesktop(s) ? ["Screen"] : []),
    s.place === HERE ? "Commands" : "Terminal",
    "Files",
  ]
  const [tab, setTab] = useState(tabs[0])
  const [doing, setDoing] = useState("")
  const [problem, setProblem] = useState("")
  const act = (what: string, fn: () => Promise<unknown>) => {
    setDoing(what)
    setProblem("")
    fn()
      .catch((e) => setProblem(said(e)))
      .finally(() => {
        setDoing("")
        props.onChanged()
      })
  }
  const running = s.state === "running" && !doing
  return (
    <section aria-label={s.name} className="flex min-w-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3">
        <h2 className="min-w-0 truncate text-lg font-semibold">{s.name}</h2>
        <State state={s.state} />
        <Problem>{problem}</Problem>
        <div className="ml-auto flex gap-2">
          {s.state === "running" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!!doing}
              onClick={() => act("Stopping…", () => api.stop(s.id))}
            >
              <SquareIcon /> {doing || "Stop"}
            </Button>
          ) : (
            s.state !== "provisioning" &&
            s.state !== "deleting" && (
              <Button
                size="sm"
                disabled={!!doing}
                onClick={() => act("Starting…", () => api.start(s.id))}
              >
                <PlayIcon /> {doing || "Start"}
              </Button>
            )
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Delete ${s.name}`}
            disabled={!!doing || s.state === "provisioning"}
            onClick={props.onDelete}
          >
            <Trash2Icon />
          </Button>
        </div>
        {s.place === HERE && (
          <p className="w-full text-sm text-warn">
            Not isolated: its commands can do whatever you can.
          </p>
        )}
      </header>
      {running ? (
        <>
          <div
            role="tablist"
            aria-label="View"
            className="flex gap-1 px-4 pt-3"
          >
            {tabs.map((t) => (
              <Button
                key={t}
                role="tab"
                aria-selected={t === tab}
                size="sm"
                variant="ghost"
                className={cn(t === tab && "bg-accent hover:bg-accent")}
                onClick={() => setTab(t)}
              >
                {t}
              </Button>
            ))}
          </div>
          <div role="tabpanel" aria-label={tab} className="min-h-0 flex-1">
            {tab === "Screen" && <Screen id={s.id} name={s.name} />}
            {tab === "Commands" && (
              <Commands id={s.id} folder={s.workspace_path} />
            )}
            {tab === "Terminal" && (
              <Suspense fallback={<Quiet>Opening…</Quiet>}>
                <Terminal id={s.id} folder={s.workspace_path} />
              </Suspense>
            )}
            {tab === "Files" && <Files id={s.id} root={s.workspace_path} />}
          </div>
        </>
      ) : (
        <div className="p-4 text-sm" role="status">
          {s.state === "provisioning" ? (
            <>
              {STAGES[s.progress?.stage ?? "starting"]}
              {s.progress?.steps
                ? ` (${s.progress.step} of ${s.progress.steps})`
                : ""}
              …
            </>
          ) : s.state === "failed" ? (
            <Problem>{s.error}</Problem>
          ) : (
            <p className="text-muted-foreground">
              {doing || "It is stopped. Its files are kept."}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

function Home({ owner, onLeave }: { owner: string; onLeave: () => void }) {
  const [all, setAll] = useState<Sandbox[]>()
  const [chosen, setChosen] = useState<string>()
  const [making, setMaking] = useState(false)
  const [removing, setRemoving] = useState<Sandbox>()
  const [problem, setProblem] = useState("")
  const [offline, setOffline] = useState("")
  const known = useRef(new Set<string>())

  const load = useCallback(async () => {
    try {
      const found = await api.list()
      setAll(found)
      setOffline("")
      return found
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onLeave()
      else setOffline(said(e))
    }
  }, [onLeave])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let over = false
    const next = async () => {
      if (!document.hidden) await load()
      if (!over) timer = setTimeout(next, EVERY_MS)
    }
    void next()
    return () => {
      over = true
      clearTimeout(timer)
    }
  }, [load])

  const create = async (body: NewSandbox) => {
    setMaking(false)
    setProblem("")
    known.current = new Set(all?.map((s) => s.id))
    const made = api.create(body)
    // The answer comes when it is ready; it is in the list at once.
    setTimeout(async () => {
      const fresh = (await load())?.find((s) => !known.current.has(s.id))
      if (fresh) setChosen(fresh.id)
    }, 300)
    try {
      setChosen((await made).id)
    } catch (e) {
      setProblem(`${body.name} could not be made: ${said(e)}`)
    }
    void load()
  }
  const current = all?.find((s) => s.id === chosen) ?? all?.[0]

  return (
    <div className="flex h-svh max-md:flex-col">
      <aside className="flex w-64 shrink-0 flex-col gap-3 border-r bg-sidebar p-3 max-md:w-full max-md:border-r-0 max-md:border-b">
        <h1 className="px-1 text-base font-semibold">Agentry Sandbox</h1>
        <Button onClick={() => setMaking(true)}>
          <PlusIcon /> New sandbox
        </Button>
        <nav aria-label="Sandboxes" className="min-h-0 flex-1 overflow-auto">
          {all?.map((s) => {
            const Icon = kindIcon(s)
            return (
              <button
                key={s.id}
                aria-current={s.id === current?.id}
                onClick={() => setChosen(s.id)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left outline-none hover:bg-sidebar-accent/60 focus-visible:ring-3 focus-visible:ring-ring/50",
                  s.id === current?.id && "bg-sidebar-accent"
                )}
              >
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm">
                  {s.name}
                </span>
                <State state={s.state} />
              </button>
            )
          })}
        </nav>
        <Problem>{offline}</Problem>
        <div className="flex flex-wrap items-center gap-1 text-sm">
          <ThemeButton />
          <a
            className="rounded px-2 py-1 text-[0.8rem] font-medium hover:underline"
            href="/admin"
          >
            Admin
          </a>
          <Button
            size="sm"
            variant="ghost"
            title={`Signed in as ${owner}`}
            onClick={() => void api.signOut().finally(onLeave)}
          >
            <LogOutIcon /> Sign out
          </Button>
        </div>
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-board">
        {problem && (
          <div className="flex items-start gap-2 bg-bad-wash px-4 py-2">
            <Problem>{problem}</Problem>
            <Button
              size="icon-xs"
              variant="ghost"
              className="ml-auto"
              aria-label="Close"
              onClick={() => setProblem("")}
            >
              <XIcon />
            </Button>
          </div>
        )}
        {current ? (
          <Detail
            key={current.id}
            sandbox={current}
            onChanged={() => void load()}
            onDelete={() => setRemoving(current)}
          />
        ) : (
          all && (
            <div className="m-auto grid max-w-sm justify-items-center gap-3 p-6 text-center">
              <p className="text-lg font-semibold">No sandboxes yet</p>
              <p className="text-sm text-muted-foreground">
                A sandbox is a computer of its own for an agent: it can run
                commands there without touching yours.
              </p>
              <Button onClick={() => setMaking(true)}>
                <PlusIcon /> New sandbox
              </Button>
            </div>
          )
        )}
      </main>
      <Dialog open={making} onOpenChange={setMaking}>
        <NewSandboxForm onCreate={(body) => void create(body)} />
      </Dialog>
      <Dialog
        open={!!removing}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {removing?.name}?</DialogTitle>
            <DialogDescription>
              Its files are deleted too
              {removing?.place === HERE
                ? ", except in a folder that you chose yourself"
                : ""}
              . This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(undefined)}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                const { id, name } = removing!
                setRemoving(undefined)
                api
                  .remove(id)
                  .catch((e) =>
                    setProblem(`${name} could not be deleted: ${said(e)}`)
                  )
                  .finally(() => void load())
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The key in the address (`/#key=…`), once; it is taken out before anything else happens. */
const given = new URLSearchParams(location.hash.slice(1)).get("key")
if (given) history.replaceState(null, "", location.pathname)
const first = given
  ? api.signIn(given).catch(() => api.session())
  : api.session()

export function App() {
  const [owner, setOwner] = useState<string | null>()
  useEffect(() => {
    first.then(
      (s) => setOwner(s.owner),
      () => setOwner(null)
    )
  }, [])
  const leave = useCallback(() => setOwner(null), [])
  if (owner === undefined) return null
  if (owner === null) return <SignIn onDone={setOwner} />
  return <Home owner={owner} onLeave={leave} />
}
