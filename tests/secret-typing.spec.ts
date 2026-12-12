import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs shipped in the desktop image
import { activePageUrl, typeSecret } from '../images/sandbox-desktop/secret-typing.mjs'

type Result = { ok: boolean; text: string }
const run = typeSecret as (args: unknown, deps: { dir: string | undefined; type(value: string): Promise<void>; pageUrl?(): Promise<string | undefined> }) => Promise<Result>

describe('desktop type_secret', () => {
  it('types a granted secret and reports only its name and length', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'secrets-'))
    await writeFile(join(dir, 'SITE_PASSWORD'), 'hunter2-hunter2')
    await writeFile(join(dir, 'env'), "export SITE_PASSWORD='hunter2-hunter2'\n")
    const typed: string[] = []
    const r = await run({ name: 'SITE_PASSWORD' }, { dir, type: async (v) => { typed.push(v) } })
    expect(r).toEqual({ ok: true, text: 'Typed SITE_PASSWORD (15 characters).' })
    expect(typed).toEqual(['hunter2-hunter2'])
    expect(JSON.stringify(r)).not.toContain('hunter2')
  })

  it('refuses unknown names, listing the granted ones, and sessions without secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'secrets-'))
    await writeFile(join(dir, 'SITE_PASSWORD'), 'hunter2-hunter2')
    const never = async () => { throw new Error('must not type') }
    const unknown = await run({ name: 'OTHER' }, { dir, type: never })
    expect(unknown.ok).toBe(false)
    expect(unknown.text).toContain('Granted: SITE_PASSWORD')
    expect(unknown.text).not.toContain('hunter2')
    expect((await run({ name: '../x' }, { dir, type: never })).ok).toBe(false)
    const none = await run({ name: 'SITE_PASSWORD' }, { dir: join(dir, 'missing'), type: never })
    expect(none.ok).toBe(false)
    expect(none.text).toContain('no secrets')
  })

  async function loginDir() {
    const dir = await mkdtemp(join(tmpdir(), 'secrets-'))
    await writeFile(join(dir, 'HN_LOGIN'), 'pw-secret-1')
    await writeFile(join(dir, 'HN_LOGIN.username'), 'fakhrul')
    await writeFile(join(dir, 'HN_LOGIN.site'), 'news.ycombinator.com')
    await writeFile(join(dir, 'SITE_PASSWORD'), 'hunter2-hunter2')
    return dir
  }

  it('types a login username or password, checking the page site', async () => {
    const dir = await loginDir()
    const typed: string[] = []
    const type = async (v: string) => { typed.push(v) }
    const pageUrl = async () => 'https://news.ycombinator.com/login?goto=news'
    expect(await run({ name: 'HN_LOGIN', field: 'username' }, { dir, type, pageUrl })).toEqual({ ok: true, text: 'Typed HN_LOGIN username (7 characters).' })
    expect((await run({ name: 'HN_LOGIN' }, { dir, type, pageUrl })).text).toBe('Typed HN_LOGIN password (11 characters).')
    expect(typed).toEqual(['fakhrul', 'pw-secret-1'])
  })

  it('refuses a username on a value secret and a page on another site', async () => {
    const dir = await loginDir()
    const never = async () => { throw new Error('must not type') }
    const value = await run({ name: 'SITE_PASSWORD', field: 'username' }, { dir, type: never })
    expect(value.ok).toBe(false)
    expect(value.text).toContain('not a login')
    const wrong = await run({ name: 'HN_LOGIN' }, { dir, type: never, pageUrl: async () => 'https://example.com/login' })
    expect(wrong).toEqual({ ok: false, text: 'HN_LOGIN is for news.ycombinator.com; the page is example.com. Open news.ycombinator.com first.' })
    const evil = await run({ name: 'HN_LOGIN' }, { dir, type: never, pageUrl: async () => 'https://evilnews.ycombinator.com.example.com/' })
    expect(evil.ok).toBe(false)
    expect((await run({ name: 'HN_LOGIN', field: 'x' }, { dir, type: never })).ok).toBe(false)
  })

  it('types but says so when the page address cannot be read; reads the first page target', async () => {
    const dir = await loginDir()
    const r = await run({ name: 'HN_LOGIN' }, { dir, type: async () => undefined, pageUrl: async () => undefined })
    expect(r.ok).toBe(true)
    expect(r.text).toContain('could not be read')
    expect(await activePageUrl(async () => [{ type: 'service_worker', url: 'https://a.com/sw' }, { type: 'page', url: 'https://b.com/x' }, { type: 'page', url: 'https://c.com' }])).toBe('https://b.com/x')
    expect(await activePageUrl(async () => { throw new Error('down') })).toBeUndefined()
  })
})
