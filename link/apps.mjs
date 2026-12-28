// Programs an agent may ask for. The person turns this on here once, and each program is asked about; then this opens it
// and shares its windows, and only those. What could run any command, reach another computer or show passwords is never
// opened, whatever the answer.

const OPEN_MS = 25_000
const LOOK_MS = 300
/** Many programs show a small window first, and the real one a moment later. */
const SETTLE_MS = 1_200
/** A program no agent used for this long is let go. */
const IDLE_MS = 60 * 60_000
const MOST_NAMED = 300
/** Programs that others opened, kept for the next time. */
const MOST_OPENED = 30

const NEVER = [
  // A command line, or a program with one in it.
  /^(windowsterminal|wt|powershell(_ise)?|pwsh|cmd|conhost|openconsole|mintty|git-(bash|cmd|gui)|wezterm(-gui)?|alacritty|tabby|hyper|warp|herdr|tmux|putty|kitty|mobaxterm\w*|winscp|bash|wsl\w*|ubuntu\w*|debian|sh)$/i,
  /^(code( - insiders)?|codium|vscodium|cursor|windsurf|zed|devenv|idea(64)?|pycharm(64)?|webstorm(64)?|goland(64)?|clion(64)?|rider(64)?|phpstorm(64)?|rubymine(64)?|studio(64)?|datagrip(64)?|eclipse|netbeans(64)?|codeblocks|sublime_text|rstudio|rgui|rterm|matlab|spyder|fiddler|postman|insomnia|dbeaver|docker desktop|claude|codex|chatgpt|openmausbot|grok bot|kimi)$/i,
  /^(python\w*|py|pyw|idle|node|java|javaw|jshell|ruby|irb|perl|php|go|swipl(-win)?|mysql\w*|psql|pgadmin\w*|sqlplus|wscript|cscript|mshta|autohotkey\w*)$/i,
  // The system itself, and what starts or moves anything in it.
  /^(explorer|files|totalcmd\w*|raycast|powertoys\w*|flow\.launcher|pad\.console\.host|regedit|taskmgr|mmc|control|systemsettings|msconfig|perfmon|resmon|eventvwr|rundll32|msiexec|applicationframehost|unins\w*|setup|install\w*|uninstall\w*|update)$/i,
  /^(nautilus|dolphin|thunar|nemo|pcmanfm\w*|gnome-(control-center|software|disks|extensions-app|system-monitor|tweaks|boxes|connections|builder)|extension-manager|dconf-editor|seahorse|ptyxis|kgx|konsole|systemsettings\w*|plasma-discover|virt-manager|boxes|connections|remmina|flatseal)$/i,
  // Another computer.
  /^(anydesk|teamviewer\w*|mstsc|rustdesk|vnc\w*|tvnviewer|parsec\w*|quickassist|phoneexperiencehost|ngrok|virtualbox\w*|vmware\w*|vmplayer|vmconnect|remotedesktop\w*)$/i,
  // Passwords.
  /^(1password|bitwarden|keepass(xc)?|dashlane|lastpass|nordpass|proton ?pass|enpass|roboform)$/i,
  // What decides about sharing.
  /^agentry( link)?$/i,
]
/** The same, by the name the person knows. A list can never hold every such program, so the question shows the name too. */
const NEVER_NAMED = /\b(bash|shell|powershell|terminal|console|command (line|prompt)|ide|sdk|regedit|administrator|password)\b/i
/** Every account the person is signed in to: asked in each chat, never "always". */
const EACH = /^(chrome|msedge|firefox|private_browsing|brave|opera|vivaldi|arc|iexplore|chromium|outlook|olk|thunderbird|hxoutlook|mailspring|whatsapp|telegram|signal|slack|discord|teams|ms-teams|zoom|skype|lync)$/i

const bare = (exe) => exe.replace(/\.exe$/i, '')
export const never = (exe, name = '') => NEVER_NAMED.test(name) || NEVER.some((names) => names.test(bare(exe)))
/** The same by its name, as programs of Linux and the Store are called otherwise. */
const EACH_NAMED = /\b(browser|chrome|chromium|firefox|edge|brave|opera|vivaldi|mail|outlook|thunderbird|evolution|geary|whatsapp|telegram|signal|slack|discord|teams|zoom|messenger)\b/i
export const eachChat = (exe, name = '') => EACH_NAMED.test(name) || EACH.test(bare(exe))
const plain = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export class NoApp extends Error {}

/** What a program's file is called when that says nothing. */
const ANY_NAME = /^(app|application|client|electron|game|launcher|main|program|run|start)$/i
/** The name of a program that is in no menu: its file's, written as in its window's title where that has it. */
export function nameOf(exe, title) {
  const file = bare(exe).replace(/[-_](win(dows)?|x)?(64|32)?([-_]shipping)?$/i, '')
  const parts = title.replace(/\p{Cc}+/gu, ' ').split(/\s+[-\u2013\u2014|:]\s+/).map((p) => p.replace(/\s+v?\d+(\.\d+)+$/i, '').trim()).filter(Boolean)
  const same = (a, b) => plain(a).replaceAll(' ', '') === plain(b).replaceAll(' ', '')
  return (ANY_NAME.test(file) ? parts.at(-1) : parts.find((p) => same(p, file)))?.slice(0, 60) || file
}
const opensFrom = (app) => `${app.name} is opened from ${app.by}, and is not open now. Ask for ${app.by}, open ${app.name} there, wait a few seconds, and ask for ${app.name} again.`

/**
 * @typedef {{ name: string, exe: string, dir: string, from?: string, id?: string, by?: string }} App `by`: the program that opens it, for one that is in no menu. `dir`: where its program is; `from`: the shortcut that opens it, or `id`: its number in the Store.
 * @param {{
 *   side: { installed(): Promise<App[]>, windowsOf(app: App): number[] | Promise<number[]>, open(app: App): Promise<string | void>, opened?(app: App, family: Set<number>): { exe: string, dir: string, title: string }[] },
 *   programs?: { read(): App[], write(apps: App[]): void },
 *   shares: ReturnType<typeof import('./shares.mjs').createShares>, on(): boolean, stopped(): boolean,
 *   refresh?(): Promise<void>, now?: () => number, wait?: (ms: number) => Promise<void>,
 * }} o `on`: the switch. `stopped`: the person stopped agents.
 */
export function createApps({ side, shares, on, stopped, programs = { read: () => [], write() {} }, refresh = async () => {}, now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  /** @type {Map<string, { app: App, used: number, family: Set<number>, opened: App[] }>} */
  const allowed = new Map()
  /** Programs that others opened. The person said yes to none of them by that: each is a question of its own. @type {App[]} */
  let others = programs.read().filter((a) => a?.name && a.exe && a.dir && a.by)
  const keyOf = (app) => `${app.dir}\n${app.exe}`.toLowerCase()
  /** Counts what ends everything, so that a program still starting is not shared after it. */
  let ended = 0
  const mine = (key) => shares.list().filter((w) => w.of === key)

  async function known() {
    if (!on()) throw new NoApp('The person has not allowed agents to ask for programs on that computer. They can turn it on there: "Agents may ask for programs".')
    const found = new Map()
    for (const app of await side.installed()) if (!never(app.exe, app.name) && !found.has(plain(app.name))) found.set(plain(app.name), app)
    for (const app of others) if (!never(app.exe, app.name) && !found.has(plain(app.name))) found.set(plain(app.name), app)
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MOST_NAMED)
  }
  async function share(key) {
    const { app } = allowed.get(key)
    const handles = await side.windowsOf(app)
    if (allowed.has(key)) for (const handle of handles) shares.tick(handle, `window:${handle}:0`, key)
    return handles
  }
  /** Sees which programs this one opened, and keeps their names. */
  async function follow(a) {
    if (!side.opened) return
    const known = await side.installed()
    a.opened = side.opened(a.app, a.family).flatMap(({ exe, dir, title }) => {
      const key = keyOf({ exe, dir })
      const name = nameOf(exe, title)
      // One of the menu is asked for by the name it has there.
      const app = known.find((k) => keyOf(k) === key) ?? others.find((k) => keyOf(k) === key) ?? { name, exe, dir, by: a.app.name }
      if (never(exe, app.name) || /^(msedgewebview2|crashpad_handler|werfault)$/i.test(bare(exe))) return []
      if (app.by && !others.includes(app)) {
        others = [app, ...others.filter((k) => plain(k.name) !== plain(name))].slice(0, MOST_OPENED)
        programs.write(others)
      }
      return [app]
    })
  }
  const isOpen = async (app) => (await side.windowsOf(app)).length > 0
  const drop = (key) => {
    allowed.delete(key)
    for (const w of mine(key)) shares.untick(w.id)
  }

  return {
    /** What can be asked for. `each`: "always" is no answer for it. */
    list: async () => Promise.all((await known()).map(async (app) => ({ name: app.name, app: app.exe, each: eachChat(app.exe, app.name), ...(app.by ? { by: app.by, open: await isOpen(app) } : {}) }))),
    /** The program with this name, or an error that says what there is. */
    async find(name) {
      const all = await known()
      const want = plain(String(name ?? ''))
      const app = all.find((a) => plain(a.name) === want)
      if (app) return app
      const near = want ? all.filter((a) => plain(a.name).includes(want) || want.includes(plain(a.name))).slice(0, 5).map((a) => a.name) : []
      throw new NoApp(`There is no program "${String(name ?? '').slice(0, 60)}" an agent may use there.${near.length ? ` Did you mean ${near.join(' or ')}?` : ''}`)
    },
    /** Why the person need not be asked about it now, or ''. */
    notNow: async (app) => (app.by && !await isOpen(app) ? opensFrom(app) : ''),
    /** What the program of this window opened that is not shared. */
    openedIn(id) {
      const a = allowed.get(shares.list().find((w) => w.id === id)?.of)
      return [...new Set((a?.opened ?? []).filter((app) => !allowed.has(keyOf(app))).map((app) => app.name))]
    },
    /** Opens it, unless it is open, and shares its windows. The caller has asked the person. @param {App} app */
    async use(app) {
      const key = keyOf(app)
      const at = ended
      const over = () => { if (at !== ended || stopped() || !on()) { drop(key); throw new NoApp('The person stopped agents on that computer.') } }
      over()
      allowed.set(key, { app, used: now(), family: allowed.get(key)?.family ?? new Set(), opened: [] })
      const until = now() + OPEN_MS
      await refresh()
      let handles = await share(key)
      if (handles.length === 0) {
        if (app.by) { drop(key); throw new NoApp(opensFrom(app)) }
        const problem = await side.open(app)
        if (problem) { drop(key); throw new NoApp(`${app.name} did not open: ${problem}`) }
        while (handles.length === 0 && now() < until) {
          await wait(LOOK_MS)
          over()
          await refresh()
          handles = await share(key)
        }
        if (handles.length === 0) { drop(key); throw new NoApp(`${app.name} was started, but no window came. It may be asking the person something on that computer.`) }
        await wait(SETTLE_MS)
        over()
        await refresh()
        await share(key)
      }
      over()
      const windows = shares.list().filter((w) => handles.includes(w.handle) || w.of === key).map((w) => w.id)
      if (windows.length === 0) { drop(key); throw new NoApp(`${app.name} has no window that can be shared.`) }
      return windows
    },
    /** An agent did something in this window. */
    used(id) {
      const a = allowed.get(shares.list().find((w) => w.id === id)?.of)
      if (a) a.used = now()
    },
    /** Shares what a program opened since, and lets go of one nobody uses. */
    async tend() {
      for (const [key, a] of allowed) {
        if (!on() || now() - a.used > IDLE_MS) drop(key)
        else {
          await share(key)
          await follow(a)
        }
      }
    },
    /** The person unticked one of its windows: the whole program is let go, or its next window would come back. */
    letGo(id) {
      const key = shares.list().find((w) => w.id === id)?.of
      if (key === undefined || !allowed.has(key)) return false
      drop(key)
      return true
    },
    /** The program a shared window came with. */
    nameOf: (key) => allowed.get(key)?.app.name,
    stop() {
      ended++
      for (const key of [...allowed.keys()]) drop(key)
    },
  }
}

/**
 * Answers what the service asks about programs. `asked`: Agentry has asked the person in the chat; every other agent's wish
 * is asked about here.
 * @param {{ app?: string, asked?: boolean }} wish
 * @param {{ apps: ReturnType<typeof createApps> | undefined, paused(): boolean, ask(name: string): Promise<boolean>, onUse(app: App): void }} o
 */
export async function answerWish({ app: name, asked }, { apps, paused, ask, onUse }) {
  try {
    if (!apps) throw new NoApp('Programs cannot be opened on that computer.')
    if (name === undefined) return { apps: await apps.list() }
    if (paused()) throw new NoApp('The person stopped agents on that computer.')
    const app = await apps.find(name)
    const why = await apps.notNow(app)
    if (why) throw new NoApp(why)
    if (asked !== true && !await ask(app.by ? `${app.name} (opened by ${app.by})` : app.name)) throw new NoApp('The person did not allow it. Do not try again or another way.')
    const windows = await apps.use(app)
    onUse(app)
    return { windows }
  } catch (error) {
    if (!(error instanceof NoApp)) console.error('a program failed:', error?.message)
    return { problem: error instanceof NoApp ? error.message : 'That program could not be opened.' }
  }
}
