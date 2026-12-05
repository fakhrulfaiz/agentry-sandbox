import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { dockerAvailable, fileSizeInImage, runOnce } from './support/docker.ts'

describe.skipIf(!dockerAvailable)('images', () => {
  it('envd image holds a static envd binary and its license', async () => {
    expect(await fileSizeInImage('ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13', '/envd')).toBeGreaterThan(1_000_000)
    expect(await fileSizeInImage('ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13', '/LICENSE')).toBeGreaterThan(1_000)
  })

  it('sandbox image has the agent user with passwordless sudo, Node 24 and the Office packages', async () => {
    const r = await runOnce('ghcr.io/fakhrulfaiz/agentry-sandbox:1', ['sh', '-c', 'id -u && sudo -n true && echo sudo-ok && node -v && python3 -c "import docx, pptx, openpyxl; print(\'py-ok\')" && stat -c %U /workspace'], 'agent')
    expect(r.code).toBe(0)
    expect(r.output).toContain('1000')
    expect(r.output).toContain('sudo-ok')
    expect(r.output).toContain('v24.')
    expect(r.output).toContain('py-ok')
    expect(r.output).toContain('agent')
  })
})

const NAMES = [
  'ghcr.io/fakhrulfaiz/agentry-envd:envd-v0.6.13',
  'ghcr.io/fakhrulfaiz/agentry-dsh-runtime:0.2.2-rc.1',
  'ghcr.io/fakhrulfaiz/agentry-sandbox:1',
  'ghcr.io/fakhrulfaiz/agentry-netguard:1',
]
const BROWSER_IMAGE = 'ghcr.io/fakhrulfaiz/agentry-sandbox-browser:1'
const DESKTOP_IMAGE = 'ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1'

describe('image names', () => {
  it('config defaults name the ghcr.io/fakhrulfaiz images', () => {
    const c = loadConfig({ AGENTRY_SANDBOX_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/x', AGENTRY_SANDBOX_API_KEYS: `sha256:${'a'.repeat(64)}`, AGENTRY_SANDBOX_SECRET: 's'.repeat(32) })
    expect(c.envdImage).toBe(NAMES[0])
    expect(c.dshRuntimeImage).toBe(NAMES[1])
    expect(c.defaultImage).toBe(NAMES[2])
  })

  it('images-build.sh builds every default image name and the browser image', () => {
    const script = readFileSync(new URL('../scripts/images-build.sh', import.meta.url), 'utf8')
    for (const n of [...NAMES, BROWSER_IMAGE, DESKTOP_IMAGE]) expect(script).toContain(`-t ${n} `)
  })

  it('the envd and sandbox Dockerfiles follow TARGETARCH, and images.yml publishes every name for both architectures', () => {
    const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
    expect(read('images/envd/Dockerfile')).toContain('GOARCH=${TARGETARCH}')
    expect(read('images/sandbox/Dockerfile')).toContain('TARGETARCH')
    const wf = read('.github/workflows/images.yml')
    for (const n of [...NAMES, BROWSER_IMAGE, DESKTOP_IMAGE]) expect(wf).toContain(n)
    expect(read('images/sandbox-browser/Dockerfile')).toContain(`FROM ${NAMES[2]}`)
    expect(wf).toContain('linux/amd64,linux/arm64')
  })
})

describe('sandbox Dockerfiles', () => {
  it('keeps the standard image slim', () => {
    const f = readFileSync(new URL('../images/sandbox/Dockerfile', import.meta.url), 'utf8')
    expect(f).not.toContain('PLAYWRIGHT_MCP_VERSION')
    expect(f).not.toContain('chromium')
    expect(f).toMatch(/org\.agentry\.tools="git curl jq build-essential sudo"/)
  })

  it('ships the pinned Playwright MCP and its Chromium in the browser image, and lists them', () => {
    const f = readFileSync(new URL('../images/sandbox-browser/Dockerfile', import.meta.url), 'utf8')
    expect(f).toContain('ARG PLAYWRIGHT_MCP_VERSION=0.0.80')
    expect(f).toContain('npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}"')
    expect(f).toMatch(/PLAYWRIGHT_BROWSERS_PATH=\/opt\/ms-playwright/)
    expect(f).toContain('install --with-deps chromium')
    // Playwright writes its own state under ~/.cache/ms-playwright; linking it to the read-only folder breaks it.
    expect(f).not.toMatch(/ln -s \/opt\/ms-playwright/)
    expect(f).toMatch(/org\.agentry\.tools="[^"]*chromium playwright-mcp/)
  })
})

describe('desktop image', () => {
  it('adds Chromium, a 1280x800 screen on :99 and the screenshot server on 6081 to the standard image, started by the on-start hook', () => {
    const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
    const f = read('images/sandbox-desktop/Dockerfile')
    expect(f).toMatch(/^FROM ghcr\.io\/fakhrulfaiz\/agentry-sandbox:1$/m)
    expect(f).toContain('install --with-deps --no-shell chromium')
    expect(f).toContain('PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright')
    expect(f).toContain('google-chrome-stable') // baked in for amd64 (2026-12-05); the others install on demand
    expect(f).not.toMatch(/microsoft-edge|brave-browser|firefox-esr/)
    const launcher = read('images/sandbox-desktop/chromium-agentry')
    for (const t of ['AGENTRY_DESKTOP_BROWSER', 'google-chrome-stable_current_amd64.deb', 'packages.microsoft.com/repos/edge', 'brave-browser-apt-release.s3.brave.com', 'agentry-chrome', 'agentry-edge', 'agentry-brave', '/tmp/agentry-desktop.log']) expect(launcher).toContain(t)
    expect(f).toContain('DISPLAY=:99')
    expect(f).toMatch(/org\.agentry\.tools="[^"]*tigervnc-standalone-server openbox/)
    expect(read('images/sandbox-desktop/on-start.sh')).toContain('Xvnc :99 -geometry 1280x800 -depth 24')
    const server = read('images/sandbox-desktop/screen-server.mjs')
    for (const t of ['/screen.png', '/screen.json', '6081', '0.0.0.0']) expect(server).toContain(t)
    for (const t of ['/stream.mjpg', '/control', 'not_in_control']) expect(server).toContain(t)
    expect(f).toMatch(/org\.agentry\.tools="[^"]*ffmpeg tint2/)
    expect(read('images/sandbox-desktop/desktop-mcp.mjs')).toContain('open_app')
    expect(read('images/sandbox-desktop/on-start.sh')).toContain('chromium-keep')
    expect(read('src/places/bootstrap.ts')).toContain('/etc/agentry/on-start')
  })
})

describe('dsh-runtime Dockerfile', () => {
  it('uses TARGETARCH to pick the Node tarball', () => {
    const f = readFileSync(new URL('../images/dsh-runtime/Dockerfile', import.meta.url), 'utf8')
    expect(f).toContain('ARG TARGETARCH')
    expect(f).toMatch(/arm64/)
    expect(f).toContain('linux-${NODE_ARCH}.tar.xz')
    expect(f).not.toContain('linux-x64')
  })
})
