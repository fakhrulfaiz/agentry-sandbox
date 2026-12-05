// Screen server for the desktop sandbox on 0.0.0.0:6081:
//   GET  /screen.png   the screen now (PNG)
//   GET  /screen.json  { width, height }
//   GET  /stream.mjpg  live screen as multipart/x-mixed-replace JPEG (?fps= 1-15, default 10); one shared ffmpeg
//   GET  /control      { holder: 'person' | null, since, idle_timeout_seconds }
//   POST /control      { action: 'take' | 'release' } -> the state (taking renews; ends by itself after 120 s idle)
//   POST /input        a person taking control: { type: 'click', x, y, button?, double? } | { type: 'scroll', x, y, dy }
//                      | { type: 'move', x, y } | { type: 'down' | 'up', x, y, button? }
//                      | { type: 'type', text } | { type: 'key', key }   (xdotool, no shell; 204 when done;
//                      409 { error: 'not_in_control' } unless the person holds control)
//   POST /record/start?id=<id>   start a screen recording (409 if one runs) -> { id }   (127.0.0.1 only: the API runs curl here)
//   POST /record/stop             stop it -> { id, duration_seconds, size_bytes } (404 if none); pauses while a person has control
// Reached only through Agentry Sandbox's authenticated port relay (the API checks the sandbox is the caller's).
import { createServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { ID, createRecorder, isLoopback } from './recording.mjs'

const WIDTH = 1280
const HEIGHT = 800
const env = { ...process.env, DISPLAY: process.env.DISPLAY ?? ':99' }
const MAX_BODY = 4096
// xdotool key names and chords such as Return, BackSpace, ctrl+a, ctrl+shift+Tab.
const KEY = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+){0,3}$/

const run = (args) => new Promise((resolve, reject) => {
  execFile('xdotool', args, { env, timeout: 5000 }, (err) => (err ? reject(err) : resolve()))
})
const IDLE_SECONDS = 120
const control = { holder: null, since: 0, last: 0 }
const now = () => Math.floor(Date.now() / 1000)
function controlState() {
  if (control.holder && now() - control.last >= IDLE_SECONDS) control.holder = null
  return { holder: control.holder, since: control.holder ? control.since : null, idle_timeout_seconds: IDLE_SECONDS }
}
function takeControl() {
  if (!controlState().holder) { control.holder = 'person'; control.since = now() }
  control.last = now()
}

// One ffmpeg grabs the screen for every viewer and is stopped 10 s after the last one leaves.
const BOUNDARY = 'frame'
const viewers = new Set()
let ff = null
let stopTimer = null
function startGrab(fps) {
  const p = spawn('ffmpeg', ['-loglevel', 'error', '-f', 'x11grab', '-video_size', `${WIDTH}x${HEIGHT}`, '-framerate', String(fps),
    '-i', env.DISPLAY, '-q:v', '6', '-f', 'mpjpeg', '-boundary_tag', BOUNDARY, 'pipe:1'], { env, stdio: ['ignore', 'pipe', 'ignore'] })
  ff = p
  let buf = Buffer.alloc(0)
  p.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c])
    for (;;) {
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) break
      const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('latin1'))
      if (!m) { buf = Buffer.alloc(0); break }
      const total = end + 4 + Number(m[1])
      if (buf.length < total) break
      const part = Buffer.concat([buf.subarray(buf.indexOf(`--${BOUNDARY}`) < 0 ? 0 : buf.indexOf(`--${BOUNDARY}`), total), Buffer.from('\r\n')])
      buf = buf.subarray(total)
      for (const v of viewers) if (!v.writableNeedDrain) v.write(part)
    }
  })
  p.on('close', () => {
    if (ff === p) ff = null
    for (const v of viewers) v.end()
    viewers.clear()
  })
}
function addViewer(res, fps) {
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = null }
  viewers.add(res)
  if (!ff) startGrab(fps)
  res.on('close', () => {
    viewers.delete(res)
    if (viewers.size === 0 && !stopTimer) {
      stopTimer = setTimeout(() => { stopTimer = null; if (viewers.size === 0 && ff) ff.kill('SIGTERM') }, 10_000)
    }
  })
}

const recorder = createRecorder({ isControlled: () => controlState().holder !== null, display: env.DISPLAY, size: `${WIDTH}x${HEIGHT}` })
const jsonOut = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
async function record(req, res, path) {
  if (!isLoopback(req.socket.remoteAddress)) { res.writeHead(404).end(); return }
  if (req.method !== 'POST') { res.writeHead(405).end(); return }
  if (path === '/record/start') {
    const id = new URL(req.url, 'http://x').searchParams.get('id') ?? ''
    if (!ID.test(id)) { jsonOut(res, 400, { error: 'bad_id' }); return }
    if (!recorder.start(id)) { jsonOut(res, 409, { error: 'recording_running' }); return }
    jsonOut(res, 200, { id })
    return
  }
  const done = await recorder.stop()
  if (done) jsonOut(res, 200, done); else jsonOut(res, 404, { error: 'not_recording' })
}

const coord = (v, max) => (Number.isInteger(v) && v >= 0 && v < max ? v : null)

async function input(a) {
  if (a.type === 'click') {
    const x = coord(a.x, WIDTH); const y = coord(a.y, HEIGHT)
    const button = a.button === undefined ? 1 : a.button
    if (x === null || y === null || ![1, 2, 3].includes(button)) return false
    await run(['mousemove', String(x), String(y), 'click', ...(a.double === true ? ['--repeat', '2'] : []), String(button)])
    return true
  }
  if (a.type === 'move' || a.type === 'down' || a.type === 'up') {
    const x = coord(a.x, WIDTH); const y = coord(a.y, HEIGHT)
    const button = a.button === undefined ? 1 : a.button
    if (x === null || y === null || ![1, 2, 3].includes(button)) return false
    const tail = a.type === 'move' ? [] : [a.type === 'down' ? 'mousedown' : 'mouseup', String(button)]
    await run(['mousemove', String(x), String(y), ...tail])
    return true
  }
  if (a.type === 'scroll') {
    const x = coord(a.x, WIDTH); const y = coord(a.y, HEIGHT)
    if (x === null || y === null || !Number.isInteger(a.dy) || a.dy === 0 || Math.abs(a.dy) > 20) return false
    await run(['mousemove', String(x), String(y), 'click', '--repeat', String(Math.abs(a.dy)), a.dy > 0 ? '5' : '4'])
    return true
  }
  if (a.type === 'type') {
    if (typeof a.text !== 'string' || a.text.length === 0 || a.text.length > 1000) return false
    await run(['type', '--delay', '0', '--', a.text])
    return true
  }
  if (a.type === 'key') {
    if (typeof a.key !== 'string' || !KEY.test(a.key)) return false
    await run(['key', '--', a.key])
    return true
  }
  return false
}

function readBody(req, res, next) {
  const parts = []; let size = 0
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { res.writeHead(413).end(); req.destroy() } else parts.push(c) })
  req.on('end', () => {
    if (res.writableEnded) return
    let body
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { res.writeHead(400).end(); return }
    next(body)
  })
}

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0]
  if (path === '/record/start' || path === '/record/stop') { record(req, res, path).catch(() => { if (!res.headersSent) res.writeHead(500).end() }); return }
  if (path === '/control') {
    const json = () => res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(controlState()))
    if (req.method === 'GET') { json(); return }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    readBody(req, res, (body) => {
      if (body === null || typeof body !== 'object' || !['take', 'release'].includes(body.action)) { res.writeHead(400).end(); return }
      if (body.action === 'take') takeControl(); else control.holder = null
      json()
    })
    return
  }
  if (path === '/input') {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    readBody(req, res, async (body) => {
      if (!controlState().holder) { res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_in_control' })); return }
      try {
        const ok = body !== null && typeof body === 'object' && await input(body)
        if (ok) control.last = now()
        res.writeHead(ok ? 204 : 400).end()
      } catch {
        res.writeHead(503, { 'content-type': 'text/plain' }).end('input not available')
      }
    })
    return
  }
  if (req.method !== 'GET') { res.writeHead(405).end(); return }
  if (path === '/screen.json') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ width: WIDTH, height: HEIGHT }))
  } else if (path === '/stream.mjpg') {
    const q = new URL(req.url, 'http://x').searchParams.get('fps')
    const fps = q === null ? 10 : Number(q)
    if (!Number.isInteger(fps) || fps < 1 || fps > 15) { res.writeHead(400).end(); return }
    res.writeHead(200, { 'content-type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`, 'cache-control': 'no-store', connection: 'close' })
    addViewer(res, fps)
  } else if (path === '/screen.png') {
    execFile('import', ['-window', 'root', 'png:-'], { env, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 }, (err, png) => {
      if (err) { res.writeHead(503, { 'content-type': 'text/plain' }).end('screen not available'); return }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      res.end(png)
    })
  } else {
    res.writeHead(404).end()
  }
})
server.listen(6081, '0.0.0.0')
