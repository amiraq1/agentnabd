-- NABD-204 / G6: index approvals by the agent run they belong to.
--
-- `invalidateRun(requestId)` previously loaded EVERY pending approval for EVERY
-- user (`WHERE consumed_at IS NULL AND expires_at > now()`), parsed each state
-- blob in JS, and only then filtered by requestId — an O(all pending) scan on a
-- table shared by all subjects. This column lets the same invalidation run as a
-- single indexed UPDATE scoped to (request_id, user_id).
--
-- Nullable: rows written before this migration (and any caller that does not
-- supply a run id) keep NULL. The partial index covers only non-null values,
-- which is the only shape invalidateRun queries.

alter table approvals add column if not exists request_id text;

create index if not exists approvals_request_id_user_id_pending_idx
  on approvals (request_id, user_id)
  where request_id is not null and consumed_at is null;
