// Light or dark. Follows the computer until a person chooses the other one; choosing the same again follows it as before.

const KEY = "agentry-sandbox-theme"
const system = matchMedia("(prefers-color-scheme: dark)")
const listeners = new Set<() => void>()
const known = (value: string | null) =>
  value === "light" || value === "dark" ? value : null
let chosen = known(localStorage.getItem(KEY))

const apply = () => {
  if (chosen) document.documentElement.dataset.theme = chosen
  else delete document.documentElement.dataset.theme
  listeners.forEach((tell) => tell())
}
system.addEventListener("change", apply)
addEventListener("storage", (event) => {
  if (event.key !== KEY) return // another tab
  chosen = known(event.newValue)
  apply()
})
apply()

export const theme = {
  isDark: () => (chosen ? chosen === "dark" : system.matches),
  toggle() {
    const next = theme.isDark() ? "light" : "dark"
    chosen = (next === "dark") === system.matches ? null : next
    localStorage.setItem(KEY, chosen ?? "")
    apply()
  },
  watch(tell: () => void) {
    listeners.add(tell)
    return () => void listeners.delete(tell)
  },
}
