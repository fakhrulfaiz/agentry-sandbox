// Which views the page has, and who sees each. A new role is a new word in `for`.
// This only decides what is shown: the service itself refuses /v1/admin/* to everybody but an admin.
import {
  ActivityIcon,
  CameraIcon,
  GaugeIcon,
  KeyRoundIcon,
  LayersIcon,
  LayoutDashboardIcon,
  LaptopIcon,
  LayoutGridIcon,
  type LucideIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  UsersIcon,
} from "lucide-react"

import { AccessKeys } from "@/components/admin/keys"
import { Limits } from "@/components/admin/limits"
import { Overview } from "@/components/admin/overview"
import { Places } from "@/components/admin/places"
import { AllSandboxes } from "@/components/admin/sandboxes"
import { Activity } from "@/components/activity"
import { Computers } from "@/components/computers"
import { Screens } from "@/components/screens"
import { Snapshots } from "@/components/snapshots"
import { Usage } from "@/components/usage"
import type { Sandbox, Session } from "@/lib/api"

/** The person's own sandboxes, and how to open one. */
interface Mine {
  all: Sandbox[] | undefined
  onOpen: (id: string) => void
}

interface Entry {
  id: string
  name: string
  icon: LucideIcon
  for: Session["role"][]
  /** About the person's own sandboxes: not for somebody who has none of their own. */
  own?: boolean
  /** Which part of what a key may it needs. */
  needs?: "sandboxes" | "computers"
  show: (who: Session, mine: Mine) => React.ReactNode
}

const VIEWS: Entry[] = [
  {
    id: "screens",
    name: "Screens",
    icon: LayoutGridIcon,
    for: ["user", "admin"],
    own: true,
    needs: "sandboxes",
    show: (_, mine) => <Screens {...mine} />,
  },
  {
    id: "computers",
    name: "Computers",
    icon: LaptopIcon,
    for: ["user", "admin"],
    own: true,
    needs: "computers",
    show: () => <Computers />,
  },
  {
    id: "snapshots",
    name: "Snapshots",
    icon: CameraIcon,
    for: ["user", "admin"],
    own: true,
    needs: "sandboxes",
    show: () => <Snapshots />,
  },
  {
    id: "activity",
    name: "Activity",
    icon: ActivityIcon,
    for: ["user", "admin"],
    own: true,
    show: () => <Activity />,
  },
  {
    id: "usage",
    name: "Usage",
    icon: GaugeIcon,
    for: ["user", "admin"],
    own: true,
    needs: "sandboxes",
    show: () => <Usage />,
  },
  {
    id: "overview",
    name: "Overview",
    icon: LayoutDashboardIcon,
    for: ["admin"],
    show: () => <Overview />,
  },
  {
    id: "all-sandboxes",
    name: "All sandboxes",
    icon: UsersIcon,
    for: ["admin"],
    show: () => <AllSandboxes />,
  },
  {
    id: "all-snapshots",
    name: "All snapshots",
    icon: LayersIcon,
    for: ["admin"],
    show: () => <Snapshots key="all" all />,
  },
  {
    id: "places",
    name: "Places",
    icon: ServerIcon,
    for: ["admin"],
    show: () => <Places />,
  },
  {
    id: "keys",
    name: "Access keys",
    icon: KeyRoundIcon,
    for: ["admin"],
    show: (who) => <AccessKeys owner={who.owner} />,
  },
  {
    id: "limits",
    name: "Limits",
    icon: SlidersHorizontalIcon,
    for: ["admin"],
    show: () => <Limits />,
  },
]

export const viewsOf = (who: Session) =>
  VIEWS.filter(
    (v) =>
      v.for.includes(who.role) &&
      (!v.own || who.owner !== null) &&
      !(v.needs === "sandboxes" && who.may?.sandboxes === false) &&
      !(v.needs === "computers" && who.may?.computers === "no")
  )
