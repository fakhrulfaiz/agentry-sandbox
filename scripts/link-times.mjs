// Where the time of an agent's actions in shared windows goes. Start Agentry Link with AGENTRY_LINK_TIMES=<file>, let an
// agent work, then: node scripts/link-times.mjs <file>
import { readFileSync } from 'node:fs'

const KINDS = ['read', 'act', 'picture', 'wait']
const lines = readFileSync(process.argv[2], 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
const show = (name, ms, took, rest) => console.log(`${name.padEnd(8)}${String(ms).padStart(7)} ms  ${KINDS.map((k) => `${k} ${took[k]?.[1] ?? 0} (${took[k]?.[0] ?? 0})`).join('  ')}  rest ${rest}`)
const all = { ms: 0 }
for (const l of lines) {
  all.ms += l.ms
  for (const k of KINDS) if (l[k]) all[k] = [(all[k]?.[0] ?? 0) + l[k][0], (all[k]?.[1] ?? 0) + l[k][1]]
  show(l.do, l.ms, l, l.ms - KINDS.reduce((n, k) => n + (l[k]?.[1] ?? 0), 0))
}
show('all', all.ms, all, all.ms - KINDS.reduce((n, k) => n + (all[k]?.[1] ?? 0), 0))
