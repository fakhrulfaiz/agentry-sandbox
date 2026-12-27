const at = (id) => document.getElementById(id)
const LOOK_MS = 3_000
let state
let open = []
let drawn = ''
let logged = ''

const program = (exe) => exe.replace(/\.exe$/i, '')
const DANGERS = [
  [/^(windowsterminal|powershell|pwsh|cmd|conhost|openconsole|mintty|wezterm(-gui)?|alacritty|code|cursor|windsurf|devenv|idea64)$/i, 'An agent could run any command here.'],
  [/^(chrome|msedge|firefox|brave|opera|vivaldi|arc|iexplore)$/i, 'An agent could use every site you are signed in to.'],
  [/^(1password|bitwarden|keepass|keepassxc|dashlane|lastpass|nordpass|proton pass)$/i, 'An agent could read your passwords.'],
]
const danger = (exe) => DANGERS.find(([names]) => names.test(program(exe)))?.[1]

function row(w) {
  const li = document.createElement('li')
  if (w.parent) li.className = 'dialog'
  const label = document.createElement('label')
  const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!w.id })
  box.dataset.handle = w.handle
  box.onchange = () => void (box.checked ? link.tick(w.handle) : link.untick(w.id))
  const icon = w.icon ? Object.assign(document.createElement('img'), { src: w.icon, alt: '' }) : document.createElement('i')
  const words = document.createElement('span')
  const title = Object.assign(document.createElement('b'), { textContent: w.title || program(w.app), title: w.title })
  words.append(title, Object.assign(document.createElement('small'), { textContent: `${program(w.app)}${w.minimized ? ', minimized' : ''}` }))
  const warning = !w.parent && danger(w.app)
  if (warning) words.append(Object.assign(document.createElement('small'), { className: 'warning', textContent: warning }))
  // A dialog comes and goes with its window, so it has no tick of its own.
  label.append(w.parent ? document.createElement('i') : box, icon, words)
  if (w.controlled) label.append(Object.assign(document.createElement('em'), { textContent: 'Controlled from the page' }))
  else if (w.used) label.append(Object.assign(document.createElement('em'), { textContent: 'An agent is using it' }))
  else if (w.watched) label.append(Object.assign(document.createElement('em'), { textContent: 'Being watched' }))
  else if (w.asked && !w.parent) label.append(Object.assign(document.createElement('em'), { textContent: 'An agent asked for it' }))
  li.append(label)
  return li
}

let screensDrawn = ''
function drawDisplays() {
  const all = (state.displays ?? []).map((d) => ({ ...d, watched: state.watched.includes(d.id), controlled: d.id !== undefined && state.controlled === d.id }))
  at('displays').hidden = all.length === 0
  const next = JSON.stringify(all)
  if (next === screensDrawn) return
  screensDrawn = next
  const focused = document.activeElement?.dataset?.display
  at('screens').replaceChildren(...all.map((d) => {
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: d.id !== undefined })
    box.dataset.display = d.display
    box.onchange = () => void link.display(d.display, box.checked)
    const words = document.createElement('span')
    words.append(Object.assign(document.createElement('b'), { textContent: d.title }), Object.assign(document.createElement('small'), { textContent: d.detail }))
    const label = document.createElement('label')
    label.append(box, document.createElement('i'), words)
    const now = d.controlled ? 'Controlled from the page' : d.watched ? 'Being watched' : ''
    if (now) label.append(Object.assign(document.createElement('em'), { textContent: now }))
    const li = document.createElement('li')
    li.append(label)
    return li
  }))
  if (focused) document.querySelector(`[data-display="${focused}"]`)?.focus()
}

function draw() {
  if (!state) return
  document.title = state.brand
  at('connect').hidden = state.own || (state.state !== 'off' && state.state !== 'removed')
  at('leave').hidden = state.own
  at('limited').hidden = !state.limited
  at('keys').hidden = state.keys !== false
  // What this system does not have is not shown.
  for (const id of ['front', 'control', 'apps']) at(id).closest('label').hidden = state[id] === undefined
  at('linked').hidden = !at('connect').hidden
  at('update').hidden = !state.update
  at('version').textContent = state.update ? `Version ${state.update} is ready` : ''
  at('restart').disabled = state.shared.length > 0 || !!state.busyWith
  at('restart').title = at('restart').disabled ? 'Stop sharing first' : ''
  if (state.state === 'removed') at('problem').textContent = state.note
  at('dot').className = state.state === 'connected' ? 'on' : ''
  at('where').textContent = state.state === 'connected' ? `Connected to ${state.address}` : state.address ? `Connecting to ${state.address}…` : 'Not connected'
  at('note').textContent = state.note
  at('paused').hidden = !state.paused
  at('escape').hidden = !(state.escape || state.stopKey) || state.paused || state.shared.length === 0
  at('escape').textContent = `Press ${state.stopKey || 'Esc twice'} to stop agents at once.`
  at('stop-key').hidden = state.stopKey !== ''
  at('stop-key').textContent = `Add the shortcut ${state.stopKeys} to stop agents`
  // On Linux a program cannot take a key for itself.
  if (state.stopKeys) at('stop').removeAttribute('title')
  at('stop').disabled = state.shared.length === 0 && !state.displays?.some((d) => d.id)
  at('front').checked = state.front === true
  at('paste').checked = state.paste
  drawDisplays()
  at('apps').checked = state.apps === true
  at('control').checked = state.control === true
  const lines = JSON.stringify(state.did)
  if (lines !== logged) {
    logged = lines
    at('did').replaceChildren(...(state.did.length ? state.did : [undefined]).map((d) => Object.assign(document.createElement('li'), { textContent: d ? `${new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}  ${d.did} in ${d.title || program(d.app)}` : 'Nothing yet' })))
  }
  const icons = new Map(open.map((w) => [w.handle, w.icon]))
  // Shared ones first; one that is minimized is known only from the share.
  const rows = [
    ...state.shared.filter((w) => !w.parent).flatMap((w) => [w, ...state.shared.filter((d) => d.parent === w.id)]).map((w) => ({ ...w, icon: icons.get(w.handle), watched: state.watched.includes(w.id), used: state.busyWith === w.id, controlled: state.controlled === w.id })),
    ...open.filter((w) => !state.shared.some((s) => s.handle === w.handle)),
  ]
  const next = JSON.stringify(rows)
  if (next === drawn) return
  drawn = next
  const focused = document.activeElement?.dataset?.handle
  at('list').replaceChildren(...(rows.length ? rows.map(row) : [Object.assign(document.createElement('li'), { className: 'empty', textContent: 'No open windows' })]))
  if (focused) document.querySelector(`[data-handle="${focused}"]`)?.focus()
}

async function look() {
  if (!document.hidden && !at('linked').hidden) {
    void link.displays()
    open = (await link.windows().catch(() => open)).sort((a, b) => a.app.localeCompare(b.app) || a.handle - b.handle)
    draw()
  }
}

at('connect').onsubmit = async (event) => {
  event.preventDefault()
  const button = event.submitter
  button.disabled = true
  at('problem').textContent = ''
  at('problem').textContent = (await link.connect(at('address').value, at('code').value).catch((e) => e.message)) ?? ''
  button.disabled = false
  if (!at('problem').textContent) at('code').value = ''
  void look()
}
at('restart').onclick = () => void link.update()
at('leave').onclick = () => void link.leave()
at('keys').onclick = () => void link.keys()
at('stop').onclick = () => void link.stop()
at('stop-key').onclick = () => void link.stopKey()
at('resume').onclick = () => void link.resume()
at('front').onchange = () => void link.front(at('front').checked)
at('control').onchange = () => void link.control(at('control').checked)
at('apps').onchange = () => void link.apps(at('apps').checked)
at('paste').onchange = () => void link.paste(at('paste').checked)
link.onState((next) => {
  state = next
  draw()
})
void link.view().then((next) => {
  state ??= next
  draw()
  void look()
})
setInterval(look, LOOK_MS)
document.addEventListener('visibilitychange', look)
