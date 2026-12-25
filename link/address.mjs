// The address of an Agentry Sandbox. The key goes along with every connection, so it must not travel in the clear:
// https, or http on this very computer.
const HERE = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** @param {string} text @returns {{ origin: string } | { problem: string }} */
export function serviceAddress(text) {
  const typed = String(text ?? '').trim()
  let url
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `${/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(typed) ? 'http' : 'https'}://${typed}`)
  } catch {
    return { problem: 'This is not an address. It looks like http://127.0.0.1:3090.' }
  }
  if (url.username || url.password) return { problem: 'Leave the name and password out of the address.' }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && HERE.has(url.hostname))) return { origin: url.origin }
  if (url.protocol === 'http:') return { problem: 'Another computer needs an address that starts with https.' }
  return { problem: 'The address must start with https.' }
}
