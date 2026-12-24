// Puts the CUA driver (MIT, https://github.com/trycua/cua) into `driver/`, for the build: one fixed version, checked.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const VERSION = '0.85.0'
const ZIP_SHA256 = '6451f99e8b09de726c38bde5b7bf9def1e25d785f370dcdaad3c1452a96bd051'
const NAME = 'cua-driver.exe'
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'driver')
const mark = join(dir, 'VERSION')
const sha = (data) => createHash('sha256').update(data).digest('hex')
const get = async (url) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

/** One file of a zip, from its list of contents at the end. */
function unzip(zip, name) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]))
  let at = zip.readUInt32LE(end + 16)
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const [method, size, nameLength, extra, comment, local] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)]
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === name) {
      const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const data = zip.subarray(from, from + size)
      return method === 0 ? data : inflateRawSync(data)
    }
    at += 46 + nameLength + extra + comment
  }
  throw new Error(`${name} is not in the zip`)
}

const have = existsSync(mark) && existsSync(join(dir, NAME)) ? readFileSync(mark, 'utf8').trim() : ''
if (have === `${VERSION} ${existsSync(join(dir, NAME)) ? sha(readFileSync(join(dir, NAME))) : ''}`) console.log(`CUA driver ${VERSION} is there`)
else {
  const release = `cua-driver-rs-v${VERSION}`
  const zip = await get(`https://github.com/trycua/cua/releases/download/${release}/cua-driver-rs-${VERSION}-windows-x86_64-binary.zip`)
  if (sha(zip) !== ZIP_SHA256) throw new Error(`the download is not the CUA driver ${VERSION} that was checked: ${sha(zip)}`)
  const licence = await get(`https://raw.githubusercontent.com/trycua/cua/${release}/LICENSE.md`)
  const program = unzip(zip, NAME)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, NAME), program)
  writeFileSync(join(dir, 'LICENSE.md'), licence)
  writeFileSync(mark, `${VERSION} ${sha(program)}\n`)
  console.log(`CUA driver ${VERSION}: ${(program.length / 1e6).toFixed(0)} MB`)
}
