// What the form of a place asks for, by kind. The names are those of `config` and `secrets`; `power.region` is `region` inside `power`.

export interface PlaceField {
  key: string
  label: string
  note?: string
  hint?: string
  type?: "number" | "area" | "choice"
  secret?: boolean
  /** Where to click to get it, one step each. docs/keys.md has the same steps: change both. */
  how?: string[]
  required?: boolean
  min?: number
  max?: number
  /** Value and text; the first is chosen in a new form. */
  choices?: [string, string][]
  /** Shown, and sent, only with this value of another field. */
  when?: [string, string]
}
/** The headings above the kinds in the form, in this order. */
export const GROUPS = [
  "A machine",
  "A cluster or server",
  "A hosted service",
] as const

export interface PlaceKind {
  group: (typeof GROUPS)[number]
  name: string
  about?: string
  warn?: boolean
  /** The page where its key is made. */
  get?: { text: string; href: string }
  /** What the admin confirms before the service trusts the machine. */
  confirm?: "host key" | "certificate"
  /** Its connection test takes longer than a moment. */
  slow?: (values: Record<string, string>) => string | undefined
  fields: PlaceField[]
}

const ADDRESS: PlaceField = {
  key: "url",
  label: "Address",
  hint: "ssh://user@host:22",
  required: true,
}
const PRIVATE_KEY: PlaceField = {
  key: "private_key",
  label: "Private key",
  type: "area",
  how: [
    'On your computer: ssh-keygen -t ed25519 -N "" -f agentry-key',
    "Then: ssh-copy-id -i agentry-key.pub user@machine. For a new machine at a cloud provider, give it agentry-key.pub when you make it.",
    "Paste all of the file agentry-key here, with its first and last line.",
  ],
  secret: true,
  required: true,
}
const AWS: [string, string] = ["power.provider", "aws"]

export const KINDS: Record<string, PlaceKind> = {
  "docker-ssh": {
    name: "Docker over SSH",
    group: "A machine",
    about: "A Linux machine with Docker, at home or at any provider.",
    confirm: "host key",
    slow: (v) =>
      v["power.provider"] === "aws"
        ? "The test turns the machine on, which can take some minutes. If you do not save this place afterwards, turn the machine off at AWS yourself."
        : undefined,
    fields: [
      ADDRESS,
      PRIVATE_KEY,
      {
        key: "power.provider",
        label: "The machine",
        type: "choice",
        choices: [
          ["", "Is always on, or I turn it on myself"],
          ["aws", "Is at AWS: turn it on and off as needed"],
        ],
      },
      {
        key: "power.region",
        label: "Region",
        hint: "eu-west-1",
        note: "AWS tells the address of the machine, so what stands after the @ above is not used.",
        required: true,
        when: AWS,
      },
      {
        key: "power.instance_id",
        label: "Instance ID",
        hint: "i-0123456789abcdef0",
        required: true,
        when: AWS,
      },
      {
        key: "aws_key_id",
        label: "AWS access key ID",
        note: "Of a user that may only see, start and stop this machine. docs/places.md has the policy.",
        how: [
          "Open the AWS console, IAM. Under Policies, Create policy, JSON, paste the policy of docs/places.md.",
          "Under Users, Create user, make one named agentry-sandbox and attach that policy.",
          "Open the user, Security credentials, Create access key, Other, Next, Create access key.",
          "Copy both parts. The secret one is shown once.",
        ],
        secret: true,
        required: true,
        when: AWS,
      },
      {
        key: "aws_secret",
        label: "AWS secret access key",
        secret: true,
        required: true,
        when: AWS,
      },
      {
        key: "power.stop_after_minutes",
        label: "Turn it off after minutes without a running sandbox",
        note: "Also when somebody else uses it for something else.",
        type: "number",
        min: 1,
        max: 1440,
        hint: "15",
        when: AWS,
      },
    ],
  },
  "ssh-machine": {
    name: "Machine over SSH",
    group: "A machine",
    about:
      "Agents work directly on this machine as the SSH user, with its sudo. No isolation between sandboxes. Requires passwordless sudo and iptables.",
    warn: true,
    confirm: "host key",
    fields: [ADDRESS, PRIVATE_KEY],
  },
  podman: {
    name: "Podman on this machine",
    group: "A machine",
    about:
      "The Podman of the system (rootful). Turn it on with: sudo systemctl enable --now podman.socket. The service must be allowed to use the socket.",
    fields: [
      {
        key: "socket",
        label: "Socket (optional)",
        hint: "/run/podman/podman.sock",
      },
    ],
  },
  kubernetes: {
    name: "Kubernetes",
    group: "A cluster or server",
    about:
      "Each sandbox is a pod. Stopping one keeps its workspace, not what was installed elsewhere.",
    fields: [
      {
        key: "kubeconfig",
        label: "Kubeconfig",
        type: "area",
        how: [
          "Run: kubectl apply -f docs/kubernetes-access.yaml. It makes a namespace, and an account that may work only there.",
          "Make the file for that account with the command in docs/places.md, under Kubernetes.",
          "Paste what is in agentry-kubeconfig.json here.",
        ],
        secret: true,
        note: "With a token or certificate in it, best of a service account made for this (see docs/places.md). Leave it empty only when this service runs in that cluster itself.",
      },
      {
        key: "namespace",
        label: "Namespace",
        hint: "agentry-sandboxes",
        note: "It must exist, and be used for nothing else.",
      },
      { key: "storage_class", label: "Storage class", hint: "The default one" },
      {
        key: "storage_gb",
        label: "Workspace in GB",
        type: "number",
        min: 1,
        max: 10000,
        hint: "10",
      },
      {
        key: "runtime_class",
        label: "Runtime class (optional)",
        hint: "kata",
        note: "For stronger isolation, when the cluster has one such as gVisor or Kata.",
      },
    ],
  },
  proxmox: {
    name: "Proxmox",
    group: "A cluster or server",
    about:
      "Each sandbox is a virtual machine, cloned from a template that you prepare once (see docs/places.md).",
    confirm: "certificate",
    fields: [
      {
        key: "url",
        label: "Address",
        hint: "https://proxmox.example.com:8006",
        required: true,
      },
      {
        key: "token",
        label: "API token",
        hint: "user@pve!name=xxxxxxxx-xxxx-…",
        note: "Its ID and its secret, with = between them.",
        how: [
          "Open a shell on the Proxmox host and run the commands of docs/keys.md, under Proxmox. They make a user only for this.",
          "The last one shows the token once, as value.",
          "Write it here as agentry@pve!sandbox= and then the value.",
        ],
        secret: true,
        required: true,
      },
      { key: "node", label: "Node", hint: "pve", required: true },
      {
        key: "template",
        label: "Template number",
        type: "number",
        min: 100,
        max: 999999999,
        hint: "9000",
        required: true,
      },
      {
        key: "storage",
        label: "Storage (optional)",
        note: "Empty: quick clones that share the template's disk.",
      },
      { key: "pool", label: "Pool (optional)" },
    ],
  },
  "docker-sbx": {
    name: "Docker Sandboxes",
    group: "A hosted service",
    about: "Docker's small virtual machines for agents.",
    get: {
      text: "Make an access token at Docker",
      href: "https://app.docker.com/settings/personal-access-tokens",
    },
    fields: [
      {
        key: "mode",
        label: "Where",
        type: "choice",
        choices: [
          ["cloud", "In Docker's cloud"],
          ["local", "On this machine, with Docker's sbx program"],
        ],
      },
      {
        key: "docker_username",
        label: "Docker user name",
        note: "On this machine it may stay empty when sbx is already signed in.",
      },
      {
        key: "docker_pat",
        label: "Docker access token",
        how: [
          "Open app.docker.com. Press your picture at the top right, then Account settings.",
          "Press Personal access tokens, then Generate new token.",
          "For Docker's cloud, tick Allow Cloud Sandboxes access. For this machine, choose read access under Repository permissions.",
          "Press Generate and copy the token. It is shown once.",
        ],
        secret: true,
      },
      {
        key: "timeout_minutes",
        label: "Stop after idle minutes",
        type: "number",
        min: 5,
        max: 1440,
        hint: "60",
        when: ["mode", "cloud"],
      },
    ],
  },
  e2b: {
    name: "E2B",
    group: "A hosted service",
    get: {
      text: "Get a key at E2B",
      href: "https://console.e2b.dev/?tab=keys",
    },
    fields: [
      {
        key: "api_key",
        label: "E2B API key",
        secret: true,
        required: true,
        how: [
          "Press Get a key at E2B above, and sign in.",
          "On the page for API keys, make a key and copy it. It starts with e2b_.",
        ],
      },
      { key: "template", label: "Template", hint: "base" },
      {
        key: "timeout_s",
        label: "Pause after idle seconds",
        type: "number",
        min: 60,
        max: 86400,
        hint: "3600",
      },
    ],
  },
  daytona: {
    name: "Daytona",
    group: "A hosted service",
    get: {
      text: "Get a key at Daytona",
      href: "https://app.daytona.io/dashboard/keys",
    },
    fields: [
      {
        key: "api_key",
        label: "Daytona API key",
        secret: true,
        required: true,
        how: [
          "Press Get a key at Daytona above, and sign in.",
          "Press Create Key and give it a name.",
          "Choose the permissions write:sandboxes and delete:sandboxes.",
          "Press Create and copy the key.",
        ],
      },
      {
        key: "image",
        label: "Image (optional)",
        note: "Daytona must be able to download it. Empty: the usual image of this service.",
        hint: "debian:12",
      },
      {
        key: "snapshot",
        label: "Daytona snapshot (optional)",
        note: "A computer you prepared at Daytona. It is used instead of the image.",
      },
      { key: "target", label: "Region (optional)", hint: "us" },
      {
        key: "disk_gb",
        label: "Disk in GB (optional)",
        type: "number",
        min: 1,
        max: 1000,
      },
      {
        key: "idle_minutes",
        label: "Stop after idle minutes",
        type: "number",
        min: 5,
        max: 1440,
        hint: "60",
      },
    ],
  },
}

type Config = Record<string, unknown>
export type Values = Record<string, string>

/** What the form starts with. */
export function valuesOf(kind: string, config: Config = {}): Values {
  return Object.fromEntries(
    KINDS[kind].fields.map((f) => {
      const [outer, inner] = f.key.split(".")
      const found = f.secret
        ? undefined
        : inner
          ? (config[outer] as Config | undefined)?.[inner]
          : config[outer]
      return [f.key, String(found ?? f.choices?.[0][0] ?? "")]
    })
  )
}

export const shown = (kind: string, values: Values) =>
  KINDS[kind].fields.filter((f) => !f.when || values[f.when[0]] === f.when[1])

/** `config` and `secrets` as the API takes them. Settings that the form does not know are kept. */
export function connectionOf(kind: string, values: Values, old: Config = {}) {
  const config: Config = { ...old }
  for (const f of KINDS[kind].fields) delete config[f.key.split(".")[0]]
  const secrets: Record<string, string> = {}
  for (const f of shown(kind, values)) {
    const text = values[f.key].trim()
    if (!text) continue
    if (f.secret) {
      secrets[f.key] = f.type === "area" ? values[f.key] : text
      continue
    }
    const [outer, inner] = f.key.split(".")
    const value = f.type === "number" ? Number(text) : text
    if (inner) config[outer] = { ...(config[outer] as Config), [inner]: value }
    else config[outer] = value
  }
  return { config, ...(Object.keys(secrets).length ? { secrets } : {}) }
}
