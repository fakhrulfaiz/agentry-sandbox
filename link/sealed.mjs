// What the page and Agentry Link say to each other while a person controls a window by hand. The service carries it, but
// cannot read, change, add or repeat any of it. This one file runs on both sides, with WebCrypto.
//
//   page  hi   a promise: the hash of its key and a random value
//   app   app  its own key and random value
//   page  me   the key and value it promised, and "take" sealed with what both now share
//
// The app then says "ask" when it asks its person, or "no"; all the rest is sealed. Both have the same six digits. Because the page has to promise its key first, somebody in between has one guess
// in a million at digits that match on both screens. The key of a browser cannot be copied out of it, and whoever cannot
// seal does not have it: that is the signature.
const CURVE = { name: 'ECDH', namedCurve: 'P-256' }
const RANDOM_BYTES = 32
const text = new TextEncoder()
const b64 = (data) => btoa(String.fromCharCode(...new Uint8Array(data)))
const bytes = (value, length) => {
  const data = Uint8Array.from(atob(typeof value === 'string' ? value : '?'), (c) => c.charCodeAt(0))
  if (length !== undefined && data.length !== length) throw new Error('length')
  return data
}
const join = (...parts) => new Uint8Array(parts.flatMap((p) => [...p]))
const sha = async (...parts) => new Uint8Array(await crypto.subtle.digest('SHA-256', join(...parts)))
const KEY_BYTES = 65

/** A key that cannot be copied out of where it was made. */
export const makeKey = () => crypto.subtle.generateKey(CURVE, false, ['deriveBits'])
const publicOf = async (key) => new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))
const promise = (key, random) => sha(text.encode('agentry-link promise'), key, random)

async function shared(mine, theirs, about, window) {
  const other = await crypto.subtle.importKey('raw', theirs, CURVE, false, [])
  const secret = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: other }, mine.privateKey, 256), 'HKDF', false, ['deriveKey'])
  // The window is part of the keys, so the service cannot turn control to another one.
  const side = (who) => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: about, info: text.encode(`agentry-link ${who} ${window}`) }, secret, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const digits = new DataView((await sha(text.encode('agentry-link number'), about)).buffer).getBigUint64(0) % 1_000_000n
  return { page: await side('page'), app: await side('app'), number: String(digits).padStart(6, '0').replace(/^.../, '$& ') }
}
const counter = (n) => {
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setBigUint64(4, BigInt(n))
  return iv
}
/** Each message has the next number, so one that is missing, old or out of order cannot be opened. */
function channel(out, into) {
  let sent = 0
  let got = 0
  return {
    async seal(value) {
      const iv = counter(sent++)
      return { t: 'x', d: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, out, text.encode(JSON.stringify(value)))) }
    },
    async open(message) {
      if (message?.t !== 'x') throw new Error('not sealed')
      return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: counter(got++) }, into, bytes(message.d))))
    },
  }
}

/** The page's side. `hi` goes out first; `answer` takes what the app says to it. */
export async function pageSide(key, window) {
  const mine = await publicOf(key)
  const random = crypto.getRandomValues(new Uint8Array(RANDOM_BYTES))
  return {
    hi: { t: 'hi', promise: b64(await promise(mine, random)) },
    async answer(app) {
      const theirs = bytes(app.key, KEY_BYTES)
      const s = await shared(key, theirs, await sha(mine, theirs, random, bytes(app.random, RANDOM_BYTES)), window)
      const c = channel(s.page, s.app)
      return { ...c, number: s.number, me: { t: 'me', key: b64(mine), random: b64(random), take: await c.seal({ k: 'take' }) } }
    },
  }
}

/** The app's side of the same. `check` throws when the page is not who it promised to be. */
export async function appSide(key, window, hi) {
  const promised = bytes(hi.promise, 32)
  const mine = await publicOf(key)
  const random = crypto.getRandomValues(new Uint8Array(RANDOM_BYTES))
  return {
    app: { t: 'app', key: b64(mine), random: b64(random) },
    async check(me) {
      const theirs = bytes(me.key, KEY_BYTES)
      const their = bytes(me.random, RANDOM_BYTES)
      if ((await promise(theirs, their)).some((b, i) => b !== promised[i])) throw new Error('not the key it promised')
      const s = await shared(key, theirs, await sha(theirs, mine, their, random), window)
      const c = channel(s.app, s.page)
      if ((await c.open(me.take)).k !== 'take') throw new Error('take')
      return { ...c, number: s.number, who: b64(theirs) }
    },
  }
}
