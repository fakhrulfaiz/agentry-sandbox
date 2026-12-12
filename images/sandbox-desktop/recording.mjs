// Screen recording for the desktop sandbox ("Replay"): the recorder screen-server runs, and the steps writer desktop-mcp and
// secret-typing use. Files live in /home/agent/.agentry-recordings: <id>.mp4 and <id>.steps.jsonl, one JSON line per action:
// { t: seconds on the video's timeline (1 decimal), kind: click|type|key|scroll|open|secret|control, text, x?, y? }.
// /tmp/agentry-recording.json ({ id, startedAt, pausedMs }) says which recording is active; pausedMs is the time already
// cut out while the person had control, so a step's t matches the video. Typed text is never written, only its length.
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'

export const DIR = '/home/agent/.agentry-recordings'
export const ACTIVE = '/tmp/agentry-recording.json'
export const ID = /^[A-Za-z0-9_-]{1,64}$/
export const MAX_SECONDS = 30 * 60
export const MAX_BYTES = 300 * 1024 * 1024
const KEEP_MS = 7 * 24 * 3600 * 1000

/** Whether the socket's peer is this container itself (the record endpoints are for the API's `curl` inside it only). */
export function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Appends one step to the active recording's steps file; does nothing when no recording is active. Never throws. */
export function recordStep(step, { active = ACTIVE, dir = DIR, now = Date.now } = {}) {
  try {
    const a = JSON.parse(readFileSync(active, 'utf8'))
    if (!ID.test(a.id)) return
    const t = Math.max(0, Math.round((now() - a.startedAt - (a.pausedMs ?? 0)) / 100) / 10)
    const line = { t, kind: step.kind, text: String(step.text).slice(0, 200) }
    if (Number.isInteger(step.x) && Number.isInteger(step.y)) { line.x = step.x; line.y = step.y }
    appendFileSync(`${dir}/${a.id}.steps.jsonl`, `${JSON.stringify(line)}\n`)
  } catch { /* no recording, or it ended */ }
}

/** "host/path" of a URL without scheme, query or fragment; undefined when it is not an address. */
export function openedText(url) {
  try {
    const u = new URL(url)
    return `Opened ${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch { return undefined }
}

const run = (cmd, args) => new Promise((resolve) => {
  const p = spawn(cmd, args, { stdio: 'ignore' })
  p.on('error', () => resolve(1))
  p.on('close', (code) => resolve(code ?? 1))
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fileSize = (f) => { try { return statSync(f).size } catch { return 0 } }

/** Stops an ffmpeg gracefully: `q` on stdin, then SIGINT, then SIGKILL; resolves when it has exited. */
function stopFfmpeg(p) {
  return new Promise((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) { resolve(); return }
    p.once('close', () => { clearTimeout(t1); clearTimeout(t2); resolve() })
    const t1 = setTimeout(() => p.kill('SIGINT'), 4000)
    const t2 = setTimeout(() => p.kill('SIGKILL'), 8000)
    try { p.stdin.write('q'); p.stdin.end() } catch { p.kill('SIGINT') }
  })
}

/**
 * The recorder. `isControlled()` says whether the person holds the control lease: while it does, no frames are recorded
 * (ffmpeg is stopped and a new segment starts when control ends; stop joins the segments with the concat demuxer).
 */
export function createRecorder({ isControlled, display, size, dir = DIR, active = ACTIVE, now = Date.now }) {
  let rec = null
  const segPath = (r, n) => `${dir}/${r.id}${n === 0 ? '' : `.seg${n}`}.mp4`
  const startSegment = (r) => {
    const out = segPath(r, r.segments.length)
    r.segments.push(out)
    r.ff = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-video_size', size, '-framerate', '5', '-i', display,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '32', '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov', out],
    { env: { ...process.env, DISPLAY: display }, stdio: ['pipe', 'ignore', 'ignore'] })
    r.ff.on('error', () => undefined)
    r.segStart = now()
  }
  const writeActive = (r) => writeFileSync(active, JSON.stringify({ id: r.id, startedAt: r.startedAt, pausedMs: r.pausedMs }))
  // The control step sits where the gap starts on the video's timeline.
  const step = (r, text) => {
    const t = Math.max(0, Math.round(((r.pausedAt || now()) - r.startedAt - r.pausedMs) / 100) / 10)
    appendFileSync(`${dir}/${r.id}.steps.jsonl`, `${JSON.stringify({ t, kind: 'control', text })}\n`)
  }
  const recordedMs = (r) => r.doneMs + (r.ff ? now() - r.segStart : 0)
  const totalBytes = (r) => r.segments.reduce((n, f) => n + fileSize(f), 0)

  async function tick() {
    const r = rec
    if (!r || r.busy) return
    r.busy = true
    try {
      const held = isControlled()
      if (held && r.ff) {
        const ff = r.ff
        r.doneMs += now() - r.segStart
        r.ff = null
        r.pausedAt = now()
        await stopFfmpeg(ff)
      } else if (!held && !r.ff && r.pausedAt) {
        const gap = now() - r.pausedAt
        step(r, `You took control for ${Math.max(1, Math.round(gap / 1000))} s`)
        // The gap is cut from the timeline, so later steps line up with the video.
        r.pausedMs += gap
        r.pausedAt = 0
        writeActive(r)
        startSegment(r)
      }
      if (rec === r && (recordedMs(r) >= MAX_SECONDS * 1000 || totalBytes(r) >= MAX_BYTES)) { r.busy = false; await stop(); return }
    } finally { if (rec === r) r.busy = false }
  }

  function cleanOld() {
    try {
      for (const f of readdirSync(dir)) {
        try { if (now() - statSync(`${dir}/${f}`).mtimeMs > KEEP_MS) unlinkSync(`${dir}/${f}`) } catch { /* gone */ }
      }
    } catch { /* no folder yet */ }
  }

  function start(id) {
    if (rec) return false
    mkdirSync(dir, { recursive: true })
    cleanOld()
    const r = { id, startedAt: now(), pausedMs: 0, pausedAt: 0, doneMs: 0, segments: [], ff: null, segStart: 0, busy: false, timer: null }
    writeFileSync(`${dir}/${id}.steps.jsonl`, '')
    writeActive(r)
    // A person already in control when it starts: begin paused, so none of their screen is recorded.
    if (isControlled()) r.pausedAt = now(); else startSegment(r)
    r.timer = setInterval(() => { tick().catch(() => undefined) }, 500)
    rec = r
    return true
  }

  async function stop() {
    const r = rec
    if (!r) return null
    rec = null
    clearInterval(r.timer)
    while (r.busy) await sleep(50)
    if (r.pausedAt) { step(r, `You took control for ${Math.max(1, Math.round((now() - r.pausedAt) / 1000))} s`); r.pausedAt = 0 }
    const ms = recordedMs(r)
    if (r.ff) await stopFfmpeg(r.ff)
    rmSync(active, { force: true })
    const main = `${dir}/${r.id}.mp4`
    const parts = r.segments.filter((f) => fileSize(f) > 0)
    if (parts.length > 1) {
      const list = `${dir}/${r.id}.concat.txt`
      const joined = `${dir}/${r.id}.joined.mp4`
      writeFileSync(list, parts.map((f) => `file '${f}'\n`).join(''))
      const code = await run('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined])
      if (code === 0 && fileSize(joined) > 0) renameSync(joined, main)
      rmSync(joined, { force: true })
      rmSync(list, { force: true })
      for (const f of r.segments) if (f !== main) rmSync(f, { force: true })
    }
    return { id: r.id, duration_seconds: Math.round(ms / 1000), size_bytes: fileSize(main) }
  }

  return { start, stop, get active() { return rec !== null } }
}
