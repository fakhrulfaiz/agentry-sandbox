# Agentry Link for Linux

2026-12-25. Approved by the user in conversation ("no UI", use an open source driver, do not fork). Built the same day.

## What it is

The client of `/v1/computers` for a Linux desktop, in a terminal. Same wire, same tools, same rules as the Windows app; the service did not change.

## The driver: CUA driver, not computer-use-linux

First choice was `computer-use-linux` (MIT). Trying the CUA driver (MIT, 0.85.0) on Fedora 43 with GNOME 49 on Wayland changed that:

- It pictures one window, also when another covers it. `computer-use-linux` raises the window and cuts it out of a picture of the whole screen (from its README, not tried), so something else could be in it.
- It is the driver of the Windows app, with the same commands and answers, so `acting.mjs` works for both.
- Buttons and fields work in the background, without a permission. Keys and positions need the window in front and GNOME's permission, asked once and remembered in `~/.config/cua-driver/libei-persistent.token`.

Its limit: the GNOME helper refuses GNOME 50 and newer, because sessions crashed there. Not forked: one version, checked by its SHA-256, behind `driver.mjs`.

## Checked in DSH first

DSH has a CUA driver adapter for its own computer use on the same machine. It does not connect to a service or share chosen windows, so it does not fit.

## Left for later

- **Wait while the person uses the computer** (first in line). Checked 2026-12-25 in Fedora 43, GNOME 49, with a second input session as the person: the driver does not take the mouse or keyboard (it was fine after the start, during work, and after being killed in the middle of Ctrl+Shift+Alt+C). But when the person clicked their own window while the driver typed in front, text landed there in 2 of 8 tries; pieces of 16 characters did not help. Plan: before an action in front, ask GNOME when the last input was (`org.gnome.Mutter.IdleMonitor`), leave out Link's own, and wait for a quiet second; refuse after 10. It makes this rare, not impossible: the driver does not check the window again before it types.

1. GNOME 50 (Fedora 44): wait for the helper, or `computer-use-linux` for those. M.
2. Live video on the page. The protocol wants H.264 or VP8: PipeWire and GStreamer, or a picture every second. M.
3. Dialogs that come with their window: GNOME knows (`get_transient_for`), the helper does not tell. A small change to offer to the CUA project. S.
4. LibreOffice Calc by cell names, as Excel has. M.
5. Control by hand from the page. L.
6. KDE, which the driver knows but this was not tried on. M. An ARM build. S.
