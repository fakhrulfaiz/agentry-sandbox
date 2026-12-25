import { MoonIcon, SunIcon } from "lucide-react"
import { useSyncExternalStore } from "react"

import { Button } from "@/components/ui/button"
import { theme } from "@/lib/theme"

export function ThemeButton(props: { className?: string }) {
  const dark = useSyncExternalStore(theme.watch, theme.isDark)
  return (
    <Button
      title={dark ? "Light" : "Dark"}
      aria-label={dark ? "Light" : "Dark"}
      variant="ghost"
      size="icon-sm"
      className={props.className}
      onClick={theme.toggle}
    >
      {dark ? <SunIcon /> : <MoonIcon />}
    </Button>
  )
}
