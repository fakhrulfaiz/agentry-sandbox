/** What a tool of `/mcp` is, and the small helpers all of them share. */
import type { SandboxApi } from '../client/index.ts'

export type Args = Record<string, unknown>

/** What a tool knows about the request besides its arguments: `page` is the address of the page for people. */
export interface Context { page: string }

export interface Tool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** The answer, as text or JSON; a `Shown` also has a picture. */
  run(api: SandboxApi, args: Args, context: Context): Promise<unknown>
}

/** An answer with a picture. */
export class Shown {
  constructor(readonly value: unknown, readonly image: { data: string; mimeType: string }) {}
}

export const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
export const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : [])
export const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false })
export const ID = { id: { type: 'string', description: 'The sandbox id (sbx_...), from sandbox_list or sandbox_create.' } }
