import { Trash2Icon } from "lucide-react"
import { useEffect, useState } from "react"

import { useConfirm, View } from "@/components/parts"
import { Problem } from "@/components/form"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  admin,
  type LimitName,
  type Limits as Found,
  type LimitSet,
  type OwnerLimits,
} from "@/lib/admin"
import { said } from "@/lib/api"

const LIMITS: [LimitName, string, string][] = [
  ["maxPerOwner", "Sandboxes per user", "Running or stopped."],
  [
    "maxRunningPerOwner",
    "Running at once per user",
    "One more is refused until one stops.",
  ],
  ["maxTotal", "Sandboxes on the service", "Of all users together."],
  [
    "maxRunningTotal",
    "Running at once on the service",
    "Of all users together. Protects this machine.",
  ],
  [
    "maxCreatesPerHour",
    "New sandboxes per hour per user",
    "Resets count too. Stops an agent that runs wild.",
  ],
  [
    "maxCpus",
    "Most CPUs for one sandbox",
    "A template that asks for more is refused.",
  ],
  [
    "maxMemoryMb",
    "Most memory for one sandbox (MB)",
    "A template that asks for more is refused.",
  ],
]
const OF_USER = [
  ["maxPerOwner", "Sandboxes"],
  ["maxRunningPerOwner", "Running at once"],
  ["maxCreatesPerHour", "New per hour"],
] as const
type Texts = Record<string, string>

export function Limits() {
  const [found, setFound] = useState<Found>()
  const [values, setValues] = useState<Texts>({})
  const [users, setUsers] = useState<Texts[]>([])
  const [problem, setProblem] = useState("")
  const [done, setDone] = useState("")
  const [confirm, question] = useConfirm()

  const show = (next: Found) => {
    setFound(next)
    setValues(
      Object.fromEntries(LIMITS.map(([key]) => [key, String(next.limits[key])]))
    )
    setUsers(
      Object.entries(next.limits.owners ?? {}).map(([name, own]) => ({
        name,
        ...Object.fromEntries(
          Object.entries(own).map(([key, n]) => [key, String(n)])
        ),
      }))
    )
  }
  useEffect(() => {
    admin.limits().then(show, (e) => setProblem(said(e)))
  }, [])

  const change = async (what: () => Promise<Found>, words: string) => {
    setProblem("")
    setDone("")
    try {
      show(await what())
      setDone(words)
    } catch (e) {
      setProblem(said(e))
    }
  }
  const save = () => {
    const { defaults } = found!
    const overrides: Partial<LimitSet> = {}
    for (const [key] of LIMITS)
      if (Number(values[key]) !== defaults[key])
        overrides[key] = Number(values[key])
    const owners: Record<string, OwnerLimits> = {}
    for (const { name, ...own } of users)
      owners[name.trim()] = Object.fromEntries(
        Object.entries(own)
          .filter(([, text]) => text.trim())
          .map(([key, text]) => [key, Number(text)])
      )
    if (users.length || Object.keys(defaults.owners ?? {}).length)
      overrides.owners = owners
    return change(
      () => admin.saveLimits(overrides),
      "Saved. The new limits apply now."
    )
  }

  return (
    <View
      title="Limits"
      about="A change applies at once and stays after a restart."
    >
      {found && (
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="divide-y rounded-xl border bg-card px-4">
            {LIMITS.map(([key, label, about]) => (
              <label
                key={key}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3"
              >
                <span className="min-w-60 flex-1">
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="text-xs text-muted-foreground">
                    {about} Default {found.defaults[key]}.
                    {key in found.overrides && " Changed."}
                  </span>
                </span>
                <Input
                  type="number"
                  required
                  className="w-28"
                  min={key === "maxCpus" ? 0.1 : 0}
                  step={key === "maxCpus" ? 0.1 : 1}
                  value={values[key] ?? ""}
                  onChange={(e) =>
                    setValues({ ...values, [key]: e.target.value })
                  }
                />
              </label>
            ))}
          </div>
          <div className="grid gap-3 rounded-xl border bg-card p-4">
            <div>
              <h3 className="text-sm font-medium">For one user</h3>
              <p className="text-xs text-muted-foreground">
                More or less than the others get. An empty field uses the limit
                above.
              </p>
            </div>
            {users.map((user, i) => {
              const set = (key: string, text: string) =>
                setUsers(
                  users.map((u, n) => (n === i ? { ...u, [key]: text } : u))
                )
              return (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  <Input
                    required
                    className="w-48"
                    placeholder="User"
                    aria-label="User"
                    value={user.name}
                    onChange={(e) => set("name", e.target.value)}
                  />
                  {OF_USER.map(([key, label]) => (
                    <Input
                      key={key}
                      type="number"
                      min={0}
                      className="w-36"
                      placeholder={label}
                      aria-label={`${label} of ${user.name || "this user"}`}
                      value={user[key] ?? ""}
                      onChange={(e) => set(key, e.target.value)}
                    />
                  ))}
                  <Button
                    title="Remove"
                    aria-label="Remove"
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => setUsers(users.filter((_, n) => n !== i))}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              )
            })}
            <Button
              size="sm"
              variant="outline"
              className="justify-self-start"
              onClick={() => setUsers([...users, { name: "" }])}
            >
              Add a user
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit">Save</Button>
            <Button
              variant="ghost"
              onClick={() =>
                confirm({
                  title: "Reset all limits?",
                  about:
                    "Every limit goes back to what the service was started with.",
                  yes: "Reset",
                  then: () =>
                    void change(admin.resetLimits, "Back to the defaults."),
                })
              }
            >
              Reset to defaults
            </Button>
            <p role="status" className="text-sm text-ok">
              {done}
            </p>
          </div>
        </form>
      )}
      <Problem>{problem}</Problem>
      {question}
    </View>
  )
}
