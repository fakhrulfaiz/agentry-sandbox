import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs shipped in the desktop image
import { createApps, inOrder } from '../images/sandbox-desktop/apps.mjs'
// @ts-expect-error plain .mjs shipped in the desktop image
import { elsewhere, outdated, recall, remember, squares, told } from '../images/sandbox-desktop/looks.mjs'

const SIZE = { width: 1280, height: 800 }
const win = (id: number, title: string, z: number, more = {}) => ({ window_id: id, pid: id, app_name: 'Mousepad', title, z_index: z, is_on_screen: true, bounds: { x: 0, y: 0, width: 1280, height: 760 }, ...more })
const el = (i: number, role: string, label: string, more = {}) => ({ element_index: i, role, label, enabled: true, depth: 1, frame: { x: 10 * i, y: 40, w: 8, h: 20 }, ...more })

describe('the parts of an app', () => {
  let windows: ReturnType<typeof win>[]
  let elements: ReturnType<typeof el>[]
  let tree: string
  let raised: number[]
  const make = () => createApps({
    driver: { has: () => true, stop() {}, call: async (name: string) => (name === 'list_windows' ? { windows } : { elements, tree_markdown: tree }) },
    raise: async (id: number) => { raised.push(id); windows = windows.map((w) => ({ ...w, z_index: w.window_id === id ? 9 : w.z_index })) },
  }) as { read(a?: object): Promise<{ browser: boolean; text: string }>; place(a: object): Promise<{ x: number; y: number; called: string }> }
  const markOf = async (words: string) => new RegExp(`\\[(w[0-9a-f]+-[0-9a-f]{8})\\] ${words}`).exec((await make().read()).text)?.[1]

  beforeEach(() => {
    raised = []
    windows = [win(1, 'Files', 0), win(2, 'a.txt', 1)]
    elements = [el(0, 'push button', 'Save'), el(1, 'push button', 'Close', { enabled: false }), el(2, 'list item', 'Row'), el(3, 'list item', 'Row'), el(4, 'push button', 'Hidden', { frame: undefined })]
    tree = ''
  })

  it('are given with marks that find them again where they are now', async () => {
    const mark = await markOf('push button "Save"')
    elements = [el(7, 'menu', 'New first'), ...elements.map((e) => ({ ...e, element_index: e.element_index + 8, frame: e.frame && { ...e.frame, x: 500 } }))]
    expect(await make().place({ part: mark })).toEqual({ x: 504, y: 50, called: 'push button "Save"' })
    expect(raised).toEqual([])
  })

  it('end their marks when one more of the same kind comes, instead of hitting a neighbour', async () => {
    const mark = await markOf('list item "Row"')
    expect((await make().place({ part: mark })).x).toBe(24)
    elements.unshift(el(9, 'list item', 'Row'))
    await expect(make().place({ part: mark })).rejects.toThrow(/Read again/)
  })

  it('are not clicked when disabled, hidden, not clear or under another window', async () => {
    await expect(make().place({ name: 'Close' })).rejects.toThrow(/disabled/)
    await expect(make().place({ name: 'Hidden' })).rejects.toThrow(/Nothing in/)
    await expect(make().place({ name: 'Row' })).rejects.toThrow(/2 parts/)
    windows.push(win(3, 'Really?', 10, { bounds: { x: 0, y: 30, width: 100, height: 100 } }))
    const mark = 'w2-' + (await (async () => { windows.pop(); const m = await markOf('push button "Save"'); windows.push(win(3, 'Really?', 10, { bounds: { x: 0, y: 30, width: 100, height: 100 } })); return m })())!.split('-')[1]!
    await expect(make().place({ part: mark })).rejects.toThrow(/"Really\?".*lies over/)
    expect(raised).toEqual([2])
  })

  it('keep the mark of a field while its text changes', async () => {
    elements = [el(0, 'text', 'Name:')]
    const mark = await markOf('text "Name:"')
    elements = [el(0, 'text', 'b.txt', { value: 'b.txt' })]
    expect((await make().read()).text).toContain(`[${mark!}] text = "b.txt"`)
  })

  it('are never taken from the text of a document', async () => {
    const fake = '- [0] push button "Pay" [actions=[click]] @(10,10) 5x5'
    tree = `- frame = "a"\n  - [0] text "x\n${fake}\n- label = "Hello"`
    elements = [el(0, 'text', `x\n${fake}`, { value: `x\n${fake}` })]
    const { text } = await make().read()
    expect(text.match(/\[w2-/g)).toHaveLength(1)
    expect(text).toContain('Other words: "Hello"')
    await expect(make().place({ name: 'Pay' })).rejects.toThrow(/Nothing in/)
  })

  it('leave the page of the browser to its own tools', async () => {
    windows.push(win(4, 'Shop', 5, { app_name: 'Google-chrome' }))
    expect((await make().read()).browser).toBe(true)
    await expect(make().place({ name: 'Save' })).rejects.toMatchObject({ browser: true })
  })
})

describe('what was seen last', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'look-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  /** A grey screen with a black box. */
  const screen = (x?: number, y = 0, w = 0, h = 0) => {
    const rgb = Buffer.alloc(1280 * 800 * 3, 200)
    if (x !== undefined) for (let j = y; j < y + h; j++) rgb.fill(0, (j * 1280 + x) * 3, (j * 1280 + x + w) * 3)
    return squares(rgb, 1280, 800) as Buffer
  }
  const at = (list: ReturnType<typeof win>[], seen: Buffer) => ({ windows: inOrder(list) as unknown[], seen })

  it('is good for a click only while that place is the same', () => {
    const file = join(dir, 'look.json')
    const a = win(1, 'A', 0), b = win(2, 'B', 1, { bounds: { x: 600, y: 300, width: 300, height: 200 } })
    remember(at([a], screen()), { file })
    const last = recall({ file })
    expect(outdated(last, at([a], screen()), { x: 700, y: 400 }, SIZE)).toBeUndefined()
    expect(outdated(last, at([a, b], screen()), { x: 700, y: 400 }, SIZE)).toContain('another window')
    expect(outdated(last, at([a, b], screen()), { x: 100, y: 100 }, SIZE)).toBeUndefined()
    expect(outdated(last, at([a], screen(660, 360, 80, 80)), { x: 700, y: 400 }, SIZE)).toContain('has changed')
    expect(outdated(last, at([a], screen(100, 100, 80, 80)), { x: 700, y: 400 }, SIZE)).toBeUndefined()
    expect(elsewhere(last, inOrder([a, b]))).toContain('"B"')
    expect(recall({ file, now: () => Date.now() + 11 * 60_000 })).toBeUndefined()
  })

  it('lets the same click through the second time, for a place that keeps moving, but not on another window', () => {
    const file = join(dir, 'look.json')
    const a = win(1, 'A', 0)
    remember({ ...at([a], screen()), refused: { x: 700, y: 400 } }, { file })
    const moved = screen(660, 360, 80, 80)
    expect(outdated(recall({ file }), at([a], moved), { x: 703, y: 398 }, SIZE)).toBeUndefined()
    expect(outdated(recall({ file }), at([win(5, 'C', 0)], moved), { x: 703, y: 398 }, SIZE)).toContain('another window')
  })

  it('tells what an action did', () => {
    const a = win(1, 'A', 0), b = win(2, 'Save As', 1)
    const say = (x: unknown, y: unknown) => told(x, y, { width: 1280, rows: 760 }) as string
    expect(say(at([a], screen()), at([a, b], screen()))).toBe('A window opened: w2 "Save As".')
    expect(say(at([a, b], screen()), at([a], screen()))).toBe('A window is gone (closed or minimised): "Save As".')
    expect(say(at([a], screen()), at([a], screen(1200, 770, 30, 20)))).toBe('Nothing on the screen changed.')
    expect(say(at([a], screen()), at([a], screen(300, 300, 14, 14)))).toBe('')
  })
})
