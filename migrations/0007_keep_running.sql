-- Kept running: the idle sweep neither freezes nor stops it.
alter table sandboxes add column if not exists keep_running boolean not null default false;
