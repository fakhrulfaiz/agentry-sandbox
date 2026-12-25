// Makes the picture an agent gets: smaller, and as JPEG.
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

/** @param {Buffer} png @param {number} largest @returns {{ data: string, width: number, height: number, from: { width: number, height: number } }} */
export function toPicture(png, largest) {
  const { width: w, height: h, data } = PNG.sync.read(png)
  const shrink = Math.min(1, largest / Math.max(w, h))
  const width = Math.max(1, Math.round(w * shrink))
  const height = Math.max(1, Math.round(h * shrink))
  const out = Buffer.alloc(width * height * 4, 255)
  // Each new point is the middle of the points it covers, or thin letters would be lost. The round corners of a window have
  // no colour of their own: they become white.
  for (let y = 0; y < height; y++) {
    const top = Math.floor((y * h) / height)
    const bottom = Math.max(top + 1, Math.floor(((y + 1) * h) / height))
    for (let x = 0; x < width; x++) {
      const left = Math.floor((x * w) / width)
      const right = Math.max(left + 1, Math.floor(((x + 1) * w) / width))
      let r = 0, g = 0, b = 0
      for (let j = top; j < bottom; j++) {
        for (let i = left; i < right; i++) {
          const at = (j * w + i) * 4
          const a = data[at + 3]
          r += data[at] * a + 255 * (255 - a)
          g += data[at + 1] * a + 255 * (255 - a)
          b += data[at + 2] * a + 255 * (255 - a)
        }
      }
      const n = (bottom - top) * (right - left) * 255
      const to = (y * width + x) * 4
      out[to] = r / n
      out[to + 1] = g / n
      out[to + 2] = b / n
    }
  }
  return { data: jpeg.encode({ data: out, width, height }, 80).data.toString('base64'), width, height, from: { width: w, height: h } }
}
