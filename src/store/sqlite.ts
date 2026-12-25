/**
 * SQLite Store for running the service on its own: one file, no database server. Each record is one JSON document;
 * only what is looked up by (id, owner, creation time, expiry) is a column. Same contract as the Postgres store.
 * Uses Node's built-in `node:sqlite`, loaded only when this store is chosen.
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import type { ActivityEntry, NetworkLogEntry, PlaceRecord, SandboxRecord, SnapshotRecord, Store, TemplateRecord } from './types.ts'

const SCHEMA = `
create table if not exists records (
  kind       text not null,
  id         text not null,
  owner      text not null default '',
  created_at integer not null default 0,
  body       text not null,
  primary key (kind, id)
);
create index if not exists records_owner_idx on records (kind, owner, created_at);
create table if not exists network_log (
  key        text primary key,
  sandbox_id text not null,
  owner      text not null,
  at         integer not null,
  body       text not null
);
create index if not exists network_log_sandbox_idx on network_log (sandbox_id, at desc);
create index if not exists network_log_at_idx on network_log (at);
create table if not exists activity (id text primary key, owner text not null, at integer not null, body text not null);
create index if not exists activity_owner_idx on activity (owner, id desc);
create index if not exists activity_at_idx on activity (at);
create table if not exists settings (key text primary key, value text not null);
`

type Kind = 'sandbox' | 'template' | 'snapshot' | 'place'
type Row = { body: string }

/** `path` is a file (its folder is made, readable by this user only) or `:memory:`. */
export function createSqliteStore(path: string): Store {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  // Before any row is written: the file holds sealed credentials.
  if (path !== ':memory:') chmodSync(path, 0o600)
  db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;')
  db.exec(SCHEMA)

  const parse = <T>(row: unknown): T | undefined => (row === undefined ? undefined : (JSON.parse((row as Row).body) as T))
  const defined = (patch: object) => Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))

  function records<T extends { id: string; createdAt: number }>(kind: Kind) {
    const insert = db.prepare('insert into records (kind, id, owner, created_at, body) values (?, ?, ?, ?, ?)')
    const one = db.prepare('select body from records where kind = ? and id = ?')
    const oneOwned = db.prepare('select body from records where kind = ? and id = ? and owner = ?')
    const all = db.prepare('select body from records where kind = ? order by created_at, id')
    const allOwned = db.prepare('select body from records where kind = ? and owner = ? order by created_at, id')
    const update = db.prepare('update records set owner = ?, body = ? where kind = ? and id = ?')
    const remove = db.prepare('delete from records where kind = ? and id = ?')
    const removeOwned = db.prepare('delete from records where kind = ? and id = ? and owner = ?')
    const ownerOf = (r: T) => (r as { owner?: string }).owner ?? ''
    return {
      insert(r: T) {
        insert.run(kind, r.id, ownerOf(r), r.createdAt, JSON.stringify(r))
      },
      get: (id: string) => parse<T>(one.get(kind, id)),
      owned: (id: string, owner: string) => parse<T>(oneOwned.get(kind, id, owner)),
      all: () => all.all(kind).map((r) => parse<T>(r)!),
      allOwned: (owner: string) => allOwned.all(kind, owner).map((r) => parse<T>(r)!),
      /** Nothing awaits between the read and the write, so no other call can come between them. */
      patch(current: T | undefined, patch: object): T | undefined {
        if (!current) return undefined
        const next = { ...current, ...defined(patch) }
        update.run(ownerOf(next), JSON.stringify(next), kind, next.id)
        return next
      },
      delete: (id: string) => Number(remove.run(kind, id).changes) > 0,
      deleteOwned: (id: string, owner: string) => Number(removeOwned.run(kind, id, owner).changes) > 0,
    }
  }

  function transaction<T>(fn: () => T): T {
    db.exec('begin immediate')
    try {
      const out = fn()
      db.exec('commit')
      return out
    } catch (e) {
      db.exec('rollback')
      throw e
    }
  }

  const sandboxes = records<SandboxRecord>('sandbox')
  const templates = records<TemplateRecord>('template')
  const snapshots = records<SnapshotRecord>('snapshot')
  const places = records<PlaceRecord>('place')
  const clearDefault = (except?: string) => {
    for (const p of places.all()) if (p.isDefault && p.id !== except) places.patch(p, { isDefault: false })
  }

  const logInsert = db.prepare('insert into network_log (key, sandbox_id, owner, at, body) values (?, ?, ?, ?, ?) on conflict (key) do nothing')
  const logList = db.prepare('select body from network_log where sandbox_id = ? and owner = ? and at > ? order by at desc limit ?')
  const logPruneOld = db.prepare('delete from network_log where at < ?')
  const logPruneMany = db.prepare('delete from network_log where key in (select key from (select key, row_number() over (partition by sandbox_id order by at desc) as n from network_log) where n > ?)')
  const logDelete = db.prepare('delete from network_log where sandbox_id = ?')
  const actInsert = db.prepare('insert into activity (id, owner, at, body) values (?, ?, ?, ?)')
  const actList = db.prepare('select body from activity where owner = ? and id < ? order by id desc limit ?')
  const actPruneOld = db.prepare('delete from activity where at < ?')
  const actPruneMany = db.prepare('delete from activity where id in (select id from (select id, row_number() over (partition by owner, json_extract(body, \'$.by\') order by id desc) as n from activity) where n > ?)')
  const settingGet = db.prepare('select value from settings where key = ?')
  const settingSet = db.prepare('insert into settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value')
  const settingDelete = db.prepare('delete from settings where key = ?')

  return {
    sandboxes: {
      async insert(r) { sandboxes.insert(r) },
      async get(id, owner) { return sandboxes.owned(id, owner) },
      async getAny(id) { return sandboxes.get(id) },
      async list(owner) { return sandboxes.allOwned(owner) },
      async update(id, owner, patch) { return sandboxes.patch(sandboxes.owned(id, owner), patch) },
      async delete(id, owner) { return sandboxes.deleteOwned(id, owner) },
      async listAll() { return sandboxes.all() },
    },
    templates: {
      async insert(r) { templates.insert(r) },
      async get(id, owner) { return templates.owned(id, owner) },
      async list(owner) { return templates.allOwned(owner) },
      async update(id, owner, patch) { return templates.patch(templates.owned(id, owner), patch) },
      async delete(id, owner) { return templates.deleteOwned(id, owner) },
    },
    snapshots: {
      async insert(r) { snapshots.insert(r) },
      async get(id, owner) { return snapshots.owned(id, owner) },
      async getAny(id) { return snapshots.get(id) },
      async list(owner, opts = {}) { return snapshots.allOwned(owner).filter((s) => opts.sandboxId === undefined || s.sandboxId === opts.sandboxId) },
      async update(id, owner, patch) { return snapshots.patch(snapshots.owned(id, owner), patch) },
      async delete(id, owner) { return snapshots.deleteOwned(id, owner) },
      async listAll() { return snapshots.all() },
      async listExpired(at) { return snapshots.all().filter((s) => s.expiresAt !== null && s.expiresAt <= at) },
    },
    networkLog: {
      async append(entries) {
        if (entries.length === 0) return
        transaction(() => {
          for (const { key, owner, ...e } of entries) logInsert.run(key, e.sandboxId, owner, e.at, JSON.stringify(e))
        })
      },
      async list(sandboxId, owner, { limit, since }) { return logList.all(sandboxId, owner, since ?? -1, limit).map((r) => parse<NetworkLogEntry>(r)!) },
      async prune(before, perSandbox) {
        logPruneOld.run(before)
        logPruneMany.run(perSandbox)
      },
      async deleteFor(sandboxId) { logDelete.run(sandboxId) },
    },
    activity: {
      async add(e) { actInsert.run(e.id, e.owner, e.at, JSON.stringify(e)) },
      async list(owner, { limit, before }) { return actList.all(owner, before ?? '~', limit).map((r) => parse<ActivityEntry>(r)!) },
      async prune(before, perKey) {
        actPruneOld.run(before)
        actPruneMany.run(perKey)
      },
    },
    places: {
      async list() { return places.all() },
      async get(id) { return places.get(id) },
      async insert(r) {
        transaction(() => {
          if (r.isDefault) clearDefault()
          places.insert(r)
        })
      },
      async update(id, patch) {
        return transaction(() => {
          if (patch.isDefault) clearDefault(id)
          return places.patch(places.get(id), patch)
        })
      },
      async delete(id) { return places.delete(id) },
    },
    settings: {
      async get(key) {
        const row = settingGet.get(key) as { value: string } | undefined
        return row === undefined ? undefined : (JSON.parse(row.value) as unknown)
      },
      async set(key, value) {
        if (value === undefined) settingDelete.run(key)
        else settingSet.run(key, JSON.stringify(value))
      },
    },
    async close() {
      db.close()
    },
  }
}
