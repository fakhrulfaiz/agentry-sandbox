-- What "only these sites" sandboxes reached, from the egress proxy: host, port, allowed or blocked, byte counts. No paths or bodies.
-- Kept 7 days and 5,000 entries per sandbox (the service prunes). `key` makes re-reading the proxy's log harmless.
create table if not exists network_log (
  key        text primary key,
  sandbox_id text not null,
  owner      text not null,
  at         timestamptz not null,
  host       text not null,
  port       integer not null,
  allowed    boolean not null,
  bytes_in   bigint not null default 0,
  bytes_out  bigint not null default 0
);
create index if not exists network_log_sandbox_idx on network_log (sandbox_id, at desc);
create index if not exists network_log_at_idx on network_log (at);
