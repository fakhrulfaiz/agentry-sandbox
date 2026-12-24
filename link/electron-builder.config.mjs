// `pnpm build` (or `npm run build`) makes dist/win-unpacked: a folder that runs as it is. It can be built from WSL.
export default {
  appId: 'dev.agentry.link',
  productName: 'Agentry Link',
  electronVersion: '44.11.5',
  // koffi is a native module; it must be a file on the disk.
  asar: false,
  directories: { output: 'dist' },
  files: ['*.mjs', '!electron-builder.config.mjs', 'ui/**', 'capture/**', 'assets/**', 'driver/**', 'package.json'],
  win: { target: ['dir'], icon: 'assets/icon.png' },
  electronLanguages: ['en-US'],
  npmRebuild: false,
}
