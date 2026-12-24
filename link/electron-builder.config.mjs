// `npm run build` makes dist/win-unpacked, a folder that runs as it is; `npm run build:installer` makes the installer.
// The folder can be built from WSL; the installer needs Windows, or Wine. Signing comes from the environment only (README.md); LINK_RELEASE=1 refuses to build
// without it.
import { FEED } from './update.mjs'

const env = process.env
const AZURE = ['AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE', 'AZURE_SIGNING_PUBLISHER']
const missing = AZURE.filter((name) => !env[name])
if (missing.length > 0 && missing.length < AZURE.length) throw new Error(`Azure signing also needs ${missing.join(', ')}`)
const azure = missing.length === 0
const signed = azure || Boolean(env.WIN_CSC_LINK || env.CSC_LINK)
if (!signed) {
  if (env.LINK_RELEASE) throw new Error('A release must be signed, and nothing to sign with is set (link/README.md).')
  console.warn('\nNOT SIGNED: no certificate is set. This build will not update itself.\n')
}

export default {
  appId: 'dev.agentry.link',
  productName: 'Agentry Link',
  electronVersion: '44.11.5',
  // koffi is a native module; it must be a file on the disk.
  asar: false,
  directories: { output: 'dist' },
  files: ['*.mjs', '!electron-builder.config.mjs', 'ui/**', 'capture/**', 'assets/**', 'driver/**', 'package.json'],
  forceCodeSigning: signed,
  win: {
    target: ['dir'],
    icon: 'assets/icon.png',
    requestedExecutionLevel: 'asInvoker',
    ...(azure ? { azureSignOptions: { endpoint: env.AZURE_SIGNING_ENDPOINT, codeSigningAccountName: env.AZURE_SIGNING_ACCOUNT, certificateProfileName: env.AZURE_SIGNING_PROFILE, publisherName: env.AZURE_SIGNING_PUBLISHER } } : {}),
  },
  // For this user only, and never as administrator. The settings in %APPDATA% stay, also on uninstall.
  nsis: { oneClick: true, perMachine: false, allowElevation: false, packElevateHelper: false, deleteAppDataOnUninstall: false, artifactName: 'Agentry-Link-Setup-${version}.${ext}' },
  // Without a signature there is no update file in the app at all.
  publish: signed ? { provider: 'generic', url: FEED } : null,
  electronLanguages: ['en-US'],
  npmRebuild: false,
}
