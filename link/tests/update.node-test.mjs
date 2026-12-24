import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUpdate, refusal, signers } from '../update.mjs'

const good = { status: 'Valid', subject: 'CN="Faiz, Ltd", O=Faiz, C=MY', product: 'Agentry Link', version: '0.3.0' }
const want = { publishers: ['Faiz, Ltd'], version: '0.3.0', current: '0.2.0' }

test('an unsigned or not installed copy never updates', () => {
  const at = { platform: 'win32', packaged: true, exe: '/app/Agentry Link.exe', resources: '/app/resources', exists: () => true, load: JSON.parse }
  assert.deepEqual(signers({ ...at, read: () => '{"publisherName":["Faiz, Ltd"]}' }), ['Faiz, Ltd'])
  assert.deepEqual(signers({ ...at, read: () => '{"provider":"generic"}' }), [])
  assert.deepEqual(signers({ ...at, read: () => { throw new Error('no such file') } }), [])
  assert.deepEqual(signers({ ...at, exists: () => false, read: () => '{"publisherName":["Faiz, Ltd"]}' }), [])
})

test('only a well signed Agentry Link of the announced, newer version may run', () => {
  assert.equal(refusal(good, want), undefined)
  for (const [found, asked] of [
    [{ status: 'NotSigned' }, {}],
    [{ subject: 'CN=Somebody' }, {}],
    [{ product: 'Agentry' }, {}],
    [{ version: '0.1.0' }, {}],
    [{}, { current: '0.3.0' }],
    [{}, { current: '0.4.0' }],
  ]) assert.ok(refusal({ ...good, ...found }, { ...want, ...asked }), JSON.stringify([found, asked]))
})

function setup({ version = '0.3.0', found = good, url = 'Agentry-Link-Setup-0.3.0.exe' } = {}) {
  const did = []
  const now = { shared: false }
  const updater = {
    setFeedURL() {},
    checkForUpdates: async () => ({ updateInfo: { version, files: [{ url }] } }),
    downloadUpdate: async () => { did.push('download'); return ['setup.exe'] },
    quitAndInstall: () => did.push('install'),
  }
  const update = createUpdate({ updater, publishers: want.publishers, current: '0.2.0', look: async () => found, busy: () => now.shared, onChange() {} })
  return { update, did, now, updater }
}

test('nothing installs by itself, or while a window is shared', async () => {
  const { update, did, now, updater } = setup()
  await update.check()
  assert.equal(update.ready(), '0.3.0')
  assert.equal(updater.autoInstallOnAppQuit, false)
  now.shared = true
  await update.install()
  assert.deepEqual(did, ['download'])
  now.shared = false
  await update.install()
  assert.deepEqual(did, ['download', 'install'])
})

test('an older version, another address or a bad signature is not offered', async (t) => {
  t.mock.method(console, 'error', () => {})
  for (const o of [{ version: '0.1.0' }, { version: '0.2.0' }, { url: 'http://elsewhere/x.exe' }, { found: { ...good, status: 'HashMismatch' } }]) {
    const { update, did } = setup(o)
    await update.check()
    await update.install()
    assert.equal(update.ready(), undefined, JSON.stringify(o))
    assert.ok(!did.includes('install'))
  }
})
