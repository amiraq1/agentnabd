-- Server-side atomic approval gates (Phase 2).
-- Keeps continuation/execution state off the browser and enforces single-use
-- consumption via an atomic conditional UPDATE ... RETURNING statement.

create table if not exists approvals (
  id text primary key,
  user_id text not null,
  args_hash text not null,
  state text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz default null,
  created_at timestamptz not null default now()
);

create index if not exists approvals_id_user_id_idx on approvals (id, user_id);
create index if not exists approvals_expires_at_idx on approvals (expires_at);
