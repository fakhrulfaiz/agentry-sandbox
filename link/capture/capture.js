// Takes the picture of a window and makes it video. It runs in a hidden page, because only a page can do either.
const LARGEST = 1600
/** A whole picture is this much older than the last, at most, so that somebody who lost some sees it again soon. */
const WHOLE_MS = 10_000
/** A window in which nothing moves sends no pictures; a viewer who comes then gets the last one again. */
const STILL_MS = 250
const running = new Map()

async function choose(width, height, fps, bitrate) {
  const large = (width / 16) * (height / 16) > 8192
  for (const codec of [large ? 'avc1.42E033' : 'avc1.42E028', 'vp8']) {
    const config = { codec, width, height, bitrate, framerate: fps, latencyMode: 'realtime', ...(codec.startsWith('avc1') ? { avc: { format: 'annexb' } } : {}) }
    if ((await VideoEncoder.isConfigSupported(config).catch(() => undefined))?.supported) return config
  }
  throw new Error('no video format works here')
}

async function start(id, source, fps) {
  // A whole screen has small text, and is looked at large.
  const [largest, bitrate] = source.startsWith('screen:') ? [2560, 8_000_000] : [LARGEST, 5_000_000]
  const me = { over: false, whole: true, last: undefined, track: undefined, encoder: undefined }
  running.get(id)?.stop()
  let still
  me.stop = () => {
    if (me.over) return
    me.over = true
    clearInterval(still)
    me.track?.stop()
    if (me.encoder && me.encoder.state !== 'closed') me.encoder.close()
    me.last?.close()
    if (running.get(id) === me) running.delete(id)
  }
  running.set(id, me)
  const fail = (e) => {
    if (me.over) return
    me.stop()
    link.ended(id, String(e?.message ?? e))
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source, maxWidth: largest, maxHeight: largest, maxFrameRate: fps } },
    })
    me.track = stream.getVideoTracks()[0]
    if (me.over) return me.track.stop()
    me.track.onended = () => fail('ended')
    let size = ''
    let wholeAt = 0
    let sentAt = 0
    const encode = (frame) => {
      if (me.encoder.encodeQueueSize > 2) return
      const now = performance.now()
      const keyFrame = me.whole || now - wholeAt > WHOLE_MS
      if (keyFrame) wholeAt = now
      me.whole = false
      sentAt = now
      me.encoder.encode(frame, { keyFrame })
    }
    still = setInterval(() => {
      if (!me.whole || !me.last || !me.encoder || performance.now() - sentAt < STILL_MS) return
      const again = new VideoFrame(me.last, { timestamp: Math.round(performance.now() * 1000) })
      encode(again)
      again.close()
    }, STILL_MS)
    const frames = new MediaStreamTrackProcessor({ track: me.track }).readable.getReader()
    for (;;) {
      const { value: raw, done } = await frames.read()
      if (done) return fail('ended')
      if (me.over) return raw.close()
      const width = raw.displayWidth & ~1
      const height = raw.displayHeight & ~1
      if (width < 2 || height < 2) {
        raw.close()
        continue
      }
      // One clock for new pictures and for repeated ones.
      const frame = new VideoFrame(raw, { timestamp: Math.round(performance.now() * 1000) })
      raw.close()
      if (size !== `${width}x${height}`) {
        size = `${width}x${height}`
        const config = await choose(width, height, fps, bitrate)
        if (me.over) return frame.close()
        if (me.encoder) me.encoder.close()
        me.encoder = new VideoEncoder({
          output: (chunk) => {
            if (me.over) return
            const data = new Uint8Array(chunk.byteLength)
            chunk.copyTo(data)
            link.picture(id, chunk.type === 'key', chunk.timestamp, data)
          },
          error: fail,
        })
        me.encoder.configure(config)
        me.whole = true
        link.video(id, { codec: config.codec, width, height })
      }
      me.last?.close()
      me.last = frame
      encode(frame)
    }
  } catch (e) {
    fail(e)
  }
}

link.on('start', (id, source, fps) => void start(id, source, fps))
link.on('end', (id) => running.get(id)?.stop())
link.on('whole', (id) => {
  const r = running.get(id)
  if (r) r.whole = true
})
