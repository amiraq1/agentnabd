-- Server-side session revocation registry (F-05).
-- Tracks revoked session IDs (sid) until their expiration so logged-out
-- cookies cannot be replayed across instances before their 12-hour TTL.

create table if not exists session_revocations (
  sid text primary key,
  expires_at timestamptz not null,
  revoked_at timestamptz not null default now()
);

create index if not exists session_revocations_expires_at_idx
  on session_revocations (expires_at);
