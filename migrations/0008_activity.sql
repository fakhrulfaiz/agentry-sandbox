-- What was done with a user's sandboxes and computers, and with which key. Never what was typed, a command's arguments or a window's title.
-- Kept 30 days and 5,000 entries per user (the service prunes). Ids sort by time.
create table if not exists activity (
  id    text primary key,
  owner text not null,
  at    timestamptz not null,
  body  jsonb not null
);
create index if not exists activity_owner_idx on activity (owner, id desc);
create index if not exists activity_at_idx on activity (at);
