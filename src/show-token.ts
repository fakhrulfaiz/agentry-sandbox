/** `pnpm show-token`: prints the key to sign in with at the page of `pnpm standalone`, and makes it when there is none. With `--agent`, the one for programs and agents. */
import { keysFile } from './keys-file.ts'

const { keys } = keysFile()
console.log(process.argv.includes('--agent') ? keys.key : keys.admin_key)
