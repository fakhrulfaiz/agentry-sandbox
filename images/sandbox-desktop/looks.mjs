// What an agent saw last, and what is different now. A position is good only for the picture it was read from.
// Kept in a file, because the server may be started anew for each call.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { front, nameOf, under } from './apps.mjs'

export const FILE = '/tmp/agentry-look.json'
const KEEP_MS = 10 * 60_000
/** The picture is compared as squares of 8 by 8 pixels, each its middle colour. */
const SQUARE = 8
/** So far around a point the picture has to be the same, in squares. */
const AROUND = 4
/** A square looks different from this on (of 255), and so many of them in the area make it another picture. */
const DIFFERENT = 14
const AREA_CHANGED = 0.2
/** A repeated click this near is meant. */
const NEAR = 12

/** @param {Buffer} rgb 3 bytes a pixel. @returns {Buffer} 3 bytes a square. */
export function squares(rgb, width, height) {
  const w = Math.floor(width / SQUARE), h = Math.floor(height / SQUARE)
  const sums = new Uint32Array(w * h * 3)
  for (let y = 0; y < h * SQUARE; y++) {
    const row = Math.floor(y / SQUARE) * w
    for (let x = 0; x < w * SQUARE; x++) {
      const to = (row + Math.floor(x / SQUARE)) * 3, from = (y * width + x) * 3
      sums[to] += rgb[from]; sums[to + 1] += rgb[from + 1]; sums[to + 2] += rgb[from + 2]
    }
  }
  return Buffer.from(Uint8Array.from(sums, (s) => Math.round(s / (SQUARE * SQUARE))))
}
const differs = (a, b, i, by) => Math.max(Math.abs(a[i * 3] - b[i * 3]), Math.abs(a[i * 3 + 1] - b[i * 3 + 1]), Math.abs(a[i * 3 + 2] - b[i * 3 + 2])) >= by

/** How many squares changed, without the bar at the bottom, where a clock runs. */
export function changed(before, after, width, rows) {
  const w = Math.floor(width / SQUARE)
  let n = 0
  for (let i = 0; i < w * Math.floor(rows / SQUARE); i++) if (differs(before, after, i, 3)) n++
  return n
}
function sameAround(before, after, width, height, x, y) {
  const w = Math.floor(width / SQUARE), h = Math.floor(height / SQUARE)
  const cx = Math.floor(x / SQUARE), cy = Math.floor(y / SQUARE)
  let all = 0, other = 0
  for (let sy = Math.max(0, cy - AROUND); sy <= Math.min(h - 1, cy + AROUND); sy++) {
    for (let sx = Math.max(0, cx - AROUND); sx <= Math.min(w - 1, cx + AROUND); sx++) {
      all++
      if (differs(before, after, sy * w + sx, DIFFERENT)) other++
    }
  }
  return other / all < AREA_CHANGED
}

export function remember({ windows, seen, refused }, { file = FILE, now = Date.now } = {}) {
  try {
    writeFileSync(`${file}.new`, JSON.stringify({ at: now(), windows, seen: seen.toString('base64'), refused }), { mode: 0o600 })
    renameSync(`${file}.new`, file)
  } catch { /* then the next click is not checked */ }
}
export function recall({ file = FILE, now = Date.now } = {}) {
  try {
    const look = JSON.parse(readFileSync(file, 'utf8'))
    return now() - look.at < KEEP_MS ? { ...look, seen: Buffer.from(look.seen, 'base64') } : undefined
  } catch { return undefined }
}

const sameBox = (a, b) => ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) <= 2)
/** Why a click at this place is not what the agent means any more; undefined when it is. */
export function outdated(look, { windows, seen }, { x, y }, { width, height }) {
  if (!look) return undefined
  const then = under(look.windows, x, y), now = under(windows, x, y)
  if (then?.id !== now?.id) return now ? `another window is at this place now: "${now.title}"` : 'the window at this place is gone'
  if (then && !sameBox(then.at, now.at)) return `the window "${now.title}" has moved`
  if (sameAround(look.seen, seen, width, height, x, y)) return undefined
  const again = look.refused && Math.abs(look.refused.x - x) <= NEAR && Math.abs(look.refused.y - y) <= NEAR
  return again ? undefined : 'the screen has changed at this place since your last picture'
}
/** The same for keys and text, which go to the window in front. */
export function elsewhere(look, windows) {
  const then = look && front(look.windows), now = front(windows)
  if (!then || then.id === now?.id) return undefined
  return now ? `another window is in front now: "${now.title}" (${nameOf(now)})` : 'no window is open any more'
}

export const NOTHING = 'Nothing on the screen changed.'
/** What an action did, in words. */
export function told(before, after, { width, rows }) {
  const says = []
  const ids = (l) => new Set(l.map((w) => w.id))
  const old = ids(before.windows), now = ids(after.windows)
  for (const w of after.windows) if (!old.has(w.id)) says.push(`A window opened: ${nameOf(w)} "${w.title}".`)
  for (const w of before.windows) if (!now.has(w.id)) says.push(`A window is gone (closed or minimised): "${w.title}".`)
  if (says.length === 0 && front(before.windows)?.id !== front(after.windows)?.id) says.push(`Now in front: "${front(after.windows)?.title ?? ''}".`)
  if (says.length === 0 && changed(before.seen, after.seen, width, rows) === 0) says.push(NOTHING)
  return says.join(' ')
}
