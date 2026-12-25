// GNOME asks the person once whether keys and the mouse may be used ("Remote Desktop"), and the driver keeps the answer in
// a file. Clicking a button and filling a field work without it. This stands between acting.mjs and the driver.
import { Refused } from '../acting.mjs'
import { translate } from './parts.mjs'

const ASK = 'Keys and the mouse are not allowed on that computer yet. Ask the person to type k in Agentry Link and allow it. Until then use part numbers: clicking a part and typing into a field work.'

/** @param {{ driver: { call(name: string, args: object): Promise<any>, stop(): void }, allowed(): boolean }} o */
export function createAllowed({ driver, allowed }) {
  return {
    async call(name, args) {
      const front = args.delivery_mode === 'foreground'
      // Without this the driver opens the question in the middle of the work, and hangs until it is answered.
      if (front && !allowed()) throw new Refused(ASK)
      const r = await driver.call(name, args)
      if (front && r.isError && /foreground_timeout|libei worker/.test(r.content?.map((c) => c.text).join(' ') ?? '')) {
        driver.stop()
        throw new Refused(ASK)
      }
      const tree = r.structuredContent?.tree_markdown
      return typeof tree === 'string' ? { ...r, structuredContent: { ...r.structuredContent, tree_markdown: translate(tree) } } : r
    },
    stop: () => driver.stop(),
  }
}
