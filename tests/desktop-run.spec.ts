import { execFile } from 'node:child_process'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'

/** A desktop's browser and image tools, as far as `desktop-run.mjs` asks them. Buttons are 100x20 at (50, 40 * number). */
let dir: string
let web: http.Server
let holder: string | null
let page: { loader: string; names: string[]; focus: boolean; covered: boolean; asked: string[]; lost: number }
const SCRIPT = new URL('../src/mcp/desktop-run.mjs', import.meta.url).pathname

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'run-'))
  holder = null
  page = { loader: 'L1', names: ['Save', 'Remove', 'Remove'], focus: true, covered: false, asked: [], lost: 0 }
  // The image's tools: every call is noted in the picture it gives back.
  writeFileSync(join(dir, 'server.mjs'), `import { createInterface } from 'node:readline'
    const did = [], APP = process.env.APP === '1'
    let looked = process.env.SCROLLED !== '1'
    createInterface({ input: process.stdin }).on('line', (l) => { const { id, params: { name, arguments: a } } = JSON.parse(l)
      if (a.key === 'bad') return console.log(JSON.stringify({ id, result: { isError: true, content: [{ type: 'text', text: 'Invalid arguments' }] } }))
      if (name === 'read') return console.log(JSON.stringify({ id, result: APP ? { content: [{ type: 'text', text: 'w1 app' }], _meta: { browser: false } } : { content: [{ type: 'text', text: 'The browser is in front.\\n\\nOther windows: w2 "a.txt"' }], _meta: { browser: true } } }))
      if (!APP && (a.name || a.part)) return console.log(JSON.stringify({ id, result: { isError: true, content: [{ type: 'text', text: 'The browser is in front.' }], _meta: { browser: true } } }))
      if (a.x === 999) return console.log(JSON.stringify({ id, result: { isError: true, content: [{ type: 'text', text: 'Not done: changed.' }, { type: 'image', data: '["now"]', mimeType: 'image/jpeg' }] } }))
      if (name === 'screenshot') looked = true
      if (name === 'click' && !looked) return console.log(JSON.stringify({ id, result: { isError: true, content: [{ type: 'text', text: 'Not done: the screen has changed at this place' }] } }))
      if (name !== 'screenshot') did.push([name, a, 'AGENTRY_JOB' in process.env])
      console.log(JSON.stringify({ id, result: { content: [{ type: 'image', data: JSON.stringify(did), mimeType: 'image/jpeg' }] } })) })`)
  web = http.createServer((req, res) => {
    const { port } = web.address() as AddressInfo
    res.end(JSON.stringify(req.url === '/control' ? { holder } : [{ id: 'T', type: 'page', url: 'http://a.test/', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/T` }]))
  })
  new WebSocketServer({ server: web }).on('connection', (ws) => ws.on('message', (data) => {
    const { id, method, params } = JSON.parse(String(data)) as { id: number; method: string; params: { backendNodeId: number; functionDeclaration: string } }
    page.asked.push(method)
    const y = 40 * params.backendNodeId
    const answers: Record<string, () => unknown> = {
      'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'F', loaderId: page.loader } } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 7 }),
      'Runtime.evaluate': () => ({ result: { value: { x: 10, y: 20, ow: 1000, oh: 700, iw: 500, ih: 300, scale: 2, seen: true, focus: page.focus, title: 'Shop', url: 'http://a.test/' } } }),
      'Page.bringToFront': () => ({}),
      'Accessibility.getFullAXTree': () => ({ nodes: [{ nodeId: '0', role: { value: 'RootWebArea' }, childIds: page.names.map((_, i) => String(i + 1)) }, ...page.names.map((name, i) => ({ nodeId: String(i + 1), parentId: '0', backendDOMNodeId: i + 1, role: { value: 'button' }, name: { value: name } }))] }),
      'DOM.scrollIntoViewIfNeeded': () => ({}),
      'DOM.focus': () => ({}),
      'DOM.getContentQuads': () => ({ quads: [[50, y, 150, y, 150, y + 20, 50, y + 20]] }),
      'DOM.resolveNode': () => ({ object: { objectId: 'O' } }),
      'Runtime.callFunctionOn': () => ({ result: { value: params.functionDeclaration.includes('return this.nodeType') ? page.lost-- > 0 : !page.covered } }),
    }
    ws.send(JSON.stringify({ id, result: answers[method]!() }))
  }))
  await new Promise<void>((done) => web.listen(0, '127.0.0.1', done))
})
afterEach(() => { web.closeAllConnections(); web.close(); rmSync(dir, { recursive: true, force: true }) })

const run = async (steps: unknown[], picture = true) => {
  const at = `http://127.0.0.1:${(web.address() as AddressInfo).port}`
  const job = Buffer.from(JSON.stringify({ steps, picture, server: join(dir, 'server.mjs'), devtools: at, control: `${at}/control` })).toString('base64')
  const out = await new Promise<string>((done, fail) => execFile(process.execPath, [SCRIPT], { env: { ...process.env, AGENTRY_JOB: job } }, (e, stdout) => (e ? fail(e) : done(stdout))))
  const { image, ...rest } = JSON.parse(out) as { problem?: string; note?: string; text?: string; image?: { data: string } }
  return { ...rest, did: JSON.parse(image?.data ?? '[]') as unknown[] }
}

it('clicks the middle of a part, by its name or its mark, where it is on the screen', async () => {
  // 500 points wide at scale 2 is the whole window; 100 pixels above the page are the browser's own.
  expect((await run([{ do: 'click', name: ' save ' }])).did).toEqual([['click', { x: 10 + 200, y: 20 + 100 + 100 }, false]])
  const mark = /\[(3-\w+)\] button "Remove"/.exec((await run([{ do: 'read' }], false)).text!)![1]!
  expect((await run([{ do: 'click', part: mark, button: 3 }])).did).toEqual([['click', { x: 210, y: 380, button: 3 }, false]])
  page.loader = 'L2'
  expect((await run([{ do: 'click', part: mark }])).problem).toContain('Another page')
})

it('looks again before it clicks a part, because the page may have been scrolled to it', async () => {
  process.env.SCROLLED = '1'
  try {
    expect((await run([{ do: 'click', name: 'Save' }])).did).toHaveLength(1)
    // A position counts for the picture the agent saw, so nothing new is looked at for it.
    expect((await run([{ do: 'click', x: 5, y: 5 }])).problem).toContain('changed at this place')
  } finally { delete process.env.SCROLLED }
})

it('types only when the field took the focus: when an open list took the click, the field gets it directly', async () => {
  page.lost = 1
  expect((await run([{ do: 'type', name: 'Save', text: 'x' }])).did.map((d) => (d as string[])[0])).toEqual(['click', 'type'])
  expect(page.asked).toContain('DOM.focus')
  page.lost = 2
  expect((await run([{ do: 'type', name: 'Save', text: 'x' }])).problem).toContain('nothing was typed')
})

it('clicks nothing when the name is not clear, something lies over it, another window is in front, or the person has control', async () => {
  expect((await run([{ do: 'click', name: 'Remove' }])).problem).toMatch(/2 parts have this name.*2-\w+ .*3-\w+ /)
  expect((await run([{ do: 'click', name: 'Pay' }])).problem).toContain('Nothing on this page')
  page.covered = true
  expect((await run([{ do: 'click', name: 'Save' }])).problem).toContain('lies over')
  page.focus = false
  expect((await run([{ do: 'click', name: 'Save' }])).problem).toContain('Another window')
  holder = 'person'
  page.asked = []
  expect((await run([{ do: 'click', name: 'Save' }])).problem).toContain('person has control')
  expect(page.asked).toEqual([])
})

it('does steps in order and says where they ended', async () => {
  const r = await run([{ do: 'type', name: 'Save', text: 'a', replace: true }, { do: 'wait', ms: 1 }, { do: 'key', key: 'bad' }, { do: 'key', key: 'Return' }])
  expect(r.did.map((d) => (d as unknown[])[0])).toEqual(['click', 'key', 'type'])
  expect(r.note).toBe('Only the first 2 of 4 steps were done. Step 3: Invalid arguments')
  expect((await run([{ do: 'key', key: 'bad' }])).problem).toBe('Invalid arguments')
})

it('leaves the parts of another app to the image, and comes back with the picture when a place has changed', async () => {
  expect((await run([{ do: 'read' }], false)).text).toMatch(/button "Save"[\s\S]*Other windows: w2 "a.txt"/)
  process.env.APP = '1'
  try {
    expect((await run([{ do: 'read' }], false)).text).toBe('w1 app')
    expect((await run([{ do: 'type', part: 'w1000003-4f2a91bc', text: 'a' }, { do: 'click', name: 'Save' }])).did.map((d) => (d as unknown[]).slice(0, 2))).toEqual([['click', { part: 'w1000003-4f2a91bc' }], ['type', { text: 'a' }], ['click', { name: 'Save' }]])
    expect(page.asked).not.toContain('Page.bringToFront')
  } finally { delete process.env.APP }
  expect(await run([{ do: 'click', x: 999, y: 1 }])).toEqual({ problem: 'Not done: changed.', did: ['now'] })
})
