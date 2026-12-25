// Packs the service into one file, `<out>/src/main.mjs`, for the Agentry desktop app: it runs there without this folder's
// packages. For E2B and Daytona only (`AGENTRY_SANDBOX_HOSTED_ONLY=on`), so SSH's optional native parts are left out.
// Usage: node scripts/pack.mjs <out>
import { build } from 'esbuild'
import { copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const out = resolve(process.argv[2] ?? 'dist/pack')
await build({
  entryPoints: [join(import.meta.dirname, '..', 'src', 'main.ts')], outfile: join(out, 'src', 'main.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning', legalComments: 'eof',
  loader: { '.node': 'empty' }, external: ['cpu-features', 'pg-native'],
  banner: { js: "import { createRequire as packedRequire } from 'node:module'; const require = packedRequire(import.meta.url); const __filename = import.meta.filename; const __dirname = import.meta.dirname;" },
})
copyFileSync(join(import.meta.dirname, '..', 'src', 'mcp', 'desktop-run.mjs'), join(out, 'src', 'desktop-run.mjs'))
