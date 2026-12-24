/** In-memory Store for tests; same contract as the Postgres store. */
import type { ActivityEntry, NetworkLogEntry, PlaceRecord, SandboxRecord, SnapshotRecord, Store, TemplateRecord } from './types.ts'

const copy = <T>(v: T): T => structuredClone(v)

export function createMemoryStore(): Store {
  const sandboxes = new Map<string, SandboxRecord>()
  const templates = new Map<string, TemplateRecord>()
  const places = new Map<string, PlaceRecord>()
  const snapshots = new Map<string, SnapshotRecord>()
  const settings = new Map<string, unknown>()
  let activity: ActivityEntry[] = []
  const netlog = new Map<string, NetworkLogEntry & { owner: string }>()
  const owned = <T extends { owner: string }>(m: Map<string, T>, id: string, owner: string) => {
    const r = m.get(id)
    return r && r.owner === owner ? r : undefined
  }
  return {
    sandboxes: {
      async insert(r) {
        if (sandboxes.has(r.id)) throw new Error(`duplicate sandbox ${r.id}`)
        sandboxes.set(r.id, copy(r))
      },
      async get(id, owner) {
        const r = owned(sandboxes, id, owner)
        return r && copy(r)
      },
      async getAny(id) {
        const r = sandboxes.get(id)
        return r && copy(r)
      },
      async list(owner) {
        return [...sandboxes.values()].filter((r) => r.owner === owner).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy)
      },
      async update(id, owner, patch) {
        const r = owned(sandboxes, id, owner)
        if (!r) return undefined
        Object.assign(r, copy(patch))
        return copy(r)
      },
      async delete(id, owner) {
        return owned(sandboxes, id, owner) ? sandboxes.delete(id) : false
      },
      async listAll() {
        return [...sandboxes.values()].map(copy)
      },
    },
    templates: {
      async insert(r) {
        if (templates.has(r.id)) throw new Error(`duplicate template ${r.id}`)
        templates.set(r.id, copy(r))
      },
      async get(id, owner) {
        const r = owned(templates, id, owner)
        return r && copy(r)
      },
      async list(owner) {
        return [...templates.values()].filter((r) => r.owner === owner).sort((a, b) => a.createdAt - b.createdAt).map(copy)
      },
      async update(id, owner, patch) {
        const r = owned(templates, id, owner)
        if (!r) return undefined
        Object.assign(r, copy(patch))
        return copy(r)
      },
      async delete(id, owner) {
        return owned(templates, id, owner) ? templates.delete(id) : false
      },
    },
    activity: {
      async add(e) { activity.push(copy(e)) },
      async list(owner, { limit, before }) {
        return activity.filter((e) => e.owner === owner && (before === undefined || e.id < before)).sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, limit).map(copy)
      },
      async prune(before, perKey) {
        const kept = new Map<string, number>()
        activity = [...activity].sort((a, b) => (a.id < b.id ? 1 : -1)).filter((e) => {
          const whose = JSON.stringify([e.owner, e.by])
          kept.set(whose, (kept.get(whose) ?? 0) + 1)
          return e.at >= before && kept.get(whose)! <= perKey
        })
      },
    },
    networkLog: {
      async append(entries) {
        for (const { key, ...e } of entries) if (!netlog.has(key)) netlog.set(key, copy(e))
      },
      async list(sandboxId, owner, { limit, since }) {
        return [...netlog.values()]
          .filter((e) => e.sandboxId === sandboxId && e.owner === owner && (since === undefined || e.at > since))
          .sort((a, b) => b.at - a.at)
          .slice(0, limit)
          .map(({ owner: _o, ...e }) => copy(e))
      },
      async prune(before, perSandbox) {
        const kept = new Map<string, number>()
        for (const [key, e] of [...netlog.entries()].sort((a, b) => b[1].at - a[1].at)) {
          const n = (kept.get(e.sandboxId) ?? 0) + 1
          kept.set(e.sandboxId, n)
          if (e.at < before || n > perSandbox) netlog.delete(key)
        }
      },
      async deleteFor(sandboxId) {
        for (const [key, e] of [...netlog.entries()]) if (e.sandboxId === sandboxId) netlog.delete(key)
      },
    },
    snapshots: {
      async insert(r) {
        if (snapshots.has(r.id)) throw new Error(`duplicate snapshot ${r.id}`)
        snapshots.set(r.id, copy(r))
      },
      async get(id, owner) {
        const r = owned(snapshots, id, owner)
        return r && copy(r)
      },
      async getAny(id) {
        const r = snapshots.get(id)
        return r && copy(r)
      },
      async list(owner, opts = {}) {
        return [...snapshots.values()]
          .filter((r) => r.owner === owner && (opts.sandboxId === undefined || r.sandboxId === opts.sandboxId))
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          .map(copy)
      },
      async update(id, owner, patch) {
        const r = owned(snapshots, id, owner)
        if (!r) return undefined
        Object.assign(r, copy(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))))
        return copy(r)
      },
      async delete(id, owner) {
        return owned(snapshots, id, owner) ? snapshots.delete(id) : false
      },
      async listAll() {
        return [...snapshots.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy)
      },
      async listExpired(at) {
        return [...snapshots.values()].filter((r) => r.expiresAt !== null && r.expiresAt <= at).map(copy)
      },
    },
    places: {
      async list() {
        return [...places.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy)
      },
      async get(id) {
        const r = places.get(id)
        return r && copy(r)
      },
      async insert(r) {
        if (places.has(r.id)) throw new Error(`duplicate place ${r.id}`)
        if (r.isDefault) for (const p of places.values()) p.isDefault = false
        places.set(r.id, copy(r))
      },
      async update(id, patch) {
        const r = places.get(id)
        if (!r) return undefined
        if (patch.isDefault) for (const p of places.values()) p.isDefault = false
        Object.assign(r, copy(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))))
        return copy(r)
      },
      async delete(id) {
        return places.delete(id)
      },
    },
    settings: {
      async get(key) {
        return settings.has(key) ? structuredClone(settings.get(key)) : undefined
      },
      async set(key, value) {
        if (value === undefined) settings.delete(key)
        else settings.set(key, structuredClone(value))
      },
    },
    async close() {},
  }
}
