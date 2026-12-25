#!/bin/sh
# Starts the desktop as the agent user: Xvnc on :99, openbox, the tint2 taskbar, a persistent browser, Chromium or the admin's Chrome
# (kept running by chromium-keep), VNC (vnc-keep: websockify 6080 to Xvnc's Unix socket) and the screen server on 6081.
# Agentry Sandbox runs this on every start of the sandbox, in the background, because
# processes started through envd do not survive the container being stopped.
# Safe to run again while already running: each part starts only if it is not already up.
export DISPLAY=:99
# This desktop's browser (chromium, chrome, edge or brave; already limited to what the admin allows); the launcher
# reads it from here or from this file. AGENTRY_DESKTOP_FIREFOX=1 adds Firefox as an extra app.
[ -n "$AGENTRY_DESKTOP_BROWSER" ] && { mkdir -p /home/agent/.config; printf '%s\n' "$AGENTRY_DESKTOP_BROWSER" >/home/agent/.config/agentry-desktop-browser; }
printf '%s\n' "${AGENTRY_DESKTOP_FIREFOX:-0}" >/home/agent/.config/agentry-desktop-firefox
# "Only these sites": the egress proxy's address (HTTPS_PROXY), remembered for browser launches that do not inherit it.
# The browser scripts read it from here; without a proxy the file is removed.
mkdir -p /home/agent/.config
if [ -n "${HTTPS_PROXY:-$HTTP_PROXY}" ]; then printf '%s\n' "${HTTPS_PROXY:-$HTTP_PROXY}" >/home/agent/.config/agentry-desktop-proxy; else rm -f /home/agent/.config/agentry-desktop-proxy; fi
# The per-owner profile volume (when mounted): make it the agent's.
pv=/home/agent/.agentry-profiles
if [ -d "$pv" ] && [ "$(stat -c %U "$pv" 2>/dev/null)" != agent ]; then sudo -n chown -R agent:agent "$pv" 2>/dev/null; fi
rm -f /tmp/agentry-chrome-failed /tmp/agentry-edge-failed /tmp/agentry-brave-failed /tmp/agentry-firefox-failed
# The taskbar: the shared config, plus a Firefox launcher only when Firefox is wanted on this desktop.
tint2cfg=/home/agent/.config/agentry-tint2rc
cp /usr/local/lib/agentry/tint2rc "$tint2cfg"
if [ "$AGENTRY_DESKTOP_FIREFOX" = 1 ]; then
  sed -i 's|^launcher_item_app = /usr/share/applications/xfce4-terminal.desktop|launcher_item_app = /usr/local/share/applications/agentry-firefox.desktop\n&|' "$tint2cfg"
  setsid firefox-agentry --install-only >/dev/null 2>&1 &
fi
up() { pgrep -x "$1" >/dev/null 2>&1; }
if ! up Xvnc; then
  pkill -x openbox 2>/dev/null; pkill -x tint2 2>/dev/null
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 /tmp/agentry-vnc.sock
  mkdir -p /tmp/.X11-unix 2>/dev/null
  Xvnc :99 -geometry 1280x800 -depth 24 -rfbport -1 -rfbunixpath /tmp/agentry-vnc.sock -rfbunixmode 0600 -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize=0 -nolisten tcp >/dev/null 2>&1 &
  i=0
  while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
fi
# The session bus over which apps tell the names of their buttons and fields (apps.mjs). Not for the browsers: their launchers drop it.
export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/agentry-bus GTK_MODULES=gail:atk-bridge
if ! pgrep -f '[a]gentry-bus' >/dev/null 2>&1; then
  rm -f /tmp/agentry-bus
  dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile >/dev/null 2>&1
fi
up openbox || { openbox >/dev/null 2>&1 & sleep 0.5; }
if up tint2 && [ -f /tmp/agentry-tint2rc.used ] && ! cmp -s "$tint2cfg" /tmp/agentry-tint2rc.used; then pkill -x tint2; sleep 0.3; fi
up tint2 || { cp "$tint2cfg" /tmp/agentry-tint2rc.used; tint2 -c "$tint2cfg" >/dev/null 2>&1 & }
if ! up chromium-keep; then
  rm -f /home/agent/.config/agentry-*/Singleton* /home/agent/.agentry-profiles/*/Singleton* 2>/dev/null
  setsid chromium-keep >/dev/null 2>&1 &
fi
up vnc-keep || setsid vnc-keep >/dev/null 2>&1 &
if pgrep -f '[s]creen-server.mjs' >/dev/null 2>&1; then exit 0; fi
exec node /usr/local/lib/agentry/screen-server.mjs >/dev/null 2>&1
